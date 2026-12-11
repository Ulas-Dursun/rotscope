import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { AGENTS, unquoteString } from '../core/model.mjs';
import { extractBasename, normalizeFilePath } from '../core/duplicates.mjs';
import { computeSessionMetrics } from '../core/metrics.mjs';

const FILE_READ_TOOLS = new Set(['Read', 'View', 'NotebookRead']);
const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const COMMAND_TOOLS = new Set(['Bash', 'Grep', 'Glob', 'LS', 'WebFetch', 'WebSearch']);
const SUBAGENT_TOOLS = new Set(['Task', 'Agent', 'dispatch_agent']);

export function getDefaultClaudeProjectsDir() {
  const base = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(base, 'projects');
}

function walkJsonlFiles(rootDir, maxFiles = 2000) {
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

    for (const ent of entries) {
      const fullPath = path.join(current, ent.name);
      if (ent.isDirectory()) {
        stack.push(fullPath);
      } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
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

function stripClaudeXmlBoilerplate(raw) {
  if (!raw || typeof raw !== 'string') return '';
  return raw
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/<command-message>[\s\S]*?<\/command-message>/gi, '')
    .replace(/<command-name>[\s\S]*?<\/command-name>/gi, '')
    .replace(/<command-args>[\s\S]*?<\/command-args>/gi, '')
    .replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/gi, '')
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi, '')
    .replace(/<ide_opened_file>[\s\S]*?<\/ide_opened_file>/gi, '')
    .replace(/<ide_selection>[\s\S]*?<\/ide_selection>/gi, '')
    .trim();
}

function cleanPromptTitle(text) {
  const stripped = stripClaudeXmlBoilerplate(text);
  if (!stripped) return '';
  const firstLine = stripped
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith('[Request interrupted'));
  if (!firstLine) return '';
  return firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine;
}

function measureContentChars(content) {
  if (!content) return 0;
  if (typeof content === 'string') return content.length;
  if (Array.isArray(content)) {
    let sum = 0;
    for (const item of content) {
      if (typeof item === 'string') sum += item.length;
      else if (item && typeof item.text === 'string') sum += item.text.length;
      else if (item && item.content) sum += measureContentChars(item.content);
    }
    return sum;
  }
  if (typeof content === 'object') {
    try {
      return JSON.stringify(content).length;
    } catch {
      return 0;
    }
  }
  return String(content).length;
}

function categorizeClaudeTool(name = '') {
  if (FILE_READ_TOOLS.has(name)) return 'file_read';
  if (EDIT_TOOLS.has(name)) return 'edit';
  if (SUBAGENT_TOOLS.has(name)) return 'subagent';
  if (COMMAND_TOOLS.has(name)) return 'command_output';
  if (name.startsWith('mcp__')) {
    return name.toLowerCase().includes('read') ? 'file_read' : 'command_output';
  }
  return 'other';
}

function extractToolTarget(name, input = {}) {
  if (!input || typeof input !== 'object') return '';
  if (FILE_READ_TOOLS.has(name) || EDIT_TOOLS.has(name)) {
    return unquoteString(input.file_path || input.path || input.notebook_path || '');
  }
  if (name === 'Bash') {
    return unquoteString(input.description || input.command || '');
  }
  if (name === 'Grep' || name === 'Glob') {
    return unquoteString(input.pattern || input.path || '');
  }
  if (SUBAGENT_TOOLS.has(name)) {
    return unquoteString(input.description || input.subagent_type || input.prompt || '');
  }
  for (const val of Object.values(input)) {
    const s = unquoteString(val);
    if (s) return s;
  }
  return '';
}

function formatClaudeToolLabel(name, input = {}) {
  const rawTarget = extractToolTarget(name, input);
  if (!rawTarget) return name;

  if (FILE_READ_TOOLS.has(name) || EDIT_TOOLS.has(name)) {
    const base = extractBasename(rawTarget) || rawTarget;
    return `${name}: ${base}`;
  }

  const compact = rawTarget.replace(/\s+/g, ' ').trim();
  const short = compact.length > 48 ? `${compact.slice(0, 45)}...` : compact;
  return `${name}: ${short}`;
}

/**
 * Parse a single Claude Code JSONL session file into raw normalized metrics.
 *
 * @param {string} filePath
 * @param {{ childSubagents?: Array<Record<string, any>> }} [options={}]
 */
export function parseClaudeSessionRaw(filePath, options = {}) {
  const stat = fs.statSync(filePath);
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split('\n');

  const fileStem = path.basename(filePath, '.jsonl');
  const normalizedFullPath = filePath.replace(/\\/g, '/');
  const inSubagentsFolder = normalizedFullPath.includes('/subagents/');

  let detectedSessionId = '';
  let agentId = '';
  let title = '';
  let explicitWindowBudget = 0;
  let userTurns = 0;
  let sawMainThreadEvent = false;
  let sawSidechainEvent = false;
  let lastTimestamp = null;

  /** @type {Map<string, number>} */
  const toolResultTokensById = new Map();

  /** @type {Array<Record<string, any>>} */
  const stream = [];
  /** @type {Map<string, Record<string, any>>} */
  const mainAssistantByMsgId = new Map();
  /** @type {Map<string, Record<string, any>>} */
  const sidechainAssistantByMsgId = new Map();

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;

    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    if (!detectedSessionId && typeof obj.sessionId === 'string' && obj.sessionId.trim()) {
      detectedSessionId = obj.sessionId.trim();
    }
    if (!agentId && typeof obj.agentId === 'string' && obj.agentId.trim()) {
      agentId = obj.agentId.trim();
    }
    if (typeof obj.timestamp === 'string') {
      lastTimestamp = obj.timestamp;
    }
    const candidateBudget = Number(
      obj.contextWindow ??
      obj.context_window ??
      obj.context_window_size ??
      obj.model_context_window ??
      obj.message?.context_window ??
      obj.compactMetadata?.contextWindow ??
      0,
    );
    if (Number.isFinite(candidateBudget) && candidateBudget >= 1_000) {
      explicitWindowBudget = Math.round(candidateBudget);
    }

    const isSidechain = Boolean(obj.isSidechain) || inSubagentsFolder;

    if (
      obj.type === 'summary' ||
      (obj.type === 'system' && (obj.subtype === 'compact_boundary' || obj.compactMetadata))
    ) {
      if (!isSidechain) {
        stream.push({ kind: 'compaction', timestamp: obj.timestamp || null });
      }
      continue;
    }

    if (obj.type === 'user' && obj.message) {
      if (isSidechain) sawSidechainEvent = true;
      else sawMainThreadEvent = true;

      const msgContent = obj.message.content;
      let humanText = '';

      if (typeof msgContent === 'string') {
        humanText = stripClaudeXmlBoilerplate(msgContent);
      } else if (Array.isArray(msgContent)) {
        const textParts = [];
        for (const block of msgContent) {
          if (!block || typeof block !== 'object') continue;
          if (block.type === 'tool_result' && block.tool_use_id) {
            const chars = measureContentChars(block.content);
            const estTokens = Math.max(1, Math.ceil(chars / 4));
            toolResultTokensById.set(block.tool_use_id, estTokens);
          } else if (block.type === 'text' && typeof block.text === 'string') {
            const cleaned = stripClaudeXmlBoilerplate(block.text);
            if (cleaned) textParts.push(cleaned);
          }
        }
        humanText = textParts.join('\n').trim();
      }

      if (humanText && !obj.isMeta) {
        if (!isSidechain || !sawMainThreadEvent) {
          userTurns += 1;
          if (!title) {
            title = cleanPromptTitle(humanText);
          }
        }
        if (!isSidechain) {
          stream.push({ kind: 'user_prompt', timestamp: obj.timestamp || null });
        }
      }
      continue;
    }

    if (obj.type === 'assistant' && obj.message) {
      if (isSidechain) sawSidechainEvent = true;
      else sawMainThreadEvent = true;

      const msg = obj.message;
      const msgId = String(msg.id || obj.uuid || `turn-${i}`);
      const usage = msg.usage || {};
      const targetMap = isSidechain ? sidechainAssistantByMsgId : mainAssistantByMsgId;

      let entry = targetMap.get(msgId);
      if (!entry) {
        entry = {
          kind: 'assistant',
          msgId,
          isSidechain,
          timestamp: obj.timestamp || null,
          model: msg.model || '',
          isSyntheticError: Boolean(obj.isApiErrorMessage) || msg.model === '<synthetic>',
          inputTokens: 0,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          toolUses: [],
          seenToolIds: new Set(),
        };
        targetMap.set(msgId, entry);
        if (!isSidechain) {
          stream.push(entry);
        }
      }

      if (obj.timestamp) entry.timestamp = obj.timestamp;
      if (msg.model && msg.model !== '<synthetic>') {
        entry.model = msg.model;
        entry.isSyntheticError = false;
      }

      entry.inputTokens = Math.max(entry.inputTokens, Number(usage.input_tokens) || 0);
      entry.cacheCreationTokens = Math.max(
        entry.cacheCreationTokens,
        Number(usage.cache_creation_input_tokens) || 0,
      );
      entry.cacheReadTokens = Math.max(
        entry.cacheReadTokens,
        Number(usage.cache_read_input_tokens) || 0,
      );
      entry.outputTokens = Math.max(entry.outputTokens, Number(usage.output_tokens) || 0);

      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block && block.type === 'tool_use' && block.name) {
            const tid = block.id || `${msgId}-${entry.toolUses.length}`;
            if (!entry.seenToolIds.has(tid)) {
              entry.seenToolIds.add(tid);
              entry.toolUses.push({
                id: tid,
                name: block.name,
                input: block.input || {},
              });
            }
          }
        }
      }
    }
  }

  const isSidechainOnly = inSubagentsFolder || (sawSidechainEvent && !sawMainThreadEvent);

  // If this file is a pure sidechain subagent file, compute its standalone rollup stats
  if (isSidechainOnly) {
    let peakContextTokens = 0;
    let currentContextTokens = 0;
    let totalOutputTokens = 0;
    let totalInputTokens = 0;
    let totalCacheCreationTokens = 0;
    let totalCacheReadTokens = 0;
    let model = 'claude-code';
    let steps = 0;
    let toolCalls = 0;

    for (const turn of sidechainAssistantByMsgId.values()) {
      if (turn.isSyntheticError && turn.inputTokens === 0 && turn.cacheReadTokens === 0) continue;
      steps += 1;
      if (turn.model && turn.model !== '<synthetic>') model = turn.model;
      const ctx = turn.inputTokens + turn.cacheCreationTokens + turn.cacheReadTokens;
      if (ctx > 0) {
        currentContextTokens = ctx;
        if (ctx > peakContextTokens) peakContextTokens = ctx;
      }
      totalInputTokens += turn.inputTokens;
      totalCacheCreationTokens += turn.cacheCreationTokens;
      totalCacheReadTokens += turn.cacheReadTokens;
      totalOutputTokens += turn.outputTokens;
      toolCalls += turn.toolUses.length;
    }

    const id = agentId || fileStem;
    return {
      id,
      parentSessionId: detectedSessionId || null,
      agent: AGENTS.CLAUDE_CODE,
      title: title || `Subagent ${id.slice(0, 8)}`,
      model,
      sourcePath: filePath,
      updatedAt: lastTimestamp || stat.mtime.toISOString(),
      mtimeMs: stat.mtimeMs,
      isSubagent: true,
      currentContextTokens,
      peakContextTokens,
      basePrefixTokens: currentContextTokens,
      lastInputTokens: 0,
      lastCacheCreationTokens: 0,
      lastCacheReadTokens: 0,
      totalInputTokens,
      totalCacheCreationTokens,
      totalCacheReadTokens,
      totalOutputTokens,
      userTurns: Math.max(1, userTurns),
      assistantSteps: steps,
      toolCalls,
      compactions: 0,
      stepsSinceCompaction: steps,
      categoryRaw: { fileRead: 0, commandOutput: 0, subagent: 0, dialogue: 0 },
      readRecords: [],
      stepDeltas: [],
      touchedFiles: [],
      subagents: [],
    };
  }

  // Main session timeline walk
  let model = '';
  let currentContextTokens = 0;
  let peakContextTokens = 0;
  let lastInputTokens = 0;
  let lastCacheCreationTokens = 0;
  let lastCacheReadTokens = 0;

  let totalInputTokens = 0;
  let totalCacheCreationTokens = 0;
  let totalCacheReadTokens = 0;
  let totalOutputTokens = 0;

  let assistantSteps = 0;
  let toolCalls = 0;
  let compactions = 0;
  let stepsSinceCompaction = 0;

  let segmentHasBase = false;
  let basePrefixTokens = 0;
  let prevTurnContext = null;
  let prevToolUses = [];
  let hadUserPromptSincePrev = false;

  let categoryRaw = { fileRead: 0, commandOutput: 0, subagent: 0, dialogue: 0 };
  /** @type {Array<Record<string, any>>} */
  let readRecords = [];
  /** @type {Array<Record<string, any>>} */
  let stepDeltas = [];
  let seenReadRangesInSegment = [];
  const touchedFilesSet = new Set();
  const inlineTaskSpecs = [];

  for (const item of stream) {
    if (item.kind === 'compaction') {
      compactions += 1;
      stepsSinceCompaction = 0;
      segmentHasBase = false;
      basePrefixTokens = 0;
      prevTurnContext = null;
      prevToolUses = [];
      hadUserPromptSincePrev = false;
      categoryRaw = { fileRead: 0, commandOutput: 0, subagent: 0, dialogue: 0 };
      readRecords = [];
      stepDeltas = [];
      seenReadRangesInSegment = [];
      continue;
    }

    if (item.kind === 'user_prompt') {
      hadUserPromptSincePrev = true;
      continue;
    }

    if (item.kind === 'assistant') {
      const turnTotal = item.inputTokens + item.cacheCreationTokens + item.cacheReadTokens;
      if (item.isSyntheticError && turnTotal === 0) {
        continue;
      }

      assistantSteps += 1;
      stepsSinceCompaction += 1;
      if (item.model && item.model !== '<synthetic>') {
        model = item.model;
      }

      totalInputTokens += item.inputTokens;
      totalCacheCreationTokens += item.cacheCreationTokens;
      totalCacheReadTokens += item.cacheReadTokens;
      totalOutputTokens += item.outputTokens;

      if (turnTotal > 0) {
        currentContextTokens = turnTotal;
        if (turnTotal > peakContextTokens) peakContextTokens = turnTotal;
        lastInputTokens = item.inputTokens;
        lastCacheCreationTokens = item.cacheCreationTokens;
        lastCacheReadTokens = item.cacheReadTokens;

        if (!segmentHasBase) {
          segmentHasBase = true;
          basePrefixTokens = turnTotal;
        } else if (prevTurnContext !== null) {
          const delta = Math.max(0, turnTotal - prevTurnContext);
          if (prevToolUses.length === 0) {
            categoryRaw.dialogue += delta;
            if (delta >= 500) {
              stepDeltas.push({
                step: assistantSteps,
                toolName: hadUserPromptSincePrev ? 'user_turn' : 'assistant_turn',
                category: 'dialogue',
                label: hadUserPromptSincePrev ? 'user_turn' : 'assistant_turn',
                deltaTokens: delta,
                isDuplicateRead: false,
              });
            }
          } else {
            // Weight delta across previous tool_use calls using measured tool_result sizes
            const weights = prevToolUses.map((tu) => toolResultTokensById.get(tu.id) || 250);
            const userShareWeight = hadUserPromptSincePrev ? 200 : 0;
            const totalWeight = weights.reduce((a, b) => a + b, 0) + userShareWeight;

            if (userShareWeight > 0 && totalWeight > 0) {
              categoryRaw.dialogue += (userShareWeight / totalWeight) * delta;
            }

            for (let idx = 0; idx < prevToolUses.length; idx += 1) {
              const tu = prevToolUses[idx];
              const share = totalWeight > 0 ? (weights[idx] / totalWeight) * delta : 0;
              const estTokens = Math.round(share > 0 ? share : (toolResultTokensById.get(tu.id) || 0));
              const cat = categorizeClaudeTool(tu.name);

              if (cat === 'file_read') categoryRaw.fileRead += share;
              else if (cat === 'command_output' || cat === 'other') categoryRaw.commandOutput += share;
              else if (cat === 'subagent') categoryRaw.subagent += share;
              else categoryRaw.dialogue += share;

              let isDupRead = false;
              if (cat === 'file_read') {
                const rawPath = extractToolTarget(tu.name, tu.input);
                const normPath = normalizeFilePath(rawPath);
                if (normPath) {
                  const startLine = Number(tu.input?.offset) > 0 ? Number(tu.input.offset) : 1;
                  const endLine = Number(tu.input?.limit) > 0
                    ? startLine + Number(tu.input.limit) - 1
                    : Number.POSITIVE_INFINITY;
                  isDupRead = seenReadRangesInSegment.some(
                    (r) => r.path === normPath && r.start <= endLine && startLine <= r.end,
                  );
                  seenReadRangesInSegment.push({ path: normPath, start: startLine, end: endLine });
                  readRecords.push({
                    path: normPath,
                    startLine,
                    endLine: Number.isFinite(endLine) ? endLine : null,
                    estimatedTokens: estTokens,
                    step: assistantSteps - 1,
                  });
                }
              }

              stepDeltas.push({
                step: assistantSteps - 1,
                toolName: tu.name,
                category: cat,
                label: formatClaudeToolLabel(tu.name, tu.input),
                deltaTokens: Math.round(share),
                isDuplicateRead: isDupRead,
              });
            }
          }
        }

        prevTurnContext = turnTotal;
      }

      // Record current turn's tool calls (also catch trailing reads if session ends right after tool_result)
      toolCalls += item.toolUses.length;
      for (const tu of item.toolUses) {
        const cat = categorizeClaudeTool(tu.name);
        if (cat === 'edit') {
          const p = normalizeFilePath(extractToolTarget(tu.name, tu.input));
          if (p) {
            touchedFilesSet.delete(p);
            touchedFilesSet.add(p);
          }
        } else if (cat === 'subagent') {
          inlineTaskSpecs.push({
            role: extractToolTarget(tu.name, tu.input) || 'Task Subagent',
          });
        }
      }

      prevToolUses = item.toolUses;
      hadUserPromptSincePrev = false;
    }
  }

  // Handle trailing tool_use calls on the final assistant turn if tool_result already landed
  if (prevToolUses.length > 0) {
    for (const tu of prevToolUses) {
      const resultTokens = toolResultTokensById.get(tu.id) || 0;
      const cat = categorizeClaudeTool(tu.name);
      if (cat === 'file_read') {
        const rawPath = extractToolTarget(tu.name, tu.input);
        const normPath = normalizeFilePath(rawPath);
        if (normPath) {
          const startLine = Number(tu.input?.offset) > 0 ? Number(tu.input.offset) : 1;
          const endLine = Number(tu.input?.limit) > 0
            ? startLine + Number(tu.input.limit) - 1
            : Number.POSITIVE_INFINITY;
          readRecords.push({
            path: normPath,
            startLine,
            endLine: Number.isFinite(endLine) ? endLine : null,
            estimatedTokens: resultTokens,
            step: assistantSteps,
          });
        }
      } else if (resultTokens >= 500 && (cat === 'command_output' || cat === 'other')) {
        stepDeltas.push({
          step: assistantSteps,
          toolName: tu.name,
          category: cat,
          label: formatClaudeToolLabel(tu.name, tu.input),
          deltaTokens: resultTokens,
          isDuplicateRead: false,
        });
      }
    }
  }

  // Roll up inline sidechains + external child sidechain files
  const subagents = [...(Array.isArray(options.childSubagents) ? options.childSubagents : [])];
  if (sidechainAssistantByMsgId.size > 0) {
    let inlinePeak = 0;
    let inlineOut = 0;
    let inlineSteps = 0;
    let inlineModel = model || 'claude-code';
    for (const st of sidechainAssistantByMsgId.values()) {
      const ctx = st.inputTokens + st.cacheCreationTokens + st.cacheReadTokens;
      if (ctx > inlinePeak) inlinePeak = ctx;
      inlineOut += st.outputTokens;
      inlineSteps += 1;
      if (st.model && st.model !== '<synthetic>') inlineModel = st.model;
    }
    if (inlineSteps > 0) {
      subagents.unshift({
        id: `${(detectedSessionId || fileStem).slice(0, 8)}-sidechain`,
        role: inlineTaskSpecs[0]?.role || 'Task Subagent',
        model: inlineModel,
        steps: inlineSteps,
        peakContextTokens: inlinePeak,
        totalOutputTokens: inlineOut,
      });
    }
  }

  const resolvedId = detectedSessionId || fileStem;
  return {
    id: resolvedId,
    parentSessionId: null,
    agent: AGENTS.CLAUDE_CODE,
    title: title || resolvedId.slice(0, 8),
    model: model || 'claude-code',
    windowBudgetTokens: explicitWindowBudget > 0 ? explicitWindowBudget : undefined,
    sourcePath: filePath,
    updatedAt: lastTimestamp || stat.mtime.toISOString(),
    mtimeMs: stat.mtimeMs,
    isSubagent: false,
    currentContextTokens,
    peakContextTokens,
    basePrefixTokens,
    lastInputTokens,
    lastCacheCreationTokens,
    lastCacheReadTokens,
    totalInputTokens,
    totalCacheCreationTokens,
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
 * Parse a single Claude Code JSONL file and return a full computed SessionSummary.
 *
 * @param {string} filePath
 * @param {{ childSubagents?: Array<Record<string, any>> }} [options={}]
 */
export function parseClaudeSession(filePath, options = {}) {
  const raw = parseClaudeSessionRaw(filePath, options);
  if (options.windowBudgetTokens) {
    raw.budgetOverrideTokens = options.windowBudgetTokens;
  }
  return computeSessionMetrics(raw);
}

/**
 * Discover Claude Code sessions under a projects root (default ~/.claude/projects),
 * automatically rolling sidechain subagent files into their parent session.
 *
 * @param {{ rootDir?: string, includeSubagents?: boolean }} [options={}]
 */
export function discoverClaudeSessions(options = {}) {
  const rootDir = options.rootDir || getDefaultClaudeProjectsDir();
  const files = walkJsonlFiles(rootDir);
  if (files.length === 0) return [];

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const mainRawById = new Map();
  const sidechainsByParent = new Map();
  const standaloneSubagents = [];

  for (const item of files) {
    try {
      const raw = parseClaudeSessionRaw(item.filePath);
      if (raw.isSubagent) {
        if (raw.parentSessionId) {
          const list = sidechainsByParent.get(raw.parentSessionId) || [];
          list.push({
            id: raw.id,
            role: raw.title || 'Subagent',
            model: raw.model,
            steps: raw.assistantSteps,
            peakContextTokens: raw.peakContextTokens,
            totalOutputTokens: raw.totalOutputTokens,
          });
          sidechainsByParent.set(raw.parentSessionId, list);
        }
        standaloneSubagents.push(raw);
        continue;
      }

      if (raw.userTurns === 0 && raw.assistantSteps === 0) {
        continue;
      }

      const prev = mainRawById.get(raw.id);
      if (!prev || raw.mtimeMs > prev.mtimeMs) {
        mainRawById.set(raw.id, raw);
      }
    } catch {
      // Skip malformed JSONL files
    }
  }

  const summaries = [];
  for (const raw of mainRawById.values()) {
    const childSubs = sidechainsByParent.get(raw.id) || [];
    if (childSubs.length > 0) {
      raw.subagents = [...raw.subagents, ...childSubs];
    }
    if (options.windowBudgetTokens) {
      raw.budgetOverrideTokens = options.windowBudgetTokens;
    }
    summaries.push(computeSessionMetrics(raw));
  }

  if (options.includeSubagents) {
    for (const subRaw of standaloneSubagents) {
      if (options.windowBudgetTokens) {
        subRaw.budgetOverrideTokens = options.windowBudgetTokens;
      }
      summaries.push(computeSessionMetrics(subRaw));
    }
  }

  summaries.sort((a, b) => {
    const ta = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
    const tb = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
    return tb - ta || a.id.localeCompare(b.id);
  });

  return summaries;
}
