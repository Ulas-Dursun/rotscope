import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { AGENTS, unquoteString } from '../core/model.mjs';
import { extractBasename, normalizeFilePath } from '../core/duplicates.mjs';
import { computeSessionMetrics } from '../core/metrics.mjs';

const FILE_READ_TOOLS = new Set([
  'read_file',
  'open_file',
  'view_file',
  'cat_file',
  'view_image',
]);

const EDIT_TOOLS = new Set([
  'apply_patch',
  'write_file',
  'edit_file',
  'update_file',
  'create_file',
]);

const SHELL_TOOLS = new Set([
  'shell',
  'shell_command',
  'exec',
  'exec_command',
  'local_shell_call',
  'container.exec',
  'run_command',
  'bash',
]);

const SUBAGENT_TOOLS = new Set([
  'spawn_agent',
  'send_input',
  'wait',
  'delegate',
  'subagent',
  'task',
]);

export function getDefaultCodexSessionsDir() {
  const base = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  return path.join(base, 'sessions');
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

function stripCodexBoilerplate(raw) {
  if (!raw || typeof raw !== 'string') return '';
  return raw
    .replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, '')
    .replace(/<permissions[\s\S]*?<\/permissions[^>]*>/gi, '')
    .replace(/<collaboration_mode>[\s\S]*?<\/collaboration_mode>/gi, '')
    .replace(/<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gi, '')
    .replace(/<user_instructions>[\s\S]*?<\/user_instructions>/gi, '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .trim();
}

function isBoilerplateUserMessage(cleaned) {
  if (!cleaned) return true;
  if (/^#\s*AGENTS\.md instructions\b/i.test(cleaned)) return true;
  return false;
}

function cleanPromptTitle(raw) {
  const cleaned = stripCodexBoilerplate(raw);
  if (isBoilerplateUserMessage(cleaned)) return '';
  const firstLine = cleaned
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return '';
  return firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine;
}

function extractMessageText(content) {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const item of content) {
      if (typeof item === 'string') parts.push(item);
      else if (item && typeof item.text === 'string') parts.push(item.text);
    }
    return parts.join('\n');
  }
  return '';
}

function measureOutputChars(output) {
  if (!output) return 0;
  if (typeof output === 'string') return output.length;
  if (Array.isArray(output)) {
    let total = 0;
    for (const item of output) {
      total += measureOutputChars(item);
    }
    return total;
  }
  if (typeof output === 'object') {
    if (typeof output.output === 'string') return output.output.length;
    if (typeof output.text === 'string') return output.text.length;
    try {
      return JSON.stringify(output).length;
    } catch {
      return 0;
    }
  }
  return String(output).length;
}

function parseToolArgs(rawArgs) {
  if (!rawArgs) return {};
  if (typeof rawArgs === 'object' && !Array.isArray(rawArgs)) return rawArgs;
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') return parsed;
      } catch {
        // Treat as plain string command/patch below
      }
    }
    return { raw: trimmed };
  }
  return {};
}

function extractShellCommandString(args = {}) {
  if (Array.isArray(args.command)) {
    if (
      args.command.length >= 3 &&
      (args.command[1] === '-lc' || args.command[1] === '-c' || args.command[1] === '/c')
    ) {
      return String(args.command[2] || '').trim();
    }
    return args.command.map((part) => String(part)).join(' ').trim();
  }
  return unquoteString(args.cmd || args.command || args.raw || '');
}

/**
 * Detect if a shell invocation is a pure single-file read (e.g. `cat src/foo.ts` or
 * `sed -n '1,120p' src/foo.ts`) without compound pipes/redirections.
 *
 * @param {string} cmdStr
 * @returns {{ path: string, startLine: number, endLine: number }|null}
 */
function parseShellFileRead(cmdStr) {
  const trimmed = String(cmdStr || '').trim();
  if (!trimmed || /[|;&><`\n]/.test(trimmed)) return null;

  const sedMatch = trimmed.match(/^sed\s+-n\s+['"]?(\d+)\s*,\s*(\d+)p['"]?\s+["']?([^\s"']+)["']?$/i);
  if (sedMatch) {
    return {
      path: sedMatch[3],
      startLine: Number(sedMatch[1]) || 1,
      endLine: Number(sedMatch[2]) || Number.POSITIVE_INFINITY,
    };
  }

  const headMatch = trimmed.match(/^head\s+-n\s*(\d+)\s+["']?([^\s"']+)["']?$/i);
  if (headMatch && !headMatch[2].startsWith('-')) {
    return {
      path: headMatch[2],
      startLine: 1,
      endLine: Number(headMatch[1]) || Number.POSITIVE_INFINITY,
    };
  }

  const catMatch = trimmed.match(/^(?:cat|bat|type|Get-Content)\s+(?:-[a-z0-9]+\s+)*["']?([^\s"']+)["']?$/i);
  if (catMatch && !catMatch[1].startsWith('-')) {
    return {
      path: catMatch[1],
      startLine: 1,
      endLine: Number.POSITIVE_INFINITY,
    };
  }

  return null;
}

function extractPatchPaths(patchText) {
  if (!patchText || typeof patchText !== 'string') return [];
  const paths = [];
  const re = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/gm;
  let match;
  while ((match = re.exec(patchText)) !== null) {
    const norm = normalizeFilePath(match[1].trim());
    if (norm) paths.push(norm);
  }
  return paths;
}

function classifyCodexToolCall(name = '', args = {}) {
  const lower = String(name || '').toLowerCase();

  if (FILE_READ_TOOLS.has(lower) || (lower.startsWith('mcp__') && lower.includes('read'))) {
    const rawPath = unquoteString(
      args.file_path || args.path || args.filepath || args.file || args.uri || '',
    );
    const startLine = Number(args.offset ?? args.start_line ?? args.startLine) > 0
      ? Number(args.offset ?? args.start_line ?? args.startLine)
      : 1;
    let endLine = Number.POSITIVE_INFINITY;
    if (Number(args.end_line ?? args.endLine) > 0) {
      endLine = Number(args.end_line ?? args.endLine);
    } else if (Number(args.limit) > 0) {
      endLine = startLine + Number(args.limit) - 1;
    }
    const base = extractBasename(rawPath) || rawPath || name;
    return {
      category: 'file_read',
      targetPath: rawPath,
      startLine,
      endLine,
      label: `${name}: ${base}`,
      touchedPaths: [],
    };
  }

  if (EDIT_TOOLS.has(lower)) {
    const patchSource = String(args.patch || args.input || args.raw || '');
    const patchPaths = extractPatchPaths(patchSource);
    const directPath = normalizeFilePath(args.file_path || args.path || '');
    const touchedPaths = directPath ? [directPath, ...patchPaths] : patchPaths;
    const primaryBase = touchedPaths[0] ? extractBasename(touchedPaths[0]) : '';
    return {
      category: 'edit',
      targetPath: touchedPaths[0] || '',
      startLine: 1,
      endLine: Number.POSITIVE_INFINITY,
      label: primaryBase ? `${name}: ${primaryBase}` : name,
      touchedPaths,
    };
  }

  if (SUBAGENT_TOOLS.has(lower)) {
    const role = unquoteString(args.role || args.agent_name || args.description || args.prompt || '');
    const short = role.replace(/\s+/g, ' ').trim().slice(0, 45);
    return {
      category: 'subagent',
      targetPath: '',
      startLine: 1,
      endLine: Number.POSITIVE_INFINITY,
      label: short ? `${name}: ${short}` : name,
      touchedPaths: [],
    };
  }

  if (SHELL_TOOLS.has(lower) || lower.startsWith('mcp__')) {
    const cmdStr = extractShellCommandString(args);
    const shellRead = SHELL_TOOLS.has(lower) ? parseShellFileRead(cmdStr) : null;
    if (shellRead) {
      const base = extractBasename(shellRead.path) || shellRead.path;
      return {
        category: 'file_read',
        targetPath: shellRead.path,
        startLine: shellRead.startLine,
        endLine: shellRead.endLine,
        label: `${name}: ${base}`,
        touchedPaths: [],
      };
    }
    const compact = cmdStr.replace(/\s+/g, ' ').trim();
    const short = compact.length > 48 ? `${compact.slice(0, 45)}...` : compact;
    return {
      category: 'command_output',
      targetPath: '',
      startLine: 1,
      endLine: Number.POSITIVE_INFINITY,
      label: short ? `${name}: ${short}` : name,
      touchedPaths: [],
    };
  }

  return {
    category: 'other',
    targetPath: '',
    startLine: 1,
    endLine: Number.POSITIVE_INFINITY,
    label: name || 'tool_call',
    touchedPaths: [],
  };
}

function inferRolloutSessionId(filePath) {
  const stem = path.basename(filePath, '.jsonl');
  const uuidMatch = stem.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  return uuidMatch ? uuidMatch[1] : stem;
}

function normalizeOpenAiUsage(usage = {}) {
  const rawInput = Math.max(0, Number(usage.input_tokens) || 0);
  const cached = Math.max(0, Number(usage.cached_input_tokens ?? usage.cache_read_input_tokens) || 0);
  const cacheWrite = Math.max(0, Number(usage.cache_write_input_tokens ?? usage.cache_creation_input_tokens) || 0);
  const output = Math.max(0, Number(usage.output_tokens) || 0);
  const total = Math.max(0, Number(usage.total_tokens) || 0);

  // In OpenAI Responses API / Codex CLI, input_tokens includes cached_input_tokens.
  const inputLooksExclusive =
    cached > 0 &&
    (rawInput < cached || (total > 0 && Math.abs(rawInput + cached + cacheWrite + output - total) < Math.abs(rawInput + output - total)));

  if (inputLooksExclusive) {
    return {
      contextTokens: rawInput + cached + cacheWrite,
      uncachedInputTokens: rawInput,
      cacheCreationTokens: cacheWrite,
      cacheReadTokens: cached,
      outputTokens: output,
    };
  }

  return {
    contextTokens: rawInput,
    uncachedInputTokens: Math.max(0, rawInput - cached - cacheWrite),
    cacheCreationTokens: cacheWrite,
    cacheReadTokens: Math.min(rawInput, cached),
    outputTokens: output,
  };
}

/**
 * Parse a Codex CLI rollout JSONL session file into raw normalized metrics.
 *
 * @param {string} filePath
 */
export function parseCodexSessionRaw(filePath) {
  const stat = fs.statSync(filePath);
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split('\n');

  let sessionId = inferRolloutSessionId(filePath);
  let title = '';
  let model = '';
  let explicitWindowBudget = 0;
  let lastTimestamp = null;
  let isSubagent = false;

  let currentContextTokens = 0;
  let peakContextTokens = 0;
  let basePrefixTokens = 0;
  let lastInputTokens = 0;
  let lastCacheCreationTokens = 0;
  let lastCacheReadTokens = 0;

  let totalInputTokens = 0;
  let totalCacheCreationTokens = 0;
  let totalCacheReadTokens = 0;
  let totalOutputTokens = 0;
  let latestCumulativeUsage = null;

  let userTurns = 0;
  let assistantSteps = 0;
  let toolCalls = 0;
  let compactions = 0;
  let stepsSinceCompaction = 0;

  let segmentHasBase = false;
  let prevTurnContext = null;
  let hadUserPromptSincePrev = false;
  let lastSeenCumulativeTotal = -1;

  let categoryRaw = { fileRead: 0, commandOutput: 0, subagent: 0, dialogue: 0 };
  /** @type {Array<Record<string, any>>} */
  let readRecords = [];
  /** @type {Array<Record<string, any>>} */
  let stepDeltas = [];
  let seenReadRangesInSegment = [];
  const touchedFilesSet = new Set();
  const subagents = [];

  /** @type {Map<string, Record<string, any>>} */
  const pendingCallsById = new Map();
  /** @type {Array<Record<string, any>>} */
  let completedToolsSincePrevToken = [];

  const resetSegment = () => {
    stepsSinceCompaction = 0;
    segmentHasBase = false;
    basePrefixTokens = 0;
    prevTurnContext = null;
    hadUserPromptSincePrev = false;
    categoryRaw = { fileRead: 0, commandOutput: 0, subagent: 0, dialogue: 0 };
    readRecords = [];
    stepDeltas = [];
    seenReadRangesInSegment = [];
    pendingCallsById.clear();
    completedToolsSincePrevToken = [];
  };

  const recordToolAttribution = (tc, shareTokens, stepNum) => {
    const estTokens = Math.round(shareTokens > 0 ? shareTokens : (tc.outputTokens || 0));
    const cat = tc.category;

    if (cat === 'file_read') categoryRaw.fileRead += shareTokens;
    else if (cat === 'command_output' || cat === 'other') categoryRaw.commandOutput += shareTokens;
    else if (cat === 'subagent') categoryRaw.subagent += shareTokens;
    else categoryRaw.dialogue += shareTokens;

    let isDupRead = false;
    if (cat === 'file_read' && tc.targetPath) {
      const normPath = normalizeFilePath(tc.targetPath);
      if (normPath) {
        const sLine = tc.startLine || 1;
        const eLine = Number.isFinite(tc.endLine) ? tc.endLine : Number.POSITIVE_INFINITY;
        isDupRead = seenReadRangesInSegment.some(
          (r) => r.path === normPath && r.start <= eLine && sLine <= r.end,
        );
        seenReadRangesInSegment.push({ path: normPath, start: sLine, end: eLine });
        readRecords.push({
          path: normPath,
          startLine: sLine,
          endLine: Number.isFinite(eLine) ? eLine : null,
          estimatedTokens: estTokens,
          step: stepNum,
        });
      }
    }

    stepDeltas.push({
      step: stepNum,
      toolName: tc.name,
      category: cat,
      label: tc.label,
      deltaTokens: Math.round(shareTokens),
      isDuplicateRead: isDupRead,
    });
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    if (typeof obj.timestamp === 'string') {
      lastTimestamp = obj.timestamp;
    }

    const type = obj.type;
    const payload = obj.payload && typeof obj.payload === 'object' ? obj.payload : {};

    if (type === 'session_meta') {
      const metaId = payload.id || payload.session_id;
      if (typeof metaId === 'string' && metaId.trim()) {
        sessionId = metaId.trim();
      }
      if (typeof payload.timestamp === 'string' && !lastTimestamp) {
        lastTimestamp = payload.timestamp;
      }
      if (typeof payload.model === 'string' && payload.model.trim()) {
        model = payload.model.trim();
      }
      if (Number(payload.context_window) > 0) {
        explicitWindowBudget = Number(payload.context_window);
      }
      if (
        payload.thread_source === 'subagent' ||
        (payload.source && typeof payload.source === 'object' && Boolean(payload.source.subagent))
      ) {
        isSubagent = true;
      }
      continue;
    }

    if (type === 'turn_context') {
      if (typeof payload.model === 'string' && payload.model.trim()) {
        model = payload.model.trim();
      }
      if (Number(payload.model_context_window) > 0) {
        explicitWindowBudget = Number(payload.model_context_window);
      }
      continue;
    }

    if (type === 'compacted') {
      compactions += 1;
      resetSegment();
      continue;
    }

    if (type === 'response_item') {
      const pType = payload.type;

      if (pType === 'message' && payload.role === 'user') {
        const rawText = extractMessageText(payload.content);
        const cleaned = stripCodexBoilerplate(rawText);
        if (!isBoilerplateUserMessage(cleaned)) {
          userTurns += 1;
          hadUserPromptSincePrev = true;
          if (!title) {
            title = cleanPromptTitle(rawText);
          }
        }
        continue;
      }

      if (
        pType === 'function_call' ||
        pType === 'custom_tool_call' ||
        pType === 'local_shell_call'
      ) {
        const name = payload.name || (pType === 'local_shell_call' ? 'shell' : 'tool_call');
        const rawArgs = payload.arguments ?? payload.input ?? payload.action ?? {};
        const args = parseToolArgs(rawArgs);
        const classified = classifyCodexToolCall(name, args);
        const callId = String(payload.call_id || payload.id || `call-${toolCalls + 1}`);

        toolCalls += 1;
        for (const tp of classified.touchedPaths) {
          touchedFilesSet.delete(tp);
          touchedFilesSet.add(tp);
        }
        if (classified.category === 'subagent') {
          subagents.push({
            id: callId,
            role: classified.label.replace(/^[^:]+:\s*/, '') || 'Codex Subagent',
            model: model || 'codex',
            steps: 1,
            peakContextTokens: 0,
            totalOutputTokens: 0,
          });
        }

        pendingCallsById.set(callId, {
          callId,
          name,
          ...classified,
          stepSubmitted: Math.max(1, assistantSteps + 1),
          outputTokens: 0,
        });
        continue;
      }

      if (
        pType === 'function_call_output' ||
        pType === 'custom_tool_call_output' ||
        pType === 'local_shell_call_output'
      ) {
        const callId = String(payload.call_id || payload.id || '');
        const outChars = measureOutputChars(payload.output);
        const estOutTokens = Math.max(1, Math.ceil(outChars / 4));

        let matched = callId ? pendingCallsById.get(callId) : null;
        if (!matched && pendingCallsById.size > 0) {
          const firstKey = pendingCallsById.keys().next().value;
          matched = pendingCallsById.get(firstKey);
          pendingCallsById.delete(firstKey);
        } else if (callId) {
          pendingCallsById.delete(callId);
        }

        if (matched) {
          matched.outputTokens = estOutTokens;
          completedToolsSincePrevToken.push(matched);
        } else {
          completedToolsSincePrevToken.push({
            callId: callId || `orphan-${toolCalls}`,
            name: 'shell',
            category: 'command_output',
            targetPath: '',
            startLine: 1,
            endLine: Number.POSITIVE_INFINITY,
            label: 'shell output',
            stepSubmitted: Math.max(1, assistantSteps),
            outputTokens: estOutTokens,
          });
        }
        continue;
      }
    }

    if (type === 'event_msg') {
      const evType = payload.type;

      if (evType === 'task_started' && Number(payload.model_context_window) > 0) {
        explicitWindowBudget = Number(payload.model_context_window);
        continue;
      }

      if (evType === 'context_compacted' || evType === 'compacted') {
        compactions += 1;
        resetSegment();
        continue;
      }

      if (evType === 'user_message' && userTurns === 0 && typeof payload.message === 'string') {
        const cleanedTitle = cleanPromptTitle(payload.message);
        if (cleanedTitle) {
          userTurns = 1;
          hadUserPromptSincePrev = true;
          if (!title) title = cleanedTitle;
        }
        continue;
      }

      if (evType === 'token_count') {
        const info = payload.info && typeof payload.info === 'object' ? payload.info : payload;
        if (!info || typeof info !== 'object') continue;

        if (Number(info.model_context_window) > 0) {
          explicitWindowBudget = Number(info.model_context_window);
        }

        const totalUsageRaw = info.total_token_usage;
        if (totalUsageRaw && typeof totalUsageRaw === 'object') {
          const cumTotal = Number(totalUsageRaw.total_tokens) || 0;
          if (cumTotal > 0 && cumTotal === lastSeenCumulativeTotal) {
            continue; // Skip duplicate consecutive token_count emissions
          }
          if (cumTotal > 0) lastSeenCumulativeTotal = cumTotal;
          latestCumulativeUsage = normalizeOpenAiUsage(totalUsageRaw);
        }

        const lastUsageRaw = info.last_token_usage || info.usage;
        if (!lastUsageRaw || typeof lastUsageRaw !== 'object') continue;

        const norm = normalizeOpenAiUsage(lastUsageRaw);
        const turnTotal = norm.contextTokens;
        if (turnTotal <= 0 && norm.outputTokens <= 0) continue;

        assistantSteps += 1;
        stepsSinceCompaction += 1;

        totalInputTokens += norm.uncachedInputTokens;
        totalCacheCreationTokens += norm.cacheCreationTokens;
        totalCacheReadTokens += norm.cacheReadTokens;
        totalOutputTokens += norm.outputTokens;

        if (turnTotal > 0) {
          currentContextTokens = turnTotal;
          if (turnTotal > peakContextTokens) peakContextTokens = turnTotal;
          lastInputTokens = norm.uncachedInputTokens;
          lastCacheCreationTokens = norm.cacheCreationTokens;
          lastCacheReadTokens = norm.cacheReadTokens;

          if (!segmentHasBase) {
            segmentHasBase = true;
            if (completedToolsSincePrevToken.length > 0) {
              const estSum = completedToolsSincePrevToken.reduce((acc, t) => acc + (t.outputTokens || 0), 0);
              const attributedTotal = Math.min(Math.round(turnTotal * 0.8), estSum);
              basePrefixTokens = Math.max(0, turnTotal - attributedTotal);
              for (const tc of completedToolsSincePrevToken) {
                const share = estSum > 0 ? ((tc.outputTokens || 0) / estSum) * attributedTotal : 0;
                recordToolAttribution(tc, share, tc.stepSubmitted || assistantSteps);
              }
              completedToolsSincePrevToken = [];
            } else {
              basePrefixTokens = turnTotal;
            }
          } else if (prevTurnContext !== null) {
            const delta = Math.max(0, turnTotal - prevTurnContext);
            if (completedToolsSincePrevToken.length === 0) {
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
              const weights = completedToolsSincePrevToken.map((t) => Math.max(50, t.outputTokens || 250));
              const userWeight = hadUserPromptSincePrev ? 200 : 0;
              const weightSum = weights.reduce((a, b) => a + b, 0) + userWeight;

              if (userWeight > 0 && weightSum > 0) {
                categoryRaw.dialogue += (userWeight / weightSum) * delta;
              }

              for (let idx = 0; idx < completedToolsSincePrevToken.length; idx += 1) {
                const tc = completedToolsSincePrevToken[idx];
                const share = weightSum > 0 ? (weights[idx] / weightSum) * delta : 0;
                recordToolAttribution(tc, share, tc.stepSubmitted || Math.max(1, assistantSteps - 1));
              }
              completedToolsSincePrevToken = [];
            }
          }

          prevTurnContext = turnTotal;
          hadUserPromptSincePrev = false;
        }
      }
    }
  }

  // Handle any trailing tool calls whose outputs arrived after the final token_count
  const trailingTools = [
    ...completedToolsSincePrevToken,
    ...Array.from(pendingCallsById.values()),
  ];
  for (const tc of trailingTools) {
    const est = tc.outputTokens || 0;
    if (tc.category === 'file_read' && tc.targetPath) {
      const normPath = normalizeFilePath(tc.targetPath);
      if (normPath) {
        readRecords.push({
          path: normPath,
          startLine: tc.startLine || 1,
          endLine: Number.isFinite(tc.endLine) ? tc.endLine : null,
          estimatedTokens: est,
          step: tc.stepSubmitted || Math.max(1, assistantSteps),
        });
      }
    } else if (est >= 500 && (tc.category === 'command_output' || tc.category === 'other')) {
      stepDeltas.push({
        step: tc.stepSubmitted || Math.max(1, assistantSteps),
        toolName: tc.name,
        category: tc.category,
        label: tc.label,
        deltaTokens: est,
        isDuplicateRead: false,
      });
    }
  }

  if (latestCumulativeUsage) {
    totalInputTokens = Math.max(totalInputTokens, latestCumulativeUsage.uncachedInputTokens);
    totalCacheCreationTokens = Math.max(totalCacheCreationTokens, latestCumulativeUsage.cacheCreationTokens);
    totalCacheReadTokens = Math.max(totalCacheReadTokens, latestCumulativeUsage.cacheReadTokens);
    totalOutputTokens = Math.max(totalOutputTokens, latestCumulativeUsage.outputTokens);
  }

  return {
    id: sessionId,
    agent: AGENTS.CODEX,
    title: title || sessionId.slice(0, 8),
    model: model || 'gpt-5-codex',
    windowBudgetTokens: explicitWindowBudget > 0 ? explicitWindowBudget : undefined,
    sourcePath: filePath,
    updatedAt: lastTimestamp || stat.mtime.toISOString(),
    mtimeMs: stat.mtimeMs,
    isSubagent,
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
 * Parse a Codex CLI rollout JSONL file and return a full computed SessionSummary.
 *
 * @param {string} filePath
 */
export function parseCodexSession(filePath, options = {}) {
  const raw = parseCodexSessionRaw(filePath);
  if (options.windowBudgetTokens) {
    raw.budgetOverrideTokens = options.windowBudgetTokens;
  }
  return computeSessionMetrics(raw);
}

/**
 * Discover Codex CLI sessions under ~/.codex/sessions (or $CODEX_HOME/sessions).
 *
 * @param {{ rootDir?: string, limit?: number, includeSubagents?: boolean }} [options={}]
 */
export function discoverCodexSessions(options = {}) {
  const rootDir = options.rootDir || getDefaultCodexSessionsDir();
  const files = walkJsonlFiles(rootDir);
  if (files.length === 0) return [];

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const maxResults = Number(options.limit) > 0 ? Number(options.limit) : 100;
  const includeSubagents = Boolean(options.includeSubagents);

  const byId = new Map();
  for (const item of files) {
    if (byId.size >= maxResults * 2) break;
    try {
      const raw = parseCodexSessionRaw(item.filePath);
      if (raw.userTurns === 0 && raw.assistantSteps === 0) continue;
      if (!includeSubagents && raw.isSubagent) continue;
      const prev = byId.get(raw.id);
      if (!prev || raw.mtimeMs > prev.mtimeMs) {
        byId.set(raw.id, raw);
      }
    } catch {
      // Skip malformed JSONL files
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
