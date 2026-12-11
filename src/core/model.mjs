/**
 * Core normalized structures, budgets, and thresholds for rotscope.
 */

export const VERSION = '0.3.1';

export const AGENTS = Object.freeze({
  CLAUDE_CODE: 'claude-code',
  CODEX: 'codex',
  GEMINI_CLI: 'gemini-cli',
  ANTIGRAVITY: 'antigravity',
});

export const ZONES = Object.freeze({
  SMART: 'SMART',
  CAUTION: 'CAUTION',
  ROT: 'ROT',
  CRITICAL: 'CRITICAL',
});

export const ZONE_THRESHOLDS = Object.freeze({
  smartWindowPercent: 35,
  rotWindowPercent: 55,
  criticalWindowPercent: 70,
  smartSignalPercent: 65,
  cautionSignalPercent: 50,
});

export const BLOAT_THRESHOLDS = Object.freeze({
  commandStepTokens: 2_000,
  fileReadStepTokens: 6_000,
  notableStepDeltaTokens: 500,
  defaultDuplicateFloorTokens: 400,
});

export const DEFAULT_AGENT_BUDGETS = Object.freeze({
  [AGENTS.CLAUDE_CODE]: 200_000,
  [AGENTS.CODEX]: 200_000,
  [AGENTS.GEMINI_CLI]: 1_000_000,
  [AGENTS.ANTIGRAVITY]: 1_000_000,
});

/**
 * Parse a user- or env-supplied token budget such as `200000`, `200k`, `1m`, or `1.5M`.
 * Returns a positive integer token count, or `null` when empty/invalid.
 *
 * @param {unknown} value
 * @returns {number|null}
 */
export function parseWindowBudget(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 1_000 ? Math.round(value) : null;
  }
  const raw = String(value).trim().replace(/[_,]/g, '');
  if (!raw) return null;
  const match = raw.match(/^(\d+(?:\.\d+)?)([km])?$/i);
  if (!match) return null;
  const num = Number(match[1]);
  if (!Number.isFinite(num) || num <= 0) return null;
  const unit = (match[2] || '').toLowerCase();
  const multiplier = unit === 'm' ? 1_000_000 : (unit === 'k' ? 1_000 : 1);
  const tokens = Math.round(num * multiplier);
  return tokens >= 1_000 ? tokens : null;
}

/**
 * Extract an explicit window suffix embedded in a model identifier
 * (e.g. `claude-sonnet-4[1m]`, `claude-opus-4-6-1m`, `gpt-4o-128k`, `gemini-2.5-pro-2m`).
 *
 * @param {string} normalizedModel
 * @returns {number|null}
 */
function extractEmbeddedModelBudget(normalizedModel) {
  if (!normalizedModel) return null;
  const re = /(?:^|[\[\(\s_:\-/])(\d+(?:\.\d+)?)\s*([km])(?:$|[\]\)\s_:\-/])/gi;
  let match;
  while ((match = re.exec(normalizedModel)) !== null) {
    const parsed = parseWindowBudget(`${match[1]}${match[2]}`);
    if (parsed && parsed >= 8_000 && parsed <= 10_000_000) {
      return parsed;
    }
  }
  return null;
}

/**
 * Resolve the effective context window token budget for a model and agent.
 *
 * Precedence:
 * 1. Explicit `options.budgetOverride` (e.g. CLI `--budget`)
 * 2. `ROTSCOPE_WINDOW_BUDGET` environment variable (unless `options.ignoreEnv`)
 * 3. Embedded size token in `modelName` (e.g. `[1m]`, `-1m`, `-128k`, `-2m`)
 * 4. Known model family defaults (`claude` 200K, `gemini`/`gpt-4.1` 1M, `gpt-4o` 128K, `codex`/`gpt-5`/`o1`/`o3`/`o4` 200K)
 * 5. Agent default budget or 200K fallback
 *
 * @param {string} [modelName='']
 * @param {string} [agent='']
 * @param {{ budgetOverride?: number|string|null, ignoreEnv?: boolean }} [options={}]
 * @returns {number}
 */
export function resolveWindowBudget(modelName = '', agent = '', options = {}) {
  const explicitOverride = parseWindowBudget(options?.budgetOverride);
  if (explicitOverride) return explicitOverride;

  if (!options?.ignoreEnv) {
    const envOverride = parseWindowBudget(process.env.ROTSCOPE_WINDOW_BUDGET);
    if (envOverride) return envOverride;
  }

  const m = String(modelName || '').toLowerCase().trim();
  const embedded = extractEmbeddedModelBudget(m);
  if (embedded) return embedded;
  if (m.includes('1m')) return 1_000_000;
  if (m.includes('claude') || m.includes('sonnet') || m.includes('opus') || m.includes('haiku')) {
    return 200_000;
  }
  if (m.includes('gemini')) {
    return 1_000_000;
  }
  if (m.includes('gpt-4.1')) {
    return 1_000_000;
  }
  if (m.includes('gpt-4o')) {
    return 128_000;
  }
  if (
    m.includes('codex') ||
    m.includes('gpt-5') ||
    m.includes('gpt-6') ||
    m.includes('o1') ||
    m.includes('o3') ||
    m.includes('o4')
  ) {
    return 200_000;
  }
  if (agent && DEFAULT_AGENT_BUDGETS[agent]) {
    return DEFAULT_AGENT_BUDGETS[agent];
  }
  return 200_000;
}

/**
 * Unwrap strings that may be JSON-quoted once or twice in serialized tool arguments.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function unquoteString(value) {
  if (value === null || value === undefined) return '';
  let str = typeof value === 'string' ? value.trim() : String(value);
  for (let i = 0; i < 2; i += 1) {
    if (str.length >= 2 && str.startsWith('"') && str.endsWith('"')) {
      try {
        const parsed = JSON.parse(str);
        if (typeof parsed === 'string') {
          str = parsed.trim();
          continue;
        }
      } catch {
        // Fallback to manual quote slice below
      }
      str = str.slice(1, -1).trim();
    } else {
      break;
    }
  }
  return str;
}

/**
 * Format token counts in compact human-readable notation (e.g. 850, 14.2K, 1.05M).
 *
 * @param {number} count
 * @returns {string}
 */
export function formatCompactTokens(count) {
  const n = Number(count) || 0;
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  if (abs >= 1_000_000) {
    return `${sign}${(abs / 1_000_000).toFixed(2)}M`;
  }
  if (abs >= 100_000) {
    return `${sign}${Math.round(abs / 1_000)}K`;
  }
  if (abs >= 1_000) {
    return `${sign}${(abs / 1_000).toFixed(1)}K`;
  }
  return `${sign}${Math.round(abs)}`;
}

/**
 * Create a normalized SessionEvent record.
 *
 * @param {Partial<SessionEvent>} raw
 * @returns {SessionEvent}
 *
 * @typedef {Object} SessionEvent
 * @property {number} index
 * @property {string|null} timestamp
 * @property {'user'|'assistant'|'tool_call'|'tool_result'|'compaction'} kind
 * @property {string|null} model
 * @property {number} inputTokens
 * @property {number} cacheCreationTokens
 * @property {number} cacheReadTokens
 * @property {number} outputTokens
 * @property {number} contextTokens
 * @property {string|null} toolName
 * @property {'file_read'|'command_output'|'subagent'|'edit'|'other'|null} toolCategory
 * @property {string|null} targetPath
 * @property {string|null} label
 * @property {number} estimatedTokens
 */
export function createSessionEvent(raw = {}) {
  return {
    index: Number(raw.index) || 0,
    timestamp: raw.timestamp || null,
    kind: raw.kind || 'assistant',
    model: raw.model || null,
    inputTokens: Math.max(0, Number(raw.inputTokens) || 0),
    cacheCreationTokens: Math.max(0, Number(raw.cacheCreationTokens) || 0),
    cacheReadTokens: Math.max(0, Number(raw.cacheReadTokens) || 0),
    outputTokens: Math.max(0, Number(raw.outputTokens) || 0),
    contextTokens: Math.max(0, Number(raw.contextTokens) || 0),
    toolName: raw.toolName || null,
    toolCategory: raw.toolCategory || null,
    targetPath: raw.targetPath || null,
    label: raw.label || null,
    estimatedTokens: Math.max(0, Number(raw.estimatedTokens) || 0),
  };
}

/**
 * Create a normalized SessionSummary structure with safe defaults.
 *
 * @param {Record<string, any>} partial
 * @returns {Record<string, any>}
 */
export function createSessionSummary(partial = {}) {
  const id = String(partial.id || 'unknown');
  const agent = partial.agent || AGENTS.CLAUDE_CODE;
  const model = partial.model || 'unknown';
  const windowBudgetTokens = Number(partial.windowBudgetTokens) || resolveWindowBudget(model, agent);

  return {
    id,
    shortId: id.slice(0, 8),
    agent,
    title: partial.title || id.slice(0, 8),
    model,
    sourcePath: partial.sourcePath || '',
    updatedAt: partial.updatedAt || null,
    isSubagent: Boolean(partial.isSubagent),
    windowBudgetTokens,
    currentContextTokens: Math.max(0, Number(partial.currentContextTokens) || 0),
    peakContextTokens: Math.max(0, Number(partial.peakContextTokens) || 0),
    windowUsagePercent: Number(partial.windowUsagePercent) || 0,
    totalInputTokens: Math.max(0, Number(partial.totalInputTokens) || 0),
    totalCacheCreationTokens: Math.max(0, Number(partial.totalCacheCreationTokens) || 0),
    totalCacheReadTokens: Math.max(0, Number(partial.totalCacheReadTokens) || 0),
    totalOutputTokens: Math.max(0, Number(partial.totalOutputTokens) || 0),
    turns: {
      userTurns: 0,
      assistantSteps: 0,
      toolCalls: 0,
      compactions: 0,
      stepsSinceCompaction: 0,
      ...(partial.turns || {}),
    },
    metrics: {
      signalRatioPercent: 100,
      wastePercent: 0,
      zone: ZONES.SMART,
      kvCacheHitPercent: 0,
      sessionCacheReadPercent: 0,
      toolOutputBloatPercent: 0,
      duplicateReadTokens: 0,
      oversizedToolTokens: 0,
      staleCompactionTokens: 0,
      totalWasteTokens: 0,
      breakdown: {
        basePrefixTokens: 0,
        fileReadTokens: 0,
        commandOutputTokens: 0,
        subagentTokens: 0,
        dialogueTokens: 0,
      },
      ...(partial.metrics || {}),
    },
    duplicateReads: Array.isArray(partial.duplicateReads) ? partial.duplicateReads : [],
    topBloatingSteps: Array.isArray(partial.topBloatingSteps) ? partial.topBloatingSteps : [],
    subagents: {
      count: 0,
      totalPeakTokens: 0,
      totalOutputTokens: 0,
      totalSteps: 0,
      combinedContextTokens: 0,
      items: [],
      ...(partial.subagents || {}),
    },
    touchedFiles: Array.isArray(partial.touchedFiles) ? partial.touchedFiles : [],
    advice: partial.advice || null,
  };
}
