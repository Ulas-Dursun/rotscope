#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { VERSION } from '../src/core/model.mjs';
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
      --json            Emit machine-readable JSON output
      --ci              Exit with code 1 when token waste exceeds threshold
      --max-waste <%>   Max allowed waste % in CI mode (default: 35)
      --no-color        Disable ANSI colors (also respects NO_COLOR)
  -h, --help            Show this help message
  -v, --version         Print rotscope version

Examples:
  npx rotscope
  npx rotscope --agent codex --limit 10
  npx rotscope session cc41f900
  npx rotscope statusline
  npx rotscope mcp
  npx rotscope --ci --max-waste 35 --dir ./transcripts
`;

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

function resolveStatuslineSession(stdinText, agentFilter, dirOption) {
  if (stdinText && typeof stdinText === 'string') {
    const trimmed = stdinText.trim();
    if (trimmed.startsWith('{')) {
      try {
        const payload = JSON.parse(trimmed);
        const transcriptPath = payload?.transcript_path || payload?.transcriptPath;
        if (typeof transcriptPath === 'string' && transcriptPath.trim()) {
          const resolved = path.resolve(transcriptPath.trim());
          const direct = parseSingleTranscriptFile(resolved);
          if (direct) return direct;
        }
        const sessionId = payload?.session_id || payload?.sessionId;
        if (typeof sessionId === 'string' && sessionId.trim()) {
          const byId = findSessionByPrefix(sessionId.trim(), {
            agent: agentFilter,
            dir: dirOption || null,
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
      options: {
        agent: { type: 'string', short: 'a', default: 'all' },
        limit: { type: 'string', short: 'n', default: '15' },
        dir: { type: 'string', short: 'd' },
        json: { type: 'boolean', default: false },
        ci: { type: 'boolean', default: false },
        'max-waste': { type: 'string' },
        'no-color': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
      },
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

  const subcommand = positionals[0] || '';

  try {
    if (subcommand === 'mcp') {
      startMcpServer({
        stdin: runtimeOptions.stdin || process.stdin,
        stdout: runtimeOptions.stdout || process.stdout,
        defaultAgent: agentFilter,
        defaultDir: values.dir || null,
      });
      return 0;
    }

    if (subcommand === 'statusline') {
      const session = resolveStatuslineSession(
        runtimeOptions.stdinText || '',
        agentFilter,
        values.dir || null,
      );
      const observedWaste = session?.metrics?.wastePercent ?? 0;
      const ciGate = buildCiGate(ciEnabled, maxWastePercent, observedWaste, session?.id || null);

      if (values.json) {
        const plainBadge = renderStatusline(session, { noColor: true });
        process.stdout.write(`${renderStatuslineJson(session, plainBadge, ciGate)}\n`);
      } else {
        process.stdout.write(`${renderStatusline(session, { noColor: values['no-color'] })}\n`);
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
        process.stdout.write(`${renderSessionDetail(session, { noColor: values['no-color'], ciGate })}\n`);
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
    });
    const fleet = summarizeFleet(sessions);
    const ciGate = buildCiGate(ciEnabled, maxWastePercent, fleet.maxWastePercent, fleet.worstSessionId);

    if (values.json) {
      process.stdout.write(`${renderOverviewJson(sessions, fleet, ciGate)}\n`);
    } else {
      process.stdout.write(`${renderOverview(sessions, fleet, { noColor: values['no-color'], ciGate })}\n`);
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
  if (argv[0] === 'statusline' && !process.stdin.isTTY) {
    readNonTtyStdin(40).then((stdinText) => {
      const exitCode = runCli(argv, { stdinText });
      if (exitCode !== 0) process.exitCode = exitCode;
    });
  } else {
    const exitCode = runCli(argv);
    if (exitCode !== 0) process.exitCode = exitCode;
  }
}
