import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { AGENTS, unquoteString } from '../core/model.mjs';
import { extractBasename, normalizeFilePath } from '../core/duplicates.mjs';
import { computeSessionMetrics } from '../core/metrics.mjs';

const FILE_READ_TOOLS = new Set(['read_file', 'list_resources', 'read_resource']);
const COMMAND_OUTPUT_TOOLS = new Set(['run_command', 'search_web', 'call_mcp_tool', 'run_workflow']);
const SUBAGENT_TOOLS = new Set(['invoke_subagent', 'send_message', 'manage_subagents', 'swarm']);
const EDIT_TOOLS = new Set(['write_file', 'edit_file']);
const ZERO_PAYLOAD_UI_TOOLS = new Set(['update_focus', 'update_steps']);

export function getDefaultAntigravityBrainDir() {
  const appDataDir = process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity');
  return path.join(appDataDir, 'brain');
}

export function stripAntigravityBoilerplate(raw) {
  if (!raw || typeof raw !== 'string') return '';
  return raw
    .replace(/The following is a <SYSTEM_MESSAGE> not actually sent by the user[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '')
    .replace(/The following is a <SYSTEM_MESSAGE> not actually sent by the user[\s\S]*/gi, '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*/gi, '')
    .replace(/<CONTEXT_SUMMARY>[\s\S]*/gi, '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*/gi, '')
    .replace(/<USER_REQUEST>/gi, '')
    .replace(/<\/USER_REQUEST>/gi, '')
    .replace(/This is a side question from the user\.[\s\S]*?Here is the question:\s*/i, '')
    .replace(/@\[[^\]]+\]\s*/g, '')
    .trim();
}

function cleanUserTitle(raw) {
  const cleaned = stripAntigravityBoilerplate(raw);
  if (!cleaned) return '';
  const firstLine = cleaned
    .split('\n')
    .map((s) => s.trim())
    .find(Boolean) || '';
  return firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine;
}

function categorizeAntigravityTool(name = '') {
  if (FILE_READ_TOOLS.has(name)) return 'file_read';
  if (COMMAND_OUTPUT_TOOLS.has(name)) return 'command_output';
  if (SUBAGENT_TOOLS.has(name)) return 'subagent';
  if (EDIT_TOOLS.has(name)) return 'edit';
  return 'dialogue';
}

function formatAntigravityToolLabel(tc) {
  if (!tc || !tc.name) return 'tool_call';
  const name = tc.name;
  const args = tc.args || {};
  let target = '';

  if (name === 'read_file' || name === 'write_file' || name === 'edit_file') {
    const p = unquoteString(args.Path);
    target = p ? extractBasename(p) : '';
  } else if (name === 'run_command') {
    target = unquoteString(args.toolSummary) || unquoteString(args.CommandLine);
  } else if (name === 'search_web') {
    target = unquoteString(args.query);
  } else if (name === 'invoke_subagent') {
    target = unquoteString(args.Role) || unquoteString(args.TypeName);
  } else if (name === 'call_mcp_tool') {
    const srv = unquoteString(args.ServerName);
    const tool = unquoteString(args.ToolName);
    target = [srv, tool].filter(Boolean).join('/');
  } else if (name === 'list_resources' || name === 'read_resource') {
    target = unquoteString(args.Uri) || unquoteString(args.ServerName);
  } else {
    for (const val of Object.values(args)) {
      const s = unquoteString(val);
      if (s) {
        target = s;
        break;
      }
    }
  }

  const compact = String(target || '').replace(/\s+/g, ' ').trim();
  if (!compact) return name;
  const short = compact.length > 48 ? `${compact.slice(0, 45)}...` : compact;
  return `${name}: ${short}`;
}

function extractChildConversationIds(text, selfId, seenSet, targetList) {
  if (!text || typeof text !== 'string') return;
  if (
    !text.includes('Created the following subagent') &&
    !text.includes('"conversationId"') &&
    !text.includes('\\"conversationId\\"')
  ) {
    return;
  }

  const re = /\\?"conversationId\\?"\s*:\s*\\?"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?!\/task-)/gi;
  let match;
  while ((match = re.exec(text)) !== null) {
    const childId = match[1].toLowerCase();
    if (childId && childId !== selfId.toLowerCase() && !seenSet.has(childId)) {
      seenSet.add(childId);
      targetList.push(childId);
    }
  }
}

function inferConversationId(transcriptPath, explicitId) {
  if (explicitId) return explicitId;
  const norm = transcriptPath.replace(/\\/g, '/');
  const brainMatch = norm.match(/\/([^/]+)\/\.system_generated\/logs\/transcript\.jsonl$/i);
  if (brainMatch) return brainMatch[1];
  return path.basename(transcriptPath, '.jsonl');
}

function hasUserInputFast(transcriptPath, fileSize) {
  const readBytes = Math.min(fileSize, 16_384);
  if (readBytes <= 0) return false;
  const fd = fs.openSync(transcriptPath, 'r');
  const buf = Buffer.allocUnsafe(readBytes);
  try {
    const bytesRead = fs.readSync(fd, buf, 0, readBytes, 0);
    const head = buf.toString('utf8', 0, bytesRead);
    return head.includes('"USER_INPUT"') || head.includes('"PLANNER_RESPONSE"');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Parse an Antigravity transcript.jsonl file and return a computed SessionSummary.
 *
 * @param {string} transcriptPath
 * @param {{ id?: string, resolveSubagents?: boolean, brainDir?: string }} [options={}]
 */
export function parseAntigravitySession(transcriptPath, options = {}) {
  const resolveSubagents = options.resolveSubagents !== false;
  const stat = fs.statSync(transcriptPath);
  const content = fs.readFileSync(transcriptPath, 'utf8');
  const lines = content.split('\n');

  let sessionId = inferConversationId(transcriptPath, options.id);
  let title = '';
  let subagentFallbackTitle = '';
  let model = '';
  let explicitWindowBudget = 0;
  let lastTimestamp = null;

  let currentContextTokens = 0;
  let peakContextTokens = 0;
  let lastInputTokens = 0;
  let lastCacheReadTokens = 0;

  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalOutputTokens = 0;

  let userTurns = 0;
  let humanPromptTurns = 0;
  let sawUserRequestTag = false;
  let sawSystemMessageInput = false;
  let assistantSteps = 0;
  let toolCalls = 0;
  let compactions = 0;
  let stepsSinceCompaction = 0;

  let segmentHasFirstPlanner = false;
  let basePrefixTokens = 0;
  let prevSegTotal = null;
  let prevToolCalls = [];
  let hadUserInputSincePrev = false;

  let categoryRaw = { fileRead: 0, commandOutput: 0, subagent: 0, dialogue: 0 };
  /** @type {Array<Record<string, any>>} */
  let readRecords = [];
  /** @type {Array<Record<string, any>>} */
  let stepDeltas = [];
  let seenReadRangesInSegment = [];
  const touchedFilesSet = new Set();

  const invokeSpecs = [];
  const childIdSet = new Set();
  const childIds = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (
      !line.includes('"PLANNER_RESPONSE"') &&
      !line.includes('"USER_INPUT"') &&
      !line.includes('"CHECKPOINT"') &&
      !(resolveSubagents && line.includes('conversationId'))
    ) {
      continue;
    }

    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    if (typeof obj.session_id === 'string' && obj.session_id.trim() && sessionId === path.basename(transcriptPath, '.jsonl')) {
      sessionId = obj.session_id.trim();
    }

    if (
      resolveSubagents &&
      obj.type === 'GENERIC' &&
      typeof obj.content === 'string' &&
      (obj.content.includes('Created the following subagent') ||
        (!obj.content.includes('Showing lines ') && /\\?"conversationId\\?"\s*:\s*\\?"/.test(obj.content)))
    ) {
      extractChildConversationIds(obj.content, sessionId, childIdSet, childIds);
      continue;
    }

    if (obj.type === 'USER_INPUT') {
      userTurns += 1;
      hadUserInputSincePrev = true;
      if (typeof obj.created_at === 'string') lastTimestamp = obj.created_at;

      const rawText = typeof obj.content === 'string' ? obj.content : '';
      if (/<USER_REQUEST>/i.test(rawText)) {
        sawUserRequestTag = true;
      }
      if (rawText.includes('<SYSTEM_MESSAGE>')) {
        sawSystemMessageInput = true;
        if (!subagentFallbackTitle) {
          const contentMatch = rawText.match(/content=([^\n]+)/);
          if (contentMatch) {
            const snippet = contentMatch[1].trim();
            subagentFallbackTitle = snippet.length > 72 ? `${snippet.slice(0, 69)}...` : snippet;
          }
        }
      }

      const cleanedTitle = cleanUserTitle(rawText);
      if (cleanedTitle) {
        humanPromptTurns += 1;
        if (!title) title = cleanedTitle;
      }
      continue;
    }

    if (obj.type === 'CHECKPOINT') {
      compactions += 1;
      stepsSinceCompaction = 0;
      if (typeof obj.created_at === 'string') lastTimestamp = obj.created_at;

      segmentHasFirstPlanner = false;
      basePrefixTokens = 0;
      prevSegTotal = null;
      prevToolCalls = [];
      hadUserInputSincePrev = false;
      categoryRaw = { fileRead: 0, commandOutput: 0, subagent: 0, dialogue: 0 };
      readRecords = [];
      stepDeltas = [];
      seenReadRangesInSegment = [];
      continue;
    }

    if (obj.type === 'PLANNER_RESPONSE') {
      assistantSteps += 1;
      stepsSinceCompaction += 1;
      if (obj.model) model = obj.model;
      const candidateBudget = Number(
        obj.context_window ??
        obj.model_context_window ??
        obj.contextWindow ??
        obj.max_context_tokens ??
        0,
      );
      if (Number.isFinite(candidateBudget) && candidateBudget >= 1_000) {
        explicitWindowBudget = Math.round(candidateBudget);
      }
      if (typeof obj.created_at === 'string') lastTimestamp = obj.created_at;

      const inp = Math.max(0, Number(obj.input_tokens) || 0);
      const cache = Math.max(0, Number(obj.cache_read_tokens) || 0);
      const out = Math.max(0, Number(obj.output_tokens) || 0);
      const total = inp + cache;
      const stepIdx = typeof obj.step_index === 'number' ? obj.step_index : assistantSteps;

      totalInputTokens += inp;
      totalCacheReadTokens += cache;
      totalOutputTokens += out;

      const curToolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
      if (curToolCalls.length > 0) {
        toolCalls += curToolCalls.length;
        for (const tc of curToolCalls) {
          const name = tc?.name || 'unknown';
          if (EDIT_TOOLS.has(name)) {
            const p = normalizeFilePath(tc.args?.Path);
            if (p) {
              touchedFilesSet.delete(p);
              touchedFilesSet.add(p);
            }
          } else if (resolveSubagents && name === 'invoke_subagent') {
            invokeSpecs.push({
              role: unquoteString(tc.args?.Role) || unquoteString(tc.args?.TypeName) || 'Subagent',
              model: unquoteString(tc.args?.Model) || 'inherit',
            });
          }
        }
      }

      if (total > 0) {
        currentContextTokens = total;
        if (total > peakContextTokens) peakContextTokens = total;
        lastInputTokens = inp;
        lastCacheReadTokens = cache;

        if (!segmentHasFirstPlanner) {
          segmentHasFirstPlanner = true;
          basePrefixTokens = total;
        } else if (prevSegTotal !== null) {
          const delta = Math.max(0, total - prevSegTotal);

          const substantiveTools = prevToolCalls.filter(
            (ptc) => ptc?.name && !ZERO_PAYLOAD_UI_TOOLS.has(ptc.name),
          );
          const effectivePrevTools = substantiveTools.length > 0 ? substantiveTools : prevToolCalls;

          if (effectivePrevTools.length === 0) {
            categoryRaw.dialogue += delta;
            if (delta >= 500) {
              stepDeltas.push({
                step: stepIdx,
                toolName: hadUserInputSincePrev ? 'user_turn' : 'model_turn',
                category: 'dialogue',
                label: hadUserInputSincePrev ? 'user_turn' : 'model_turn',
                deltaTokens: delta,
                isDuplicateRead: false,
              });
            }
          } else {
            const weightCount = effectivePrevTools.length + (hadUserInputSincePrev ? 1 : 0);
            const share = delta / weightCount;
            if (hadUserInputSincePrev) {
              categoryRaw.dialogue += share;
            }

            const dupFlagsForPrev = [];
            for (const ptc of effectivePrevTools) {
              const cat = categorizeAntigravityTool(ptc?.name);
              if (cat === 'file_read') categoryRaw.fileRead += share;
              else if (cat === 'command_output') categoryRaw.commandOutput += share;
              else if (cat === 'subagent') categoryRaw.subagent += share;
              else categoryRaw.dialogue += share;

              let isDup = false;
              if (ptc?.name === 'read_file') {
                const normPath = normalizeFilePath(ptc.args?.Path);
                if (normPath) {
                  const sLine = Number(unquoteString(ptc.args?.StartLine)) > 0
                    ? Number(unquoteString(ptc.args?.StartLine))
                    : 1;
                  const eLine = Number(unquoteString(ptc.args?.EndLine)) > 0
                    ? Number(unquoteString(ptc.args?.EndLine))
                    : Number.POSITIVE_INFINITY;
                  isDup = seenReadRangesInSegment.some(
                    (r) => r.path === normPath && r.start <= eLine && sLine <= r.end,
                  );
                  seenReadRangesInSegment.push({ path: normPath, start: sLine, end: eLine });
                  readRecords.push({
                    path: normPath,
                    startLine: sLine,
                    endLine: Number.isFinite(eLine) ? eLine : null,
                    estimatedTokens: Math.round(share),
                    step: stepIdx,
                  });
                }
              }
              dupFlagsForPrev.push(isDup);
            }

            if (delta >= 500) {
              const primaryTc = effectivePrevTools[0];
              const primaryCat = categorizeAntigravityTool(primaryTc?.name);
              const baseLabel = formatAntigravityToolLabel(primaryTc);
              const label = effectivePrevTools.length > 1
                ? `${baseLabel} (+${effectivePrevTools.length - 1})`
                : baseLabel;

              stepDeltas.push({
                step: stepIdx,
                toolName: primaryTc?.name || 'tool_call',
                category: primaryCat,
                label,
                deltaTokens: delta,
                isDuplicateRead: dupFlagsForPrev.length === 1 && Boolean(dupFlagsForPrev[0]),
              });
            }
          }
        }

        prevSegTotal = total;
        prevToolCalls = curToolCalls;
        hadUserInputSincePrev = false;
      }
    }
  }

  // Handle trailing read_file calls on the final step if any
  if (prevToolCalls.length > 0) {
    for (const ptc of prevToolCalls) {
      if (ptc?.name === 'read_file') {
        const normPath = normalizeFilePath(ptc.args?.Path);
        if (normPath) {
          const sLine = Number(unquoteString(ptc.args?.StartLine)) > 0
            ? Number(unquoteString(ptc.args?.StartLine))
            : 1;
          const eLine = Number(unquoteString(ptc.args?.EndLine)) > 0
            ? Number(unquoteString(ptc.args?.EndLine))
            : Number.POSITIVE_INFINITY;
          readRecords.push({
            path: normPath,
            startLine: sLine,
            endLine: Number.isFinite(eLine) ? eLine : null,
            estimatedTokens: 0,
            step: assistantSteps,
          });
        }
      }
    }
  }

  const subagents = [];
  if (resolveSubagents && childIds.length > 0) {
    const localBrainDir = path.resolve(transcriptPath, '..', '..', '..', '..');
    const globalBrainDir = options.brainDir || getDefaultAntigravityBrainDir();

    for (let i = 0; i < childIds.length; i += 1) {
      const cid = childIds[i];
      const spec = invokeSpecs[i] || { role: 'Subagent', model: 'inherit' };
      const candidateA = path.join(localBrainDir, cid, '.system_generated', 'logs', 'transcript.jsonl');
      const candidateB = path.join(globalBrainDir, cid, '.system_generated', 'logs', 'transcript.jsonl');
      const childPath = fs.existsSync(candidateA)
        ? candidateA
        : (fs.existsSync(candidateB) ? candidateB : null);

      if (!childPath) continue;
      try {
        const childSummary = parseAntigravitySession(childPath, {
          id: cid,
          resolveSubagents: false,
        });
        subagents.push({
          id: cid,
          role: spec.role,
          model: childSummary.model !== 'unknown' ? childSummary.model : spec.model,
          steps: childSummary.turns.assistantSteps,
          peakContextTokens: childSummary.peakContextTokens || childSummary.currentContextTokens,
          totalOutputTokens: childSummary.totalOutputTokens,
        });
      } catch {
        // Ignore unreadable child transcripts
      }
    }
  }

  const isSubagent = !sawUserRequestTag;

  return computeSessionMetrics({
    id: sessionId,
    agent: AGENTS.ANTIGRAVITY,
    title: title || subagentFallbackTitle || sessionId.slice(0, 8),
    model: model || 'gemini',
    windowBudgetTokens: explicitWindowBudget > 0 ? explicitWindowBudget : undefined,
    budgetOverrideTokens: options.windowBudgetTokens || undefined,
    sourcePath: transcriptPath,
    updatedAt: lastTimestamp || stat.mtime.toISOString(),
    isSubagent,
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
  });
}

/**
 * Discover Antigravity sessions under ~/.gemini/antigravity/brain.
 *
 * @param {{ brainDir?: string, limit?: number, includeSubagents?: boolean }} [options={}]
 */
export function discoverAntigravitySessions(options = {}) {
  const brainDir = options.brainDir || getDefaultAntigravityBrainDir();
  if (!brainDir || !fs.existsSync(brainDir)) return [];

  const maxResults = Number(options.limit) > 0 ? Number(options.limit) : 100;
  const includeSubagents = Boolean(options.includeSubagents);

  let entries;
  try {
    entries = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const candidates = [];
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const transcriptPath = path.join(brainDir, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
    if (!fs.existsSync(transcriptPath)) continue;
    try {
      const stat = fs.statSync(transcriptPath);
      candidates.push({
        id: ent.name,
        transcriptPath,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      });
    } catch {
      // Skip unreadable directories
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const maxScan = Math.min(candidates.length, Math.max(200, maxResults * 12));

  const results = [];
  for (let i = 0; i < maxScan && results.length < maxResults; i += 1) {
    const item = candidates[i];
    try {
      if (!hasUserInputFast(item.transcriptPath, item.size)) continue;
      const summary = parseAntigravitySession(item.transcriptPath, {
        id: item.id,
        brainDir,
        resolveSubagents: true,
        windowBudgetTokens: options.windowBudgetTokens,
      });
      if (summary.turns.userTurns === 0 && summary.turns.assistantSteps === 0) continue;
      if (!includeSubagents && summary.isSubagent) continue;
      results.push(summary);
    } catch {
      // Skip malformed transcripts
    }
  }

  return results;
}
