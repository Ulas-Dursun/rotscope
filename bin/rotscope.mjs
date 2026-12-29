#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { VERSION, parseWindowBudget } from '../src/core/model.mjs';
import { summarizeFleet } from '../src/core/metrics.mjs';
import {
  discoverSessions,
  findSessionByPrefix,
  normalizeAgentFilter,
  parseSingleTranscriptFile,
} from '../src/adapters/index.mjs';
import { renderOverview, renderSessionDetail, renderStatusline } from '../src/render/terminal.mjs';
import { renderOverviewJson, renderSessionJson, renderStatuslineJson } from '../src/render/json.mjs';
import { startMcpServer } from '../src/mcp/server.mjs';

const HELP_TEXT = `rotscope v${VERSION} — See context rot before your agent does.

Usage:
  rotscope [options]
  rotscope session <id-prefix> [options]
  rotscope statusline [options]
  rotscope mcp [options]

Commands:
  (default)             Scan recent agent sessions and show Signal Ratio overview
  session <id-prefix>   Deep-dive forensic breakdown & /compact advice for a session
  statusline            Print single-line live badge (reads Claude Code stdin JSON if piped)
  mcp                   Start zero-dependency stdio MCP server for IDEs & coding agents

Options:
  -a, --agent <name>    Filter agent: all | claude | codex | gemini | antigravity (default: all)
  -n, --limit <count>   Max sessions to display in overview (default: 15)
  -d, --dir <path>      Scan transcripts inside a custom directory
  -b, --budget <tokens> Override context window budget (e.g. 200k, 1m, 1000000; or ROTSCOPE_WINDOW_BUDGET)
      --json            Emit machine-readable JSON output
      --ci              Exit with code 1 when token waste exceeds threshold
      --max-waste <%>   Max allowed waste % in CI mode (default: 35)
      --no-color        Disable ANSI colors (also respects NO_COLOR)
      --ascii           Use pure ASCII bars/badges without Unicode or emoji (auto on TERM=dumb)
  -h, --help            Show this help message
  -v, --version         Print rotscope version

Examples:
  npx rotscope@${VERSION}
  npx rotscope@${VERSION} --agent codex --limit 10
  npx rotscope@${VERSION} --budget 1m --agent claude
  npx rotscope@${VERSION} session cc41f900
  npx rotscope@${VERSION} statusline
  npx rotscope@${VERSION} statusline --no-color --ascii
  npx rotscope@${VERSION} mcp
  npx rotscope@${VERSION} --ci --max-waste 35 --dir ./transcripts
`;

const CLI_PARSE_OPTIONS = Object.freeze({
  agent: { type: 'string', short: 'a', default: 'all' },
  limit: { type: 'string', short: 'n', default: '15' },
  dir: { type: 'string', short: 'd' },
  budget: { type: 'string', short: 'b' },
  json: { type: 'boolean', default: false },
  ci: { type: 'boolean', default: false },
  'max-waste': { type: 'string' },
  'no-color': { type: 'boolean', default: false },
  ascii: { type: 'boolean', default: false },
  help: { type: 'boolean', short: 'h', default: false },
  version: { type: 'boolean', short: 'v', default: false },
});

/**
 * Determine whether a CLI argv list targets the `statusline` subcommand,
 * regardless of whether flags appear before or after `statusline`.
 *
 * @param {string[]} argv
 * @returns {boolean}
 */
export function isStatuslineInvocation(argv = []) {
  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: false,
      options: CLI_PARSE_OPTIONS,
    });
    if (parsed.values.help || parsed.values.version) return false;
    return parsed.positionals[0] === 'statusline';
  } catch {
    return argv[0] === 'statusline';
  }
}

function buildCiGate(enabled, maxWastePercent, observedWastePercent, offendingSessionId = null) {
  if (!enabled) return null;
  const passed = observedWastePercent <= maxWastePercent;
  return {
    enabled: true,
    passed,
    maxWastePercent,
    observedWastePercent,
    offendingSessionId: passed ? null : offendingSessionId,
  };
}

function resolveStatuslineSession(stdinText, agentFilter, dirOption, explicitBudget = null) {
  let effectiveBudget = explicitBudget;

  if (stdinText && typeof stdinText === 'string') {
    const trimmed = stdinText.trim();
    if (trimmed.startsWith('{')) {
      try {
        const payload = JSON.parse(trimmed);
        if (!effectiveBudget) {
          const stdinBudget = parseWindowBudget(
            payload?.context_window?.context_window_size ??
            payload?.contextWindow?.contextWindowSize ??
            payload?.context_window_size ??
            payload?.windowBudgetTokens,
          );
          if (stdinBudget) {
            effectiveBudget = stdinBudget;
          }
        }
        const transcriptPath = payload?.transcript_path || payload?.transcriptPath;
        if (typeof transcriptPath === 'string' && transcriptPath.trim()) {
          const resolved = path.resolve(transcriptPath.trim());
          const direct = parseSingleTranscriptFile(resolved, {
            windowBudgetTokens: effectiveBudget,
          });
          if (direct) return direct;
        }
        const sessionId = payload?.session_id || payload?.sessionId;
        if (typeof sessionId === 'string' && sessionId.trim()) {
          const byId = findSessionByPrefix(sessionId.trim(), {
            agent: agentFilter,
            dir: dirOption || null,
            windowBudgetTokens: effectiveBudget,
          });
          if (byId) return byId;
        }
      } catch {
        // Ignore malformed stdin JSON and fall back to latest session
      }
    }
  }

  const latest = discoverSessions({
    agent: agentFilter,
    dir: dirOption || null,
    limit: 1,
    windowBudgetTokens: effectiveBudget,
  });
  return latest[0] || null;
}

/**
 * Non-blocking read of piped non-TTY stdin with a fast timeout (~40ms) so
 * statusline invocations in shell prompts/tmux never hang when stdin is idle.
 *
 * @param {number} [timeoutMs=40]
 * @returns {Promise<string>}
 */
export function readNonTtyStdin(timeoutMs = 40) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }

    const chunks = [];
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', onError);
      try {
        process.stdin.pause();
        if (typeof process.stdin.unref === 'function') {
          process.stdin.unref();
        }
      } catch {
        // Ignore stream cleanup errors
      }
      resolve(Buffer.concat(chunks).toString('utf8'));
    };

    const onData = (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    };
    const onEnd = () => finish();
    const onError = () => finish();

    const timer = setTimeout(finish, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    process.stdin.on('data', onData);
    process.stdin.once('end', onEnd);
    process.stdin.once('error', onError);
    process.stdin.resume();
  });
}

export function runCli(argv = process.argv.slice(2), runtimeOptions = {}) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: CLI_PARSE_OPTIONS,
    });
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n\nRun 'rotscope --help' for usage.\n`);
    return 1;
  }

  const { values, positionals } = parsed;

  if (values.help) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  if (values.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }

  let agentFilter;
  try {
    agentFilter = normalizeAgentFilter(values.agent);
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    return 1;
  }

  const limit = Number(values.limit);
  if (!Number.isFinite(limit) || limit <= 0) {
    process.stderr.write(`Error: Invalid --limit "${values.limit}". Expected a positive integer.\n`);
    return 1;
  }

  const hasMaxWasteFlag = values['max-waste'] !== undefined;
  const ciEnabled = Boolean(values.ci || hasMaxWasteFlag);
  const maxWastePercent = hasMaxWasteFlag ? Number(values['max-waste']) : 35;
  if (!Number.isFinite(maxWastePercent) || maxWastePercent < 0 || maxWastePercent > 100) {
    process.stderr.write(`Error: Invalid --max-waste "${values['max-waste']}". Expected 0..100.\n`);
    return 1;
  }

  let windowBudgetTokens = null;
  if (values.budget !== undefined) {
    windowBudgetTokens = parseWindowBudget(values.budget);
    if (!windowBudgetTokens) {
      process.stderr.write(
        `Error: Invalid --budget "${values.budget}". Expected a token count >= 1000 (e.g. 200k, 1m, 200000).\n`,
      );
      return 1;
    }
  }

  const subcommand = positionals[0] || '';
  const renderOpts = {
    noColor: values['no-color'],
    ascii: values.ascii,
  };

  try {
    if (subcommand === 'mcp') {
      startMcpServer({
        stdin: runtimeOptions.stdin || process.stdin,
        stdout: runtimeOptions.stdout || process.stdout,
        defaultAgent: agentFilter,
        defaultDir: values.dir || null,
        defaultBudget: windowBudgetTokens,
      });
      return 0;
    }

    if (subcommand === 'statusline') {
      const session = resolveStatuslineSession(
        runtimeOptions.stdinText || '',
        agentFilter,
        values.dir || null,
        windowBudgetTokens,
      );
      const observedWaste = session?.metrics?.wastePercent ?? 0;
      const ciGate = buildCiGate(ciEnabled, maxWastePercent, observedWaste, session?.id || null);

      if (values.json) {
        const plainBadge = renderStatusline(session, { noColor: true, ascii: values.ascii });
        process.stdout.write(`${renderStatuslineJson(session, plainBadge, ciGate)}\n`);
      } else {
        process.stdout.write(`${renderStatusline(session, renderOpts)}\n`);
      }

      return ciGate && !ciGate.passed ? 1 : 0;
    }

    if (subcommand === 'session') {
      const idPrefix = positionals[1];
      if (!idPrefix) {
        process.stderr.write('Error: Missing <id-prefix>. Usage: rotscope session <id-prefix>\n');
        return 1;
      }

      const session = findSessionByPrefix(idPrefix, {
        agent: agentFilter,
        dir: values.dir || null,
        windowBudgetTokens,
      });

      if (!session) {
        if (values.json) {
          process.stdout.write(`${JSON.stringify({ error: `Session not found: ${idPrefix}` }, null, 2)}\n`);
        } else {
          process.stderr.write(`Error: No session found matching prefix "${idPrefix}".\n`);
        }
        return 1;
      }

      const observedWaste = session.metrics?.wastePercent ?? 0;
      const ciGate = buildCiGate(ciEnabled, maxWastePercent, observedWaste, session.id);

      if (values.json) {
        process.stdout.write(`${renderSessionJson(session, ciGate)}\n`);
      } else {
        process.stdout.write(`${renderSessionDetail(session, { ...renderOpts, ciGate })}\n`);
      }

      return ciGate && !ciGate.passed ? 1 : 0;
    }

    if (subcommand) {
      process.stderr.write(`Error: Unknown command "${subcommand}". Did you mean 'rotscope session ${subcommand}'?\n`);
      return 1;
    }

    const sessions = discoverSessions({
      agent: agentFilter,
      dir: values.dir || null,
      limit: Math.floor(limit),
      windowBudgetTokens,
    });
    const fleet = summarizeFleet(sessions);
    const ciGate = buildCiGate(ciEnabled, maxWastePercent, fleet.maxWastePercent, fleet.worstSessionId);

    if (values.json) {
      process.stdout.write(`${renderOverviewJson(sessions, fleet, ciGate)}\n`);
    } else {
      process.stdout.write(`${renderOverview(sessions, fleet, { ...renderOpts, ciGate })}\n`);
    }

    return ciGate && !ciGate.passed ? 1 : 0;
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    return 1;
  }
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    const invoked = fs.realpathSync(path.resolve(process.argv[1]));
    const self = fs.realpathSync(fileURLToPath(import.meta.url));
    return invoked === self;
  } catch {
    return path.basename(process.argv[1]) === 'rotscope.mjs';
  }
}

if (isDirectRun()) {
  const argv = process.argv.slice(2);
  if (isStatuslineInvocation(argv) && !process.stdin.isTTY) {
    readNonTtyStdin(40).then((stdinText) => {
      const exitCode = runCli(argv, { stdinText });
      if (exitCode !== 0) process.exitCode = exitCode;
    });
  } else {
    const exitCode = runCli(argv);
    if (exitCode !== 0) process.exitCode = exitCode;
  }
}
