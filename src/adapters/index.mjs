import fs from 'node:fs';
import path from 'node:path';
import { AGENTS } from '../core/model.mjs';
import { computeSessionMetrics } from '../core/metrics.mjs';
import {
  discoverClaudeSessions,
  getDefaultClaudeProjectsDir,
  parseClaudeSession,
  parseClaudeSessionRaw,
} from './claude-code.mjs';
import {
  discoverCodexSessions,
  getDefaultCodexSessionsDir,
  parseCodexSession,
  parseCodexSessionRaw,
} from './codex.mjs';
import {
  discoverGeminiCliSessions,
  getDefaultGeminiCliTmpDir,
  parseGeminiCliSession,
  parseGeminiCliSessionRaw,
} from './gemini-cli.mjs';
import {
  discoverAntigravitySessions,
  getDefaultAntigravityBrainDir,
  parseAntigravitySession,
} from './antigravity.mjs';

/**
 * Normalize user-supplied --agent flag value.
 *
 * @param {string} [raw='all']
 * @returns {'all'|'claude-code'|'codex'|'gemini-cli'|'antigravity'}
 */
export function normalizeAgentFilter(raw = 'all') {
  const val = String(raw || 'all').toLowerCase().trim();
  if (val === 'all') return 'all';
  if (val === 'claude' || val === 'claude-code' || val === 'claudecode') {
    return AGENTS.CLAUDE_CODE;
  }
  if (val === 'codex' || val === 'codex-cli' || val === 'openai') {
    return AGENTS.CODEX;
  }
  if (val === 'gemini' || val === 'gemini-cli' || val === 'geminicli') {
    return AGENTS.GEMINI_CLI;
  }
  if (val === 'antigravity' || val === 'agy') {
    return AGENTS.ANTIGRAVITY;
  }
  throw new Error(
    `Invalid --agent "${raw}". Expected one of: all, claude, codex, gemini, antigravity.`,
  );
}

/**
 * Inspect the opening bytes of a `.jsonl` or `.json` file to classify which
 * coding agent produced it (`claude-code`, `codex`, `gemini-cli`, or `antigravity`).
 *
 * @param {string} filePath
 * @returns {'claude-code'|'codex'|'gemini-cli'|'antigravity'|null}
 */
export function classifyTranscriptFile(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return null;
  }
  if (stat.size <= 0) return null;

  const lowerPath = filePath.toLowerCase();
  const sampleBytes = Math.min(stat.size, 32_768);
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.allocUnsafe(sampleBytes);
  let sample = '';
  try {
    const read = fs.readSync(fd, buf, 0, sampleBytes, 0);
    sample = buf.toString('utf8', 0, read);
  } finally {
    fs.closeSync(fd);
  }

  if (lowerPath.endsWith('.json')) {
    const trimmed = sample.trimStart();
    if (!trimmed.startsWith('{')) return null;
    if (
      sample.includes('"messages"') &&
      (sample.includes('"sessionId"') ||
        sample.includes('"projectHash"') ||
        sample.includes('"toolCalls"') ||
        /"type"\s*:\s*"gemini"/.test(sample))
    ) {
      return AGENTS.GEMINI_CLI;
    }
    return null;
  }

  for (const rawLine of sample.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    if (
      obj.type === 'USER_INPUT' ||
      obj.type === 'PLANNER_RESPONSE' ||
      obj.type === 'CHECKPOINT' ||
      typeof obj.step_index === 'number'
    ) {
      return AGENTS.ANTIGRAVITY;
    }

    if (
      obj.type === 'session_meta' ||
      obj.type === 'turn_context' ||
      obj.type === 'event_msg' ||
      obj.type === 'response_item' ||
      obj.type === 'token_usage_record'
    ) {
      return AGENTS.CODEX;
    }

    if (
      typeof obj.sessionId === 'string' ||
      typeof obj.isSidechain === 'boolean' ||
      obj.type === 'queue-operation' ||
      obj.type === 'file-history-snapshot' ||
      (obj.type === 'assistant' && obj.message && typeof obj.message === 'object') ||
      (obj.type === 'user' && obj.message && typeof obj.message === 'object')
    ) {
      return AGENTS.CLAUDE_CODE;
    }
  }

  return null;
}

/**
 * Parse a single known transcript file directly (used by `rotscope statusline` when
 * given a `transcript_path` on stdin).
 *
 * @param {string} filePath
 * @returns {Record<string, any>|null}
 */
export function parseSingleTranscriptFile(filePath, options = {}) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const kind = classifyTranscriptFile(filePath);
  const parseOpts = options.windowBudgetTokens
    ? { windowBudgetTokens: options.windowBudgetTokens }
    : {};
  if (kind === AGENTS.CLAUDE_CODE) return parseClaudeSession(filePath, parseOpts);
  if (kind === AGENTS.CODEX) return parseCodexSession(filePath, parseOpts);
  if (kind === AGENTS.GEMINI_CLI) return parseGeminiCliSession(filePath, parseOpts);
  if (kind === AGENTS.ANTIGRAVITY) {
    return parseAntigravitySession(filePath, { resolveSubagents: true, ...parseOpts });
  }
  return null;
}

const IGNORED_JSON_NAMES = new Set([
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'jsconfig.json',
  'settings.json',
  'plugin.json',
  'mcp_config.json',
  'mcp.json',
  '.mcp.json',
  'hooks.json',
]);

function collectCustomDirFiles(customDir, maxFiles = 2000) {
  const resolved = path.resolve(customDir);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Custom transcripts directory does not exist: ${resolved}`);
  }

  const stat = fs.statSync(resolved);
  if (stat.isFile()) {
    return [resolved];
  }

  const files = [];
  const stack = [resolved];
  while (stack.length > 0 && files.length < maxFiles) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    const namesInDir = new Set(entries.map((e) => e.name));
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
        if (ent.name.endsWith('.jsonl')) {
          // Avoid double-counting Antigravity's transcript_full.jsonl alongside transcript.jsonl
          if (ent.name === 'transcript_full.jsonl' && namesInDir.has('transcript.jsonl')) {
            continue;
          }
          files.push(full);
        } else if (ent.name.endsWith('.json') && !IGNORED_JSON_NAMES.has(ent.name.toLowerCase())) {
          files.push(full);
        }
      }
    }
  }

  return files;
}

function discoverFromCustomDir(customDir, agentFilter, includeSubagents = false, windowBudgetTokens = null) {
  const files = collectCustomDirFiles(customDir);
  const claudeMainById = new Map();
  const claudeSubsByParent = new Map();
  const claudeSubRaw = [];
  const codexById = new Map();
  const geminiById = new Map();
  const antigravitySessions = [];

  for (const filePath of files) {
    const kind = classifyTranscriptFile(filePath);
    if (!kind) continue;
    if (agentFilter !== 'all' && kind !== agentFilter) continue;

    try {
      if (kind === AGENTS.ANTIGRAVITY) {
        const summary = parseAntigravitySession(filePath, {
          resolveSubagents: true,
          windowBudgetTokens,
        });
        if (summary.turns.userTurns === 0 && summary.turns.assistantSteps === 0) continue;
        if (!includeSubagents && summary.isSubagent) continue;
        antigravitySessions.push(summary);
      } else if (kind === AGENTS.CODEX) {
        const raw = parseCodexSessionRaw(filePath);
        if (raw.userTurns === 0 && raw.assistantSteps === 0) continue;
        if (!includeSubagents && raw.isSubagent) continue;
        const prev = codexById.get(raw.id);
        if (!prev || raw.mtimeMs > prev.mtimeMs) {
          codexById.set(raw.id, raw);
        }
      } else if (kind === AGENTS.GEMINI_CLI) {
        const raw = parseGeminiCliSessionRaw(filePath);
        if (raw.userTurns === 0 && raw.assistantSteps === 0) continue;
        if (!includeSubagents && raw.isSubagent) continue;
        const prev = geminiById.get(raw.id);
        if (!prev || raw.mtimeMs > prev.mtimeMs) {
          geminiById.set(raw.id, raw);
        }
      } else if (kind === AGENTS.CLAUDE_CODE) {
        const raw = parseClaudeSessionRaw(filePath);
        if (raw.isSubagent) {
          if (raw.parentSessionId) {
            const list = claudeSubsByParent.get(raw.parentSessionId) || [];
            list.push({
              id: raw.id,
              role: raw.title || 'Subagent',
              model: raw.model,
              steps: raw.assistantSteps,
              peakContextTokens: raw.peakContextTokens,
              totalOutputTokens: raw.totalOutputTokens,
            });
            claudeSubsByParent.set(raw.parentSessionId, list);
          }
          claudeSubRaw.push(raw);
        } else if (raw.userTurns > 0 || raw.assistantSteps > 0) {
          const prev = claudeMainById.get(raw.id);
          if (!prev || raw.mtimeMs > prev.mtimeMs) {
            claudeMainById.set(raw.id, raw);
          }
        }
      }
    } catch {
      // Skip malformed files
    }
  }

  const results = [...antigravitySessions];
  for (const raw of claudeMainById.values()) {
    const subs = claudeSubsByParent.get(raw.id) || [];
    if (subs.length > 0) raw.subagents = [...raw.subagents, ...subs];
    if (windowBudgetTokens) raw.budgetOverrideTokens = windowBudgetTokens;
    results.push(computeSessionMetrics(raw));
  }
  for (const raw of codexById.values()) {
    if (windowBudgetTokens) raw.budgetOverrideTokens = windowBudgetTokens;
    results.push(computeSessionMetrics(raw));
  }
  for (const raw of geminiById.values()) {
    if (windowBudgetTokens) raw.budgetOverrideTokens = windowBudgetTokens;
    results.push(computeSessionMetrics(raw));
  }

  if (includeSubagents) {
    for (const sub of claudeSubRaw) {
      if (windowBudgetTokens) sub.budgetOverrideTokens = windowBudgetTokens;
      results.push(computeSessionMetrics(sub));
    }
  }

  results.sort((a, b) => {
    const ta = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
    const tb = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
    return tb - ta || a.id.localeCompare(b.id);
  });

  return results;
}

/**
 * Discover sessions across configured coding agents.
 *
 * @param {{
 *   agent?: string,
 *   dir?: string|null,
 *   limit?: number,
 *   includeSubagents?: boolean
 * }} [options={}]
 */
export function discoverSessions(options = {}) {
  const agentFilter = normalizeAgentFilter(options.agent || 'all');
  const limit = Number(options.limit) > 0 ? Math.floor(Number(options.limit)) : 15;
  const includeSubagents = Boolean(options.includeSubagents);
  const windowBudgetTokens = options.windowBudgetTokens || null;
  const perAdapterLimit = Math.max(limit * 2, 40);

  if (options.dir) {
    return discoverFromCustomDir(options.dir, agentFilter, includeSubagents, windowBudgetTokens).slice(0, limit);
  }

  const combined = [];
  if (agentFilter === 'all' || agentFilter === AGENTS.CLAUDE_CODE) {
    combined.push(...discoverClaudeSessions({ includeSubagents, windowBudgetTokens }));
  }
  if (agentFilter === 'all' || agentFilter === AGENTS.CODEX) {
    combined.push(...discoverCodexSessions({ limit: perAdapterLimit, includeSubagents, windowBudgetTokens }));
  }
  if (agentFilter === 'all' || agentFilter === AGENTS.GEMINI_CLI) {
    combined.push(...discoverGeminiCliSessions({ limit: perAdapterLimit, includeSubagents, windowBudgetTokens }));
  }
  if (agentFilter === 'all' || agentFilter === AGENTS.ANTIGRAVITY) {
    combined.push(...discoverAntigravitySessions({ limit: perAdapterLimit, includeSubagents, windowBudgetTokens }));
  }

  combined.sort((a, b) => {
    const ta = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
    const tb = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
    return tb - ta || a.id.localeCompare(b.id);
  });

  return combined.slice(0, limit);
}

/**
 * Find a single session by ID or ID prefix across adapters (including subagents if directly queried).
 *
 * @param {string} idPrefix
 * @param {{ agent?: string, dir?: string|null }} [options={}]
 */
export function findSessionByPrefix(idPrefix, options = {}) {
  const needle = String(idPrefix || '').trim().toLowerCase();
  if (!needle) {
    throw new Error('Missing session ID prefix. Usage: rotscope session <id-prefix>');
  }

  const agentFilter = normalizeAgentFilter(options.agent || 'all');
  const windowBudgetTokens = options.windowBudgetTokens || null;

  if (options.dir) {
    const allCustom = discoverFromCustomDir(options.dir, agentFilter, true, windowBudgetTokens);
    return (
      allCustom.find((s) => s.id.toLowerCase() === needle) ||
      allCustom.find((s) => s.id.toLowerCase().startsWith(needle)) ||
      null
    );
  }

  // Fast direct lookup in Antigravity brain directory if prefix matches a folder
  if (agentFilter === 'all' || agentFilter === AGENTS.ANTIGRAVITY) {
    const brainDir = getDefaultAntigravityBrainDir();
    if (fs.existsSync(brainDir)) {
      try {
        const entries = fs.readdirSync(brainDir, { withFileTypes: true });
        const matched = entries.find((e) => e.isDirectory() && e.name.toLowerCase().startsWith(needle));
        if (matched) {
          const tp = path.join(brainDir, matched.name, '.system_generated', 'logs', 'transcript.jsonl');
          if (fs.existsSync(tp)) {
            return parseAntigravitySession(tp, {
              id: matched.name,
              brainDir,
              resolveSubagents: true,
              windowBudgetTokens,
            });
          }
        }
      } catch {
        // Fall through to full scan
      }
    }
  }

  const candidates = discoverSessions({
    agent: agentFilter,
    limit: 500,
    includeSubagents: true,
    windowBudgetTokens,
  });

  return (
    candidates.find((s) => s.id.toLowerCase() === needle) ||
    candidates.find((s) => s.id.toLowerCase().startsWith(needle)) ||
    null
  );
}

export {
  getDefaultClaudeProjectsDir,
  getDefaultCodexSessionsDir,
  getDefaultGeminiCliTmpDir,
  getDefaultAntigravityBrainDir,
  parseClaudeSession,
  parseClaudeSessionRaw,
  parseCodexSession,
  parseCodexSessionRaw,
  parseGeminiCliSession,
  parseGeminiCliSessionRaw,
  parseAntigravitySession,
};
