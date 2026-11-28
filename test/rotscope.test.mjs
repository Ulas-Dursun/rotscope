import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { AGENTS, ZONES, resolveWindowBudget } from '../src/core/model.mjs';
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
  // 1. Stdin JSON with transcript_path pointing to ROT Claude session
  const rotStatus = spawnSync(process.execPath, [CLI_BIN, 'statusline', '--no-color'], {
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
    { input: '', encoding: 'utf8' },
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
