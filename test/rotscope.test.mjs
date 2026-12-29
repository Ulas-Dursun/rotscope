import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { handleJsonRpcMessage } from '../src/mcp/server.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { AGENTS, VERSION, ZONES, parseWindowBudget, resolveWindowBudget } from '../src/core/model.mjs';
import { detectDuplicateReads, normalizeFilePath } from '../src/core/duplicates.mjs';
import { classifyZone, computeSessionMetrics, summarizeFleet } from '../src/core/metrics.mjs';
import { buildSessionAdvice } from '../src/core/advisor.mjs';
import { parseClaudeSession } from '../src/adapters/claude-code.mjs';
import { parseCodexSession } from '../src/adapters/codex.mjs';
import { parseGeminiCliSession } from '../src/adapters/gemini-cli.mjs';
import { parseAntigravitySession } from '../src/adapters/antigravity.mjs';
import { discoverSessions, findSessionByPrefix, normalizeAgentFilter } from '../src/adapters/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, 'fixtures');
const CLAUDE_FIXTURE = path.join(FIXTURES_DIR, 'claude-sample.jsonl');
const CODEX_FIXTURE = path.join(FIXTURES_DIR, 'codex-sample.jsonl');
const GEMINI_CLI_FIXTURE = path.join(FIXTURES_DIR, 'gemini-cli-sample.json');
const ANTIGRAVITY_FIXTURE = path.join(FIXTURES_DIR, 'antigravity-sample.jsonl');
const CLI_BIN = path.resolve(__dirname, '..', 'bin', 'rotscope.mjs');

test('normalizeFilePath & detectDuplicateReads handle cross-platform paths and disjoint ranges', () => {
  assert.equal(normalizeFilePath('C:\\Repo\\src\\auth.ts'), 'c:/Repo/src/auth.ts');
  assert.equal(normalizeFilePath('"./src//utils/./http.mjs/"'), 'src/utils/http.mjs');

  const report = detectDuplicateReads([
    { path: 'C:\\Repo\\src\\auth.ts', estimatedTokens: 1800, step: 1 },
    { path: 'c:/Repo/src/auth.ts', estimatedTokens: 1800, step: 3 },
    { path: '/workspace/large.ts', startLine: 1, endLine: 200, estimatedTokens: 1200, step: 2 },
    { path: '/workspace/large.ts', startLine: 201, endLine: 400, estimatedTokens: 1200, step: 4 },
  ]);

  assert.equal(report.totalDuplicateFiles, 1);
  assert.equal(report.totalRedundantReads, 1);
  assert.equal(report.items[0].basename, 'auth.ts');
  assert.equal(report.items[0].reads, 2);
  assert.equal(report.items[0].wastedTokens, 1800);
});

test('classifyZone, normalizeAgentFilter, and resolveWindowBudget cover all 4 agents', () => {
  assert.equal(classifyZone(20, 82), ZONES.SMART);
  assert.equal(classifyZone(40, 85), ZONES.CAUTION);
  assert.equal(classifyZone(22, 58), ZONES.CAUTION);
  assert.equal(classifyZone(60, 80), ZONES.ROT);
  assert.equal(classifyZone(18, 42), ZONES.ROT);
  assert.equal(classifyZone(70, 90), ZONES.CRITICAL);

  assert.equal(normalizeAgentFilter('claude'), AGENTS.CLAUDE_CODE);
  assert.equal(normalizeAgentFilter('codex'), AGENTS.CODEX);
  assert.equal(normalizeAgentFilter('gemini'), AGENTS.GEMINI_CLI);
  assert.equal(normalizeAgentFilter('antigravity'), AGENTS.ANTIGRAVITY);

  assert.equal(resolveWindowBudget('claude-sonnet-4-20250514', AGENTS.CLAUDE_CODE), 200_000);
  assert.equal(resolveWindowBudget('gpt-5-codex', AGENTS.CODEX), 200_000);
  assert.equal(resolveWindowBudget('gemini-2.5-pro', AGENTS.GEMINI_CLI), 1_000_000);
  assert.equal(resolveWindowBudget('gemini-2.5-pro', AGENTS.ANTIGRAVITY), 1_000_000);
});

test('Claude Code adapter parses multi-turn usage, duplicate reads, tool bloat, and cache hits', () => {
  const session = parseClaudeSession(CLAUDE_FIXTURE);

  assert.equal(session.id, 'cc41f900-1111-4000-8000-000000000001');
  assert.equal(session.agent, AGENTS.CLAUDE_CODE);
  assert.equal(session.model, 'claude-sonnet-4-20250514');
  assert.equal(session.windowBudgetTokens, 200_000);
  assert.equal(session.currentContextTokens, 34_000);
  assert.equal(session.turns.userTurns, 1);
  assert.equal(session.turns.assistantSteps, 5);
  assert.equal(session.turns.toolCalls, 5);
  assert.equal(session.metrics.kvCacheHitPercent, 91);

  assert.equal(session.duplicateReads.length, 1);
  assert.equal(session.duplicateReads[0].basename, 'client.ts');
  assert.equal(session.duplicateReads[0].reads, 3);
  assert.ok(session.duplicateReads[0].wastedTokens >= 5_000);

  assert.ok(session.metrics.oversizedToolTokens >= 15_000);
  assert.equal(session.metrics.signalRatioPercent + session.metrics.wastePercent, 100);
  assert.ok(session.metrics.signalRatioPercent < 50);
  assert.equal(session.metrics.zone, ZONES.ROT);
  assert.ok(session.touchedFiles.some((f) => f.endsWith('client.ts')));
});

test('Codex CLI adapter parses rollout JSONL, inclusive cached_input_tokens, shell cat reads, and apply_patch', () => {
  const session = parseCodexSession(CODEX_FIXTURE);

  assert.equal(session.id, 'cx90d120-3333-4000-8000-000000000003');
  assert.equal(session.agent, AGENTS.CODEX);
  assert.equal(session.model, 'gpt-5-codex');
  assert.equal(session.windowBudgetTokens, 200_000);
  assert.equal(session.currentContextTokens, 28_400);
  assert.equal(session.turns.userTurns, 1);
  assert.equal(session.turns.assistantSteps, 5);
  assert.equal(session.turns.toolCalls, 4);
  assert.equal(session.metrics.kvCacheHitPercent, 91);

  assert.equal(session.duplicateReads.length, 1);
  assert.equal(session.duplicateReads[0].basename, 'wal.ts');
  assert.equal(session.duplicateReads[0].reads, 2);
  assert.equal(session.metrics.oversizedToolTokens, 1_500);
  assert.equal(session.metrics.zone, ZONES.SMART);
  assert.equal(session.metrics.signalRatioPercent, 86);
  assert.ok(session.touchedFiles.some((f) => f.endsWith('wal.ts')));
  assert.ok(session.advice.tips.some((t) => t.message.includes('AGENTS.md')));
});

test('Gemini CLI adapter parses session JSON, thoughts, duplicate read_file calls, and large shell outputs', () => {
  const session = parseGeminiCliSession(GEMINI_CLI_FIXTURE);

  assert.equal(session.id, 'gm83c210-4444-4000-8000-000000000004');
  assert.equal(session.agent, AGENTS.GEMINI_CLI);
  assert.equal(session.model, 'gemini-2.5-pro');
  assert.equal(session.windowBudgetTokens, 1_000_000);
  assert.equal(session.currentContextTokens, 64_000);
  assert.equal(session.turns.userTurns, 1);
  assert.equal(session.turns.assistantSteps, 4);
  assert.equal(session.turns.toolCalls, 4);
  assert.equal(session.metrics.kvCacheHitPercent, 84);

  assert.equal(session.duplicateReads.length, 1);
  assert.equal(session.duplicateReads[0].basename, 'pool.ts');
  assert.equal(session.duplicateReads[0].reads, 2);
  assert.ok(session.metrics.oversizedToolTokens >= 18_000);
  assert.equal(session.metrics.zone, ZONES.CAUTION);
  assert.ok(session.touchedFiles.some((f) => f.endsWith('pool.ts')));
  assert.ok(session.advice.tips.some((t) => t.message.includes('GEMINI.md')));
});

test('Antigravity adapter parses planner responses, quoted paths, and clean SMART signal', () => {
  const session = parseAntigravitySession(ANTIGRAVITY_FIXTURE);

  assert.equal(session.id, 'ag72b400-2222-4000-8000-000000000002');
  assert.equal(session.agent, AGENTS.ANTIGRAVITY);
  assert.equal(session.model, 'gemini-2.5-pro');
  assert.equal(session.windowBudgetTokens, 1_000_000);
  assert.equal(session.currentContextTokens, 33_500);
  assert.equal(session.turns.userTurns, 1);
  assert.equal(session.turns.assistantSteps, 4);
  assert.equal(session.metrics.kvCacheHitPercent, 93);
  assert.equal(session.isSubagent, false);

  assert.equal(session.duplicateReads.length, 1);
  assert.equal(session.duplicateReads[0].basename, 'router.mjs');
  assert.equal(session.duplicateReads[0].reads, 2);
  assert.equal(session.metrics.zone, ZONES.SMART);
  assert.ok(session.metrics.signalRatioPercent >= 65);
});

test('advisor generates agent-tailored /compact prompts and hygiene warnings', () => {
  const claudeSession = parseClaudeSession(CLAUDE_FIXTURE);

  assert.ok(claudeSession.advice.compactPrompt.startsWith('/compact '));
  assert.ok(claudeSession.advice.compactPrompt.includes('client.ts'));
  assert.ok(claudeSession.advice.tips.some((t) => t.kind === 'duplicate_reads'));
  assert.ok(claudeSession.advice.tips.some((t) => t.kind === 'subagent_offload'));

  const customCritical = computeSessionMetrics({
    id: 'crit-001',
    agent: AGENTS.ANTIGRAVITY,
    model: 'gemini-2.5-pro',
    currentContextTokens: 760_000,
    basePrefixTokens: 30_000,
    userTurns: 10,
    assistantSteps: 30,
    categoryRaw: { fileRead: 300_000, commandOutput: 350_000, subagent: 0, dialogue: 80_000 },
  });
  const advice = buildSessionAdvice(customCritical);
  assert.equal(customCritical.metrics.zone, ZONES.CRITICAL);
  assert.equal(advice.severity, 'high');
  assert.equal(advice.shouldCompactNow, true);
});

test('discoverSessions, findSessionByPrefix, and summarizeFleet aggregate all 4 agent fixtures', () => {
  const sessions = discoverSessions({ dir: FIXTURES_DIR, agent: 'all', limit: 10 });
  assert.equal(sessions.length, 4);

  const fleet = summarizeFleet(sessions);
  assert.equal(fleet.sessionCount, 4);
  assert.equal(fleet.worstSessionId, 'cc41f900-1111-4000-8000-000000000001');
  assert.ok(fleet.duplicateAndBloatTokens > 45_000);

  assert.equal(findSessionByPrefix('ag72b400', { dir: FIXTURES_DIR })?.agent, AGENTS.ANTIGRAVITY);
  assert.equal(findSessionByPrefix('cx90d120', { dir: FIXTURES_DIR })?.agent, AGENTS.CODEX);
  assert.equal(findSessionByPrefix('gm83c210', { dir: FIXTURES_DIR })?.agent, AGENTS.GEMINI_CLI);
  assert.equal(findSessionByPrefix('cc41f900', { dir: FIXTURES_DIR })?.agent, AGENTS.CLAUDE_CODE);
});

test('CLI statusline mode supports Claude Code stdin JSON, --no-color, fallback scan, and --json', () => {
  // Exercise Unicode independently of the developer's terminal. ASCII is tested separately.
  const env = { ...process.env, TERM: 'xterm-256color', ROTSCOPE_ASCII: '0' };
  // 1. Stdin JSON with transcript_path pointing to ROT Claude session
  const rotStatus = spawnSync(process.execPath, [CLI_BIN, 'statusline', '--no-color'], {
    env,
    input: JSON.stringify({ transcript_path: CLAUDE_FIXTURE }),
    encoding: 'utf8',
  });
  assert.equal(rotStatus.status, 0);
  assert.equal(
    rotStatus.stdout.trim(),
    '🔴 ROT 30% sig · 3 dup reads · 23.8K waste → /compact',
  );

  // 2. Stdin JSON with transcript_path pointing to SMART Codex session
  const smartStatus = spawnSync(process.execPath, [CLI_BIN, 'statusline', '--no-color'], {
    env,
    input: JSON.stringify({ transcript_path: CODEX_FIXTURE }),
    encoding: 'utf8',
  });
  assert.equal(smartStatus.status, 0);
  assert.equal(
    smartStatus.stdout.trim(),
    '🟢 SMART 86% sig · 28.4K/200K · 91% cache',
  );

  // 3. Fallback when stdin is empty: picks most recently updated session in --dir (Gemini CLI CAUTION)
  const fallbackStatus = spawnSync(
    process.execPath,
    [CLI_BIN, 'statusline', '--dir', FIXTURES_DIR, '--no-color'],
    { env, input: '', encoding: 'utf8' },
  );
  assert.equal(fallbackStatus.status, 0);
  assert.match(fallbackStatus.stdout.trim(), /^🟡 CAUTION \d+% sig · 64K\/1M · 2 dup reads · /);

  // 4. Statusline --json mode
  const jsonStatus = spawnSync(
    process.execPath,
    [CLI_BIN, 'statusline', '--dir', FIXTURES_DIR, '--agent', 'antigravity', '--json'],
    { input: '', encoding: 'utf8' },
  );
  assert.equal(jsonStatus.status, 0);
  const parsedStatus = JSON.parse(jsonStatus.stdout);
  assert.equal(parsedStatus.zone, ZONES.SMART);
  assert.equal(parsedStatus.agent, AGENTS.ANTIGRAVITY);
  assert.match(parsedStatus.statusline, /SMART 79% sig/);
});

test('CLI --json and --ci --max-waste exit codes behave deterministically', () => {
  // 1. Overview --json
  const jsonRun = spawnSync(process.execPath, [CLI_BIN, '--dir', FIXTURES_DIR, '--json'], {
    encoding: 'utf8',
  });
  assert.equal(jsonRun.status, 0);
  const parsed = JSON.parse(jsonRun.stdout);
  assert.equal(parsed.fleet.sessionCount, 4);
  assert.equal(parsed.sessions.length, 4);

  // 2. CI FAIL when worst waste (~71%) exceeds --max-waste 35
  const ciFail = spawnSync(
    process.execPath,
    [CLI_BIN, '--dir', FIXTURES_DIR, '--ci', '--max-waste', '35', '--no-color'],
    { encoding: 'utf8' },
  );
  assert.equal(ciFail.status, 1);
  assert.match(ciFail.stdout, /CI GATE FAIL/);

  // 3. CI PASS when inspecting clean Codex session (14% waste <= 35%)
  const ciPass = spawnSync(
    process.execPath,
    [CLI_BIN, 'session', 'cx90d120', '--dir', FIXTURES_DIR, '--ci', '--max-waste', '35', '--no-color'],
    { encoding: 'utf8' },
  );
  assert.equal(ciPass.status, 0);
  assert.match(ciPass.stdout, /CI GATE PASS/);
});

test('MCP health and dashboard report subagent metrics without transcript-derived roles', (t) => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'rotscope-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.copyFileSync(CLAUDE_FIXTURE, path.join(dir, 'parent.jsonl'));
  const childDir = path.join(dir, 'subagents');
  fs.mkdirSync(childDir);
  const child = fs.readFileSync(CLAUDE_FIXTURE, 'utf8')
    .replace('Fix intermittent retry timeout', 'Private child prompt');
  fs.writeFileSync(path.join(childDir, 'agent-child.jsonl'), child);
  const [parent] = discoverSessions({ dir });
  assert.match(parent.subagents.items[0].role, /Private child prompt/);
  for (const name of ['check_context_health', 'open_rotscope_dashboard']) {
    const { result } = handleJsonRpcMessage({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} },
    }, { defaultDir: dir });
    const data = result.structuredContent;
    const sub = (data.selectedSession || data).subagents;
    assert.equal(sub.count, 1);
    assert.ok(sub.items[0].totalOutputTokens > 0);
    assert.equal(sub.items[0].steps, parent.subagents.items[0].steps);
    assert.equal('role' in sub.items[0], false);
    assert.doesNotMatch(JSON.stringify(result), /Private child prompt/);
  }
});

function spawnMcpFixtureServer(extraArgs = []) {
  const child = spawn(process.execPath, [CLI_BIN, 'mcp', '--dir', FIXTURES_DIR, ...extraArgs], {
    // Keep stderr assertions strict without loading host runtime flags into this offline fixture.
    env: { ...process.env, NODE_USE_ENV_PROXY: '0' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stderrText = '';
  child.stderr.on('data', (chunk) => {
    stderrText += chunk.toString('utf8');
  });

  return {
    child,
    getStderr: () => stderrText,
  };
}

test('MCP stdio server E2E (NDJSON): initialize, tools/list, tools/call (all 3 tools), and JSON-RPC error resilience', async () => {
  const { child, getStderr } = spawnMcpFixtureServer();

  const responses = [];
  let lineBuf = '';
  let notifyWaiters = () => {};

  child.stdout.on('data', (chunk) => {
    lineBuf += chunk.toString('utf8');
    let nl = lineBuf.indexOf('\n');
    while (nl !== -1) {
      const line = lineBuf.slice(0, nl).trim();
      lineBuf = lineBuf.slice(nl + 1);
      if (line) {
        responses.push(JSON.parse(line));
      }
      nl = lineBuf.indexOf('\n');
    }
    notifyWaiters();
  });

  const waitForCount = (targetCount, timeoutMs = 4000) =>
    new Promise((resolve, reject) => {
      if (responses.length >= targetCount) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for ${targetCount} MCP responses (got ${responses.length}). stderr=${getStderr()}`));
      }, timeoutMs);
      notifyWaiters = () => {
        if (responses.length >= targetCount) {
          clearTimeout(timer);
          resolve();
        }
      };
    });

  const sendLine = (obj) => {
    child.stdin.write(`${JSON.stringify(obj)}\n`);
  };

  try {
    // 1. initialize + notifications/initialized + ping + tools/list
    sendLine({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'rotscope-e2e', version: '1.0.0' },
      },
    });
    sendLine({ jsonrpc: '2.0', method: 'notifications/initialized' });
    sendLine({ jsonrpc: '2.0', id: 2, method: 'ping' });
    sendLine({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });

    await waitForCount(3);

    const initRes = responses[0];
    assert.equal(initRes.id, 1);
    assert.equal(initRes.result.protocolVersion, '2025-03-26');
    assert.equal(initRes.result.serverInfo.name, 'rotscope');
    assert.equal(initRes.result.serverInfo.version, VERSION);
    assert.ok(initRes.result.capabilities.tools);
    assert.ok(initRes.result.capabilities.resources);

    assert.deepEqual(responses[1], { jsonrpc: '2.0', id: 2, result: {} });

    const toolsRes = responses[2];
    assert.equal(toolsRes.id, 3);
    const toolNames = toolsRes.result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, [
      'open_rotscope_dashboard',
      'check_context_health',
      'list_recent_sessions',
      'get_compact_plan',
    ]);

    // 2. Call all 3 core MCP tools
    sendLine({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'check_context_health', arguments: { sessionId: 'cc41f900' } },
    });
    sendLine({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'list_recent_sessions', arguments: { limit: 3 } },
    });
    sendLine({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'get_compact_plan', arguments: { sessionId: 'cc41f900', mode: 'high' } },
    });
    await waitForCount(6);

    const healthText = responses[3].result.content[0].text;
    assert.match(healthText, /ROT/);
    assert.match(healthText, /client\.ts/);
    assert.doesNotMatch(healthText, /Fix intermittent retry timeout/);
    assert.doesNotMatch(healthText, /Run full verbose integration suite/);
    assert.match(healthText, /91%/);
    assert.equal(responses[3].result.structuredContent.shortId, 'cc41f900');
    assert.equal('title' in responses[3].result.structuredContent, false);
    assert.equal('label' in responses[3].result.structuredContent.topBloatingSteps[0], false);

    const listText = responses[4].result.content[0].text;
    assert.match(listText, /Recent Agent Sessions \(3 scanned/);
    assert.match(listText, /gm83c210/);
    assert.doesNotMatch(listText, /Fix intermittent retry timeout/);
    assert.equal(responses[4].result.structuredContent.sessions.length, 3);
    assert.equal('title' in responses[4].result.structuredContent.sessions[0], false);

    const compactText = responses[5].result.content[0].text;
    assert.match(compactText, /`high` → \*\*HIGH\*\*/);
    assert.match(compactText, /\/compact Aggressively prune all past command logs/);
    assert.match(compactText, /client\.ts/);
    assert.match(compactText, /Subagent Offload/);
    assert.equal(responses[5].result.structuredContent.effectiveSeverity, 'high');

    // 3. Error handling: unknown method (-32601), invalid params (-32602), missing sessionId (isError), parse error (-32700), then healthy ping
    sendLine({ jsonrpc: '2.0', id: 7, method: 'prompts/get' });
    sendLine({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'get_compact_plan', arguments: { mode: 'turbo-invalid' } },
    });
    sendLine({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'check_context_health', arguments: { sessionId: 'deadbeef999' } },
    });
    child.stdin.write('not-valid-json\n');
    sendLine({ jsonrpc: '2.0', id: 10, method: 'ping' });

    await waitForCount(11);

    assert.equal(responses[6].id, 7);
    assert.equal(responses[6].error.code, -32601);

    assert.equal(responses[7].id, 8);
    assert.equal(responses[7].error.code, -32602);

    assert.equal(responses[8].id, 9);
    assert.equal(responses[8].result.isError, true);
    assert.match(responses[8].result.content[0].text, /Session not found/);

    assert.equal(responses[9].id, null);
    assert.equal(responses[9].error.code, -32700);

    assert.deepEqual(responses[10], { jsonrpc: '2.0', id: 10, result: {} });
    assert.equal(getStderr(), '');
  } finally {
    child.stdin.end();
    await new Promise((resolve) => child.once('close', resolve));
  }
});

test('MCP stdio server E2E (Content-Length LSP framing): handles chunked headers and UTF-8 byte lengths', async () => {
  const { child, getStderr } = spawnMcpFixtureServer(['--agent', 'antigravity']);

  let outBuf = Buffer.alloc(0);
  const framedResponses = [];
  let notify = () => {};

  child.stdout.on('data', (chunk) => {
    outBuf = Buffer.concat([outBuf, chunk]);
    while (outBuf.length > 0) {
      const sep = outBuf.indexOf('\r\n\r\n');
      if (sep === -1) break;
      const header = outBuf.subarray(0, sep).toString('ascii');
      const m = header.match(/Content-Length:\s*(\d+)/i);
      assert.ok(m, `Expected Content-Length header, got: ${header}`);
      const len = Number(m[1]);
      const bodyStart = sep + 4;
      if (outBuf.length < bodyStart + len) break;
      const jsonStr = outBuf.subarray(bodyStart, bodyStart + len).toString('utf8');
      outBuf = outBuf.subarray(bodyStart + len);
      framedResponses.push(JSON.parse(jsonStr));
    }
    notify();
  });

  const waitForFramed = (count, timeoutMs = 4000) =>
    new Promise((resolve, reject) => {
      if (framedResponses.length >= count) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for ${count} framed MCP responses. stderr=${getStderr()}`));
      }, timeoutMs);
      notify = () => {
        if (framedResponses.length >= count) {
          clearTimeout(timer);
          resolve();
        }
      };
    });

  const writeFramed = (obj) => {
    const body = JSON.stringify(obj);
    const len = Buffer.byteLength(body, 'utf8');
    const frame = `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${len}\r\n\r\n${body}`;
    // Split into 2 chunks to exercise stream reassembly
    const mid = Math.floor(frame.length / 2);
    child.stdin.write(frame.slice(0, mid));
    child.stdin.write(frame.slice(mid));
  };

  try {
    writeFramed({
      jsonrpc: '2.0',
      id: 'init-cl',
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'cursor-sim', version: '0.1' } },
    });
    writeFramed({
      jsonrpc: '2.0',
      id: 'health-cl',
      method: 'tools/call',
      params: { name: 'check_context_health', arguments: {} },
    });

    await waitForFramed(2);

    assert.equal(framedResponses[0].id, 'init-cl');
    assert.equal(framedResponses[0].result.protocolVersion, '2024-11-05');

    assert.equal(framedResponses[1].id, 'health-cl');
    const text = framedResponses[1].result.content[0].text;
    assert.match(text, /ag72b400/);
    assert.match(text, /SMART/);
    assert.equal(getStderr(), '');
  } finally {
    child.stdin.end();
    await new Promise((resolve) => child.once('close', resolve));
  }
});

test('MCP Apps E2E: resources/list, resources/read (ui://rotscope/dashboard.html), and open_rotscope_dashboard', async () => {
  const { child, getStderr } = spawnMcpFixtureServer();

  const responses = [];
  let lineBuf = '';
  let notifyWaiters = () => {};

  child.stdout.on('data', (chunk) => {
    lineBuf += chunk.toString('utf8');
    let nl = lineBuf.indexOf('\n');
    while (nl !== -1) {
      const line = lineBuf.slice(0, nl).trim();
      lineBuf = lineBuf.slice(nl + 1);
      if (line) {
        responses.push(JSON.parse(line));
      }
      nl = lineBuf.indexOf('\n');
    }
    notifyWaiters();
  });

  const waitForCount = (targetCount, timeoutMs = 4000) =>
    new Promise((resolve, reject) => {
      if (responses.length >= targetCount) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for ${targetCount} MCP App responses (got ${responses.length}). stderr=${getStderr()}`));
      }, timeoutMs);
      notifyWaiters = () => {
        if (responses.length >= targetCount) {
          clearTimeout(timer);
          resolve();
        }
      };
    });

  const sendLine = (obj) => {
    child.stdin.write(`${JSON.stringify(obj)}\n`);
  };

  try {
    sendLine({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'antigravity-sim', version: '2.0.0' },
      },
    });
    sendLine({ jsonrpc: '2.0', id: 2, method: 'resources/list', params: {} });
    sendLine({
      jsonrpc: '2.0',
      id: 3,
      method: 'resources/read',
      params: { uri: 'ui://rotscope/dashboard.html' },
    });
    sendLine({
      jsonrpc: '2.0',
      id: 4,
      method: 'resources/read',
      params: { uri: 'ui://rotscope/missing.html' },
    });
    sendLine({ jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} });
    sendLine({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'open_rotscope_dashboard', arguments: { sessionId: 'cc41f900' } },
    });

    await waitForCount(6);

    // 1. capabilities.resources advertised
    assert.deepEqual(responses[0].result.capabilities.resources, {
      subscribe: false,
      listChanged: false,
    });

    // 2. resources/list returns ui://rotscope/dashboard.html with MCP App MIME type
    const resList = responses[1].result.resources;
    assert.equal(resList.length, 1);
    assert.equal(resList[0].uri, 'ui://rotscope/dashboard.html');
    assert.equal(resList[0].mimeType, 'text/html;profile=mcp-app');

    // 3. resources/read returns self-contained HTML with postMessage JSON-RPC bridge
    const resRead = responses[2].result.contents;
    assert.equal(resRead.length, 1);
    assert.equal(resRead[0].uri, 'ui://rotscope/dashboard.html');
    assert.equal(resRead[0].mimeType, 'text/html;profile=mcp-app');
    assert.match(resRead[0].text, /<!DOCTYPE html>/i);
    assert.match(resRead[0].text, /postMessage/);
    assert.match(resRead[0].text, /ui\/initialize/);
    assert.match(resRead[0].text, /ui\/notifications\/initialized/);
    assert.match(resRead[0].text, /ui\/notifications\/tool-result/);
    assert.match(resRead[0].text, /tools\/call/);
    assert.equal(resRead[0]._meta.ui.prefersBorder, false);

    // 4. Unknown resource URI returns -32002
    assert.equal(responses[3].error.code, -32002);

    // 5. tools/list includes open_rotscope_dashboard with MCP Apps _meta
    const tools = responses[4].result.tools;
    const dashTool = tools.find((t) => t.name === 'open_rotscope_dashboard');
    assert.ok(dashTool, 'open_rotscope_dashboard missing from tools/list');
    assert.equal(dashTool._meta.ui.resourceUri, 'ui://rotscope/dashboard.html');
    assert.ok(Array.isArray(dashTool._meta['com.google.antigravity/ui'].entrypoints));
    assert.ok(dashTool._meta['com.google.antigravity/ui'].entrypoints.some((e) => e.type === 'aux_pane'));

    const healthTool = tools.find((t) => t.name === 'check_context_health');
    assert.equal(healthTool._meta.ui.resourceUri, 'ui://rotscope/dashboard.html');

    // 6. tools/call on open_rotscope_dashboard returns Markdown + structured fleet/session/compactPlan data
    const dashRes = responses[5].result;
    assert.match(dashRes.content[0].text, /Rotscope Context Rot Dashboard \(4 scanned/);
    const sc = dashRes.structuredContent;
    assert.equal(sc.version, VERSION);
    assert.equal(sc.fleet.sessionCount, 4);
    assert.equal(sc.sessions.length, 4);
    assert.equal(sc.selectedSession.shortId, 'cc41f900');
    assert.equal(sc.selectedSession.metrics.zone, ZONES.ROT);
    assert.doesNotMatch(JSON.stringify(dashRes), /Fix intermittent retry timeout|Run full verbose integration suite/);
    assert.equal('title' in sc.selectedSession, false);
    assert.ok(sc.sessions.every((session) => !('title' in session)));
    assert.equal('label' in sc.selectedSession.topBloatingSteps[0], false);
    assert.ok(sc.compactPlan.compactCommand.startsWith('/compact '));
    assert.equal(getStderr(), '');
  } finally {
    child.stdin.end();
    await new Promise((resolve) => child.once('close', resolve));
  }
});

test('zero-dependency packaging, plugin manifests, MCP App UI asset, and SKILL.md metadata are valid', () => {
  const repoRoot = path.resolve(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const agyPlugin = JSON.parse(fs.readFileSync(path.join(repoRoot, 'plugin.json'), 'utf8'));
  const agyMcp = JSON.parse(fs.readFileSync(path.join(repoRoot, 'mcp_config.json'), 'utf8'));
  const claudePlugin = JSON.parse(fs.readFileSync(path.join(repoRoot, '.claude-plugin', 'plugin.json'), 'utf8'));
  const claudeMcp = JSON.parse(fs.readFileSync(path.join(repoRoot, '.mcp.json'), 'utf8'));
  const skillMd = fs.readFileSync(path.join(repoRoot, 'skills', 'rotscope', 'SKILL.md'), 'utf8');
  const uiHtmlPath = path.join(repoRoot, 'src', 'mcp', 'ui', 'dashboard.html');

  assert.match(VERSION, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/);
  assert.equal(pkg.version, VERSION);
  for (const file of ['README.md', 'README.tr.md', 'skills/rotscope/SKILL.md', '.github/ISSUE_TEMPLATE/bug_report.md']) {
    const text = fs.readFileSync(path.join(repoRoot, file), 'utf8');
    const invocations = [...text.matchAll(/\bnpx\s+(?:-y\s+)?(rotscope[^\s"`']*)/g)];
    assert.ok(invocations.length, file);
    for (const [, ref] of invocations) assert.equal(ref, `rotscope@${pkg.version}`, file);
  }
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
  assert.ok(fs.existsSync(uiHtmlPath), 'src/mcp/ui/dashboard.html must exist');

  for (const kw of ['mcp', 'mcp-apps', 'cursor', 'windsurf', 'vibe-coding']) {
    assert.ok(pkg.keywords.includes(kw), `Missing keyword: ${kw}`);
  }
  for (const entry of ['src', 'skills', 'plugin.json', 'mcp_config.json']) {
    assert.ok(pkg.files.includes(entry), `Missing files entry: ${entry}`);
  }

  assert.equal(agyPlugin.name, 'rotscope');
  assert.equal(agyPlugin.version, VERSION);
  assert.deepEqual(agyMcp.mcpServers.rotscope, {
    command: 'npx',
    args: ['-y', `rotscope@${VERSION}`, 'mcp'],
  });

  assert.equal(claudePlugin.name, 'rotscope');
  assert.equal(claudePlugin.version, VERSION);
  assert.deepEqual(claudeMcp.mcpServers.rotscope, {
    command: 'npx',
    args: ['-y', `rotscope@${VERSION}`, 'mcp'],
  });

  assert.match(skillMd, /^---\r?\nname:\s*rotscope\r?\ndescription:/);
  assert.match(skillMd, /open_rotscope_dashboard/);
  assert.match(skillMd, /check_context_health/);
  assert.match(skillMd, /get_compact_plan/);
  assert.ok(
    fs.existsSync(path.join(repoRoot, '.github', 'workflows', 'release.yml')),
    '.github/workflows/release.yml must exist',
  );
  const marketplace = JSON.parse(
    fs.readFileSync(path.join(repoRoot, '.claude-plugin', 'marketplace.json'), 'utf8'),
  );
  assert.equal(marketplace.name, 'rotscope');
  assert.equal(marketplace.metadata.version, VERSION);
  assert.equal(marketplace.plugins[0].name, 'rotscope');
  assert.equal(marketplace.plugins[0].version, VERSION);
  assert.ok(fs.existsSync(path.join(repoRoot, 'docs', 'assets', 'hero-dark.svg')));
  assert.ok(fs.existsSync(path.join(repoRoot, 'docs', 'assets', 'hero-light.svg')));
  assert.ok(fs.existsSync(path.join(repoRoot, 'README.tr.md')));
});

test('parseWindowBudget and resolveWindowBudget accurately handle 128K/200K/1M/2M suffixes and overrides', () => {
  assert.equal(parseWindowBudget('200k'), 200_000);
  assert.equal(parseWindowBudget('1M'), 1_000_000);
  assert.equal(parseWindowBudget('1.5m'), 1_500_000);
  assert.equal(parseWindowBudget('1_000_000'), 1_000_000);
  assert.equal(parseWindowBudget('500'), null);
  assert.equal(parseWindowBudget('invalid'), null);
  assert.equal(parseWindowBudget(''), null);

  assert.equal(resolveWindowBudget('claude-sonnet-4[1m]', AGENTS.CLAUDE_CODE), 1_000_000);
  assert.equal(resolveWindowBudget('claude-opus-4-6-1m', AGENTS.CLAUDE_CODE), 1_000_000);
  assert.equal(resolveWindowBudget('gemini-2.5-pro-2m', AGENTS.GEMINI_CLI), 2_000_000);
  assert.equal(resolveWindowBudget('gpt-4o', AGENTS.CODEX), 128_000);
  assert.equal(resolveWindowBudget('gpt-4o-mini', AGENTS.CODEX), 128_000);
  assert.equal(resolveWindowBudget('o4-mini', AGENTS.CODEX), 200_000);
  assert.equal(
    resolveWindowBudget('claude-sonnet-4-20250514', AGENTS.CLAUDE_CODE, { budgetOverride: '1m' }),
    1_000_000,
  );
});

test('CLI handles flags before statusline, Claude stdin context_window_size, --budget, and --ascii / TERM=dumb', () => {
  // 1. Flags before `statusline` still read piped stdin JSON and respect context_window.context_window_size
  const preFlagStatus = spawnSync(
    process.execPath,
    [CLI_BIN, '--no-color', '--ascii', 'statusline'],
    {
      input: JSON.stringify({
        transcript_path: CODEX_FIXTURE,
        context_window: { context_window_size: 1_000_000 },
      }),
      encoding: 'utf8',
    },
  );
  assert.equal(preFlagStatus.status, 0);
  assert.equal(
    preFlagStatus.stdout.trim(),
    '[OK] SMART 86% sig | 28.4K/1M | 91% cache',
  );
  assert.match(preFlagStatus.stdout, /^[\x20-\x7e\r\n]+$/);

  // 2. Explicit --budget overrides default model budget on CLI session JSON
  const budgetRun = spawnSync(
    process.execPath,
    [CLI_BIN, 'session', 'cc41f900', '--dir', FIXTURES_DIR, '--budget', '1m', '--json'],
    { encoding: 'utf8' },
  );
  assert.equal(budgetRun.status, 0);
  const budgetJson = JSON.parse(budgetRun.stdout);
  assert.equal(budgetJson.session.windowBudgetTokens, 1_000_000);
  assert.equal(budgetJson.session.windowUsagePercent, 3.4);

  // 3. Invalid --budget exits with code 1 and clear stderr message
  const badBudget = spawnSync(
    process.execPath,
    [CLI_BIN, '--dir', FIXTURES_DIR, '--budget', 'notabudget'],
    { encoding: 'utf8' },
  );
  assert.equal(badBudget.status, 1);
  assert.match(badBudget.stderr, /Invalid --budget/);

  // 4. --ascii and TERM=dumb emit pure printable ASCII across overview and session detail
  const asciiOverview = spawnSync(
    process.execPath,
    [CLI_BIN, '--dir', FIXTURES_DIR, '--no-color', '--ascii'],
    { encoding: 'utf8' },
  );
  assert.equal(asciiOverview.status, 0);
  assert.match(asciiOverview.stdout, /^[\x20-\x7e\r\n]+$/);

  const dumbDetail = spawnSync(
    process.execPath,
    [CLI_BIN, 'session', 'cc41f900', '--dir', FIXTURES_DIR],
    { encoding: 'utf8', env: { ...process.env, TERM: 'dumb' } },
  );
  assert.equal(dumbDetail.status, 0);
  assert.match(dumbDetail.stdout, /^[\x20-\x7e\r\n]+$/);
});
