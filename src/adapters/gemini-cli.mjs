import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { AGENTS, unquoteString } from '../core/model.mjs';
import { extractBasename, normalizeFilePath } from '../core/duplicates.mjs';
import { computeSessionMetrics } from '../core/metrics.mjs';

const FILE_READ_TOOLS = new Set([
  'read_file',
  'read_many_files',
  'view_file',
]);

const EDIT_TOOLS = new Set([
  'replace',
  'edit',
  'edit_file',
  'write_file',
  'patch',
]);

const COMMAND_TOOLS = new Set([
  'run_shell_command',
  'shell',
  'grep_search',
  'search_file_content',
  'glob',
  'find_by_name',
  'list_directory',
  'web_fetch',
  'google_web_search',
]);

const SUBAGENT_TOOLS = new Set([
  'delegate_to_agent',
  'invoke_agent',
  'subagent',
  'task',
]);

export function getDefaultGeminiCliTmpDir() {
  if (process.env.GEMINI_TMP_DIR) return process.env.GEMINI_TMP_DIR;
  const home = process.env.GEMINI_CLI_HOME || os.homedir();
  return path.join(home, '.gemini', 'tmp');
}

function walkGeminiSessionFiles(rootDir, maxFiles = 2000) {
  const results = [];
  if (!rootDir || !fs.existsSync(rootDir)) return results;

  const stack = [rootDir];
  while (stack.length > 0 && results.length < maxFiles) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }

    const baseName = path.basename(current);
    for (const ent of entries) {
      const fullPath = path.join(current, ent.name);
      if (ent.isDirectory()) {
        stack.push(fullPath);
      } else if (
        ent.isFile() &&
        ent.name.endsWith('.json') &&
        (ent.name.startsWith('session-') || baseName === 'chats')
      ) {
        try {
          const stat = fs.statSync(fullPath);
          results.push({ filePath: fullPath, mtimeMs: stat.mtimeMs, size: stat.size });
        } catch {
          // Skip unreadable files
        }
      }
    }
  }
  return results;
}

function extractTextContent(content) {
  if (!content) return '';
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    const parts = [];
    for (const item of content) {
      if (typeof item === 'string') parts.push(item);
      else if (item && typeof item.text === 'string') parts.push(item.text);
    }
    return parts.join('\n').trim();
  }
  if (typeof content === 'object' && typeof content.text === 'string') {
    return content.text.trim();
  }
  return '';
}

function cleanPromptTitle(raw) {
  const text = extractTextContent(raw);
  if (!text) return '';
  const firstLine = text
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return '';
  return firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine;
}

function measureToolResultChars(tc = {}) {
  const payload = tc.result ?? tc.resultDisplay ?? tc.output ?? tc.response ?? null;
  if (!payload) return 0;
  if (typeof payload === 'string') return payload.length;
  try {
    return JSON.stringify(payload).length;
  } catch {
    return 0;
  }
}

function categorizeGeminiTool(name = '') {
  const lower = String(name || '').toLowerCase();
  if (FILE_READ_TOOLS.has(lower)) return 'file_read';
  if (EDIT_TOOLS.has(lower)) return 'edit';
  if (SUBAGENT_TOOLS.has(lower)) return 'subagent';
  if (COMMAND_TOOLS.has(lower)) return 'command_output';
  if (lower.includes('read')) return 'file_read';
  return 'command_output';
}

function extractGeminiToolPaths(name = '', args = {}) {
  if (!args || typeof args !== 'object') return [];
  const lower = String(name || '').toLowerCase();
  if (lower === 'read_many_files' && Array.isArray(args.paths)) {
    return args.paths.map((p) => unquoteString(p)).filter(Boolean);
  }
  const single = unquoteString(
    args.absolute_path || args.file_path || args.path || args.target_file || args.filepath || '',
  );
  return single ? [single] : [];
}

function formatGeminiToolLabel(name = '', args = {}) {
  const paths = extractGeminiToolPaths(name, args);
  if (paths.length > 0) {
    const firstBase = extractBasename(paths[0]) || paths[0];
    return paths.length > 1 ? `${name}: ${firstBase} (+${paths.length - 1})` : `${name}: ${firstBase}`;
  }

  const target = unquoteString(
    args.description || args.command || args.pattern || args.query || args.dir_path || '',
  );
  const compact = String(target || '').replace(/\s+/g, ' ').trim();
  if (!compact) return name || 'tool_call';
  const short = compact.length > 48 ? `${compact.slice(0, 45)}...` : compact;
  return `${name}: ${short}`;
}

function normalizeGeminiTokens(tokens = {}) {
  const rawInput = Math.max(0, Number(tokens.input ?? tokens.promptTokenCount) || 0);
  const cached = Math.max(0, Number(tokens.cached ?? tokens.cachedContentTokenCount) || 0);
  const thoughts = Math.max(0, Number(tokens.thoughts ?? tokens.thoughtsTokenCount) || 0);
  const rawOutput = Math.max(0, Number(tokens.output ?? tokens.candidatesTokenCount) || 0);
  const output = rawOutput + thoughts;
  const total = Math.max(0, Number(tokens.total ?? tokens.totalTokenCount) || 0);

  // In Gemini API / Gemini CLI, tokens.input (promptTokenCount) includes tokens.cached.
  const inputLooksExclusive =
    cached > 0 &&
    (rawInput < cached || (total > 0 && Math.abs(rawInput + cached + output - total) < Math.abs(rawInput + output - total)));

  if (inputLooksExclusive) {
    return {
      contextTokens: rawInput + cached,
      uncachedInputTokens: rawInput,
      cacheReadTokens: cached,
      outputTokens: output,
    };
  }

  return {
    contextTokens: rawInput,
    uncachedInputTokens: Math.max(0, rawInput - cached),
    cacheReadTokens: Math.min(rawInput, cached),
    outputTokens: output,
  };
}

/**
 * Parse a Gemini CLI chat session JSON file into raw normalized metrics.
 *
 * @param {string} filePath
 */
export function parseGeminiCliSessionRaw(filePath) {
  const stat = fs.statSync(filePath);
  const rawJson = fs.readFileSync(filePath, 'utf8');
  const doc = JSON.parse(rawJson);

  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.messages)) {
    throw new Error(`Invalid Gemini CLI session JSON: ${filePath}`);
  }

  const fileStem = path.basename(filePath, '.json');
  const sessionId = typeof doc.sessionId === 'string' && doc.sessionId.trim()
    ? doc.sessionId.trim()
    : fileStem;

  let title = '';
  let model = typeof doc.model === 'string' && doc.model.trim() ? doc.model.trim() : '';
  const explicitWindowBudget = Number(
    doc.contextWindow ??
    doc.modelContextWindow ??
    doc.context_window ??
    doc.maxInputTokens ??
    0,
  );
  let lastTimestamp = typeof doc.lastUpdated === 'string' ? doc.lastUpdated : (doc.startTime || null);

  let currentContextTokens = 0;
  let peakContextTokens = 0;
  let basePrefixTokens = 0;
  let lastInputTokens = 0;
  let lastCacheReadTokens = 0;

  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalOutputTokens = 0;

  let userTurns = 0;
  let assistantSteps = 0;
  let toolCalls = 0;
  let compactions = 0;
  let stepsSinceCompaction = 0;

  let segmentHasBase = false;
  let prevTurnContext = null;
  let prevToolCalls = [];
  let hadUserPromptSincePrev = false;

  let categoryRaw = { fileRead: 0, commandOutput: 0, subagent: 0, dialogue: 0 };
  /** @type {Array<Record<string, any>>} */
  let readRecords = [];
  /** @type {Array<Record<string, any>>} */
  let stepDeltas = [];
  let seenReadRangesInSegment = [];
  const touchedFilesSet = new Set();
  const subagents = [];

  const resetSegment = () => {
    stepsSinceCompaction = 0;
    segmentHasBase = false;
    basePrefixTokens = 0;
    prevTurnContext = null;
    prevToolCalls = [];
    hadUserPromptSincePrev = false;
    categoryRaw = { fileRead: 0, commandOutput: 0, subagent: 0, dialogue: 0 };
    readRecords = [];
    stepDeltas = [];
    seenReadRangesInSegment = [];
  };

  for (const msg of doc.messages) {
    if (!msg || typeof msg !== 'object') continue;
    if (typeof msg.timestamp === 'string') {
      lastTimestamp = msg.timestamp;
    }

    const msgType = String(msg.type || msg.role || '').toLowerCase();

    if (msgType === 'compression' || msgType === 'compaction' || msg.subtype === 'compact') {
      compactions += 1;
      resetSegment();
      continue;
    }

    if (msgType === 'user') {
      const cleanedTitle = cleanPromptTitle(msg.content);
      if (cleanedTitle) {
        userTurns += 1;
        hadUserPromptSincePrev = true;
        if (!title) title = cleanedTitle;
      }
      continue;
    }

    if (msgType === 'gemini' || msgType === 'model' || msgType === 'assistant') {
      if (typeof msg.model === 'string' && msg.model.trim()) {
        model = msg.model.trim();
      }

      const norm = normalizeGeminiTokens(msg.tokens || {});
      const turnTotal = norm.contextTokens;
      const msgTools = Array.isArray(msg.toolCalls) ? msg.toolCalls : [];

      if (turnTotal <= 0 && norm.outputTokens <= 0 && msgTools.length === 0 && !msg.content) {
        continue;
      }

      assistantSteps += 1;
      stepsSinceCompaction += 1;

      totalInputTokens += norm.uncachedInputTokens;
      totalCacheReadTokens += norm.cacheReadTokens;
      totalOutputTokens += norm.outputTokens;

      if (turnTotal > 0) {
        currentContextTokens = turnTotal;
        if (turnTotal > peakContextTokens) peakContextTokens = turnTotal;
        lastInputTokens = norm.uncachedInputTokens;
        lastCacheReadTokens = norm.cacheReadTokens;

        if (!segmentHasBase) {
          segmentHasBase = true;
          basePrefixTokens = turnTotal;
        } else if (prevTurnContext !== null) {
          const delta = Math.max(0, turnTotal - prevTurnContext);
          if (prevToolCalls.length === 0) {
            categoryRaw.dialogue += delta;
            if (delta >= 500) {
              stepDeltas.push({
                step: assistantSteps,
                toolName: hadUserPromptSincePrev ? 'user_turn' : 'gemini_turn',
                category: 'dialogue',
                label: hadUserPromptSincePrev ? 'user_turn' : 'gemini_turn',
                deltaTokens: delta,
                isDuplicateRead: false,
              });
            }
          } else {
            const weights = prevToolCalls.map((ptc) => Math.max(50, ptc.estResultTokens || 250));
            const userWeight = hadUserPromptSincePrev ? 200 : 0;
            const totalWeight = weights.reduce((a, b) => a + b, 0) + userWeight;

            if (userWeight > 0 && totalWeight > 0) {
              categoryRaw.dialogue += (userWeight / totalWeight) * delta;
            }

            for (let idx = 0; idx < prevToolCalls.length; idx += 1) {
              const ptc = prevToolCalls[idx];
              const share = totalWeight > 0 ? (weights[idx] / totalWeight) * delta : 0;
              const estTokens = Math.round(share > 0 ? share : (ptc.estResultTokens || 0));
              const cat = ptc.category;

              if (cat === 'file_read') categoryRaw.fileRead += share;
              else if (cat === 'command_output' || cat === 'other') categoryRaw.commandOutput += share;
              else if (cat === 'subagent') categoryRaw.subagent += share;
              else categoryRaw.dialogue += share;

              let anyDup = false;
              if (cat === 'file_read' && ptc.paths.length > 0) {
                const perFileShare = Math.round(estTokens / ptc.paths.length);
                for (const rawPath of ptc.paths) {
                  const normPath = normalizeFilePath(rawPath);
                  if (!normPath) continue;
                  const sLine = ptc.startLine;
                  const eLine = ptc.endLine;
                  const isDup = seenReadRangesInSegment.some(
                    (r) => r.path === normPath && r.start <= eLine && sLine <= r.end,
                  );
                  if (isDup) anyDup = true;
                  seenReadRangesInSegment.push({ path: normPath, start: sLine, end: eLine });
                  readRecords.push({
                    path: normPath,
                    startLine: sLine,
                    endLine: Number.isFinite(eLine) ? eLine : null,
                    estimatedTokens: perFileShare,
                    step: ptc.step,
                  });
                }
              }

              stepDeltas.push({
                step: ptc.step,
                toolName: ptc.name,
                category: cat,
                label: ptc.label,
                deltaTokens: Math.round(share),
                isDuplicateRead: anyDup,
              });
            }
          }
        }

        prevTurnContext = turnTotal;
      }

      // Prepare current message's toolCalls for next-turn attribution
      const preparedTools = [];
      toolCalls += msgTools.length;
      for (const tc of msgTools) {
        const name = tc?.name || 'tool_call';
        const args = tc?.args && typeof tc.args === 'object' ? tc.args : {};
        const category = categorizeGeminiTool(name);
        const paths = extractGeminiToolPaths(name, args);
        const startLine = Number(args.offset ?? args.start_line ?? args.startLine) > 0
          ? Number(args.offset ?? args.start_line ?? args.startLine)
          : 1;
        let endLine = Number.POSITIVE_INFINITY;
        if (Number(args.end_line ?? args.endLine) > 0) {
          endLine = Number(args.end_line ?? args.endLine);
        } else if (Number(args.limit) > 0) {
          endLine = startLine + Number(args.limit) - 1;
        }

        if (category === 'edit') {
          for (const p of paths) {
            const normPath = normalizeFilePath(p);
            if (normPath) {
              touchedFilesSet.delete(normPath);
              touchedFilesSet.add(normPath);
            }
          }
        } else if (category === 'subagent') {
          subagents.push({
            id: String(tc.id || `sub-${subagents.length + 1}`),
            role: unquoteString(args.agent_name || args.role || args.description || 'Gemini Subagent'),
            model: model || 'gemini-2.5-pro',
            steps: 1,
            peakContextTokens: 0,
            totalOutputTokens: 0,
          });
        }

        const chars = measureToolResultChars(tc);
        preparedTools.push({
          name,
          category,
          paths,
          startLine,
          endLine,
          label: formatGeminiToolLabel(name, args),
          estResultTokens: chars > 0 ? Math.max(1, Math.ceil(chars / 4)) : 0,
          step: assistantSteps,
        });
      }

      prevToolCalls = preparedTools;
      hadUserPromptSincePrev = false;
    }
  }

  // Handle trailing toolCalls on the final Gemini message
  if (prevToolCalls.length > 0) {
    for (const ptc of prevToolCalls) {
      if (ptc.category === 'file_read' && ptc.paths.length > 0) {
        const perFileEst = Math.round((ptc.estResultTokens || 0) / ptc.paths.length);
        for (const rawPath of ptc.paths) {
          const normPath = normalizeFilePath(rawPath);
          if (!normPath) continue;
          readRecords.push({
            path: normPath,
            startLine: ptc.startLine,
            endLine: Number.isFinite(ptc.endLine) ? ptc.endLine : null,
            estimatedTokens: perFileEst,
            step: ptc.step,
          });
        }
      } else if (ptc.estResultTokens >= 500 && (ptc.category === 'command_output' || ptc.category === 'other')) {
        stepDeltas.push({
          step: ptc.step,
          toolName: ptc.name,
          category: ptc.category,
          label: ptc.label,
          deltaTokens: ptc.estResultTokens,
          isDuplicateRead: false,
        });
      }
    }
  }

  return {
    id: sessionId,
    agent: AGENTS.GEMINI_CLI,
    title: title || sessionId.slice(0, 8),
    model: model || 'gemini-2.5-pro',
    windowBudgetTokens: Number.isFinite(explicitWindowBudget) && explicitWindowBudget >= 1_000
      ? Math.round(explicitWindowBudget)
      : undefined,
    sourcePath: filePath,
    updatedAt: lastTimestamp || stat.mtime.toISOString(),
    mtimeMs: stat.mtimeMs,
    isSubagent: Boolean(doc.isSubagent),
    currentContextTokens,
    peakContextTokens,
    basePrefixTokens,
    lastInputTokens,
    lastCacheCreationTokens: 0,
    lastCacheReadTokens,
    totalInputTokens,
    totalCacheCreationTokens: 0,
    totalCacheReadTokens,
    totalOutputTokens,
    userTurns,
    assistantSteps,
    toolCalls,
    compactions,
    stepsSinceCompaction,
    categoryRaw,
    readRecords,
    stepDeltas,
    touchedFiles: Array.from(touchedFilesSet).slice(-15),
    subagents,
  };
}

/**
 * Parse a Gemini CLI session-*.json file and return a full computed SessionSummary.
 *
 * @param {string} filePath
 */
export function parseGeminiCliSession(filePath, options = {}) {
  const raw = parseGeminiCliSessionRaw(filePath);
  if (options.windowBudgetTokens) {
    raw.budgetOverrideTokens = options.windowBudgetTokens;
  }
  return computeSessionMetrics(raw);
}

/**
 * Discover Gemini CLI sessions under ~/.gemini/tmp/<project>/chats/session-*.json.
 *
 * @param {{ rootDir?: string, limit?: number, includeSubagents?: boolean }} [options={}]
 */
export function discoverGeminiCliSessions(options = {}) {
  const rootDir = options.rootDir || getDefaultGeminiCliTmpDir();
  const files = walkGeminiSessionFiles(rootDir);
  if (files.length === 0) return [];

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const maxResults = Number(options.limit) > 0 ? Number(options.limit) : 100;
  const includeSubagents = Boolean(options.includeSubagents);

  const byId = new Map();
  for (const item of files) {
    if (byId.size >= maxResults * 2) break;
    try {
      const raw = parseGeminiCliSessionRaw(item.filePath);
      if (raw.userTurns === 0 && raw.assistantSteps === 0) continue;
      if (!includeSubagents && raw.isSubagent) continue;
      const prev = byId.get(raw.id);
      if (!prev || raw.mtimeMs > prev.mtimeMs) {
        byId.set(raw.id, raw);
      }
    } catch {
      // Skip malformed JSON files
    }
  }

  const summaries = Array.from(byId.values()).map((raw) => {
    if (options.windowBudgetTokens) {
      raw.budgetOverrideTokens = options.windowBudgetTokens;
    }
    return computeSessionMetrics(raw);
  });
  summaries.sort((a, b) => {
    const ta = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
    const tb = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
    return tb - ta || a.id.localeCompare(b.id);
  });

  return summaries.slice(0, maxResults);
}
