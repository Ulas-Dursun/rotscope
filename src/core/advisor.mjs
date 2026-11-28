import { AGENTS, ZONES, formatCompactTokens } from './model.mjs';
import { extractBasename } from './duplicates.mjs';

function shortenFileList(rawPaths = [], limit = 5) {
  const unique = [];
  const seen = new Set();
  for (const p of rawPaths) {
    const base = extractBasename(p);
    if (!base || seen.has(base)) continue;
    seen.add(base);
    unique.push(base);
  }
  return unique.slice(-limit);
}

function selectCompactSeverity(summary) {
  const zone = summary.metrics?.zone || ZONES.SMART;
  const waste = Number(summary.metrics?.wastePercent) || 0;
  const win = Number(summary.windowUsagePercent) || 0;

  if (zone === ZONES.CRITICAL || win >= 65 || waste >= 55) {
    return 'high';
  }
  if (zone === ZONES.ROT || zone === ZONES.CAUTION || waste >= 30 || win >= 35) {
    return 'medium';
  }
  return 'low';
}

function buildCompactPrompt(severity, agent, touchedShort) {
  const filesClause = touchedShort.length > 0
    ? ` touched files [${touchedShort.join(', ')}],`
    : '';

  if (agent === AGENTS.CLAUDE_CODE) {
    if (severity === 'high') {
      return `/compact Aggressively prune all past command logs, stack traces, and exploratory file reads. Keep ONLY confirmed architectural constraints,${filesClause} and the immediate next implementation step.`;
    }
    if (severity === 'medium') {
      return `/compact Summarize completed work into concise bullet points: (1) key technical decisions, (2)${filesClause || ' modified modules,'} and (3) remaining tasks. Drop raw Bash and Read outputs.`;
    }
    return `/compact Trim verbose Bash test logs and earlier search results while preserving active code context,${filesClause} and open tasks.`;
  }

  if (agent === AGENTS.CODEX) {
    if (severity === 'high') {
      return `/compact Aggressively prune prior exec/shell stdout, test traces, and repeated file inspections. Preserve ONLY verified invariants,${filesClause} and the next patch step.`;
    }
    if (severity === 'medium') {
      return `/compact Summarize rollout state into (1) architecture decisions, (2)${filesClause || ' patched files,'} and (3) remaining verification steps. Discard raw shell and read_file dumps.`;
    }
    return `/compact Trim older shell logs and search output while preserving${filesClause || ' active patches'} and current task requirements.`;
  }

  if (agent === AGENTS.GEMINI_CLI) {
    if (severity === 'high') {
      return `/compact Aggressively compress chat history (or run /compress): drop all raw run_shell_command logs and duplicate read_file outputs. Keep ONLY core constraints,${filesClause} and the next action.`;
    }
    if (severity === 'medium') {
      return `/compact Summarize session progress (or run /compress) keeping (1) confirmed design choices, (2)${filesClause || ' updated files,'} and (3) open tasks. Prune verbose shell and search payloads.`;
    }
    return `/compact Trim earlier shell logs and exploratory reads while keeping${filesClause || ' recent edits'} and active goals intact.`;
  }

  // Antigravity tailored prompts
  if (severity === 'high') {
    return `/compact Aggressively compress session history: discard all prior command outputs, search results, and duplicate file reads. Retain ONLY active constraints,${filesClause} and the next concrete step.`;
  }
  if (severity === 'medium') {
    return `/compact Create a structured stage summary keeping (1) goal & design decisions, (2)${filesClause || ' edited files,'} and (3) open checklist items. Drop raw tool outputs.`;
  }
  return `/compact Trim older exploration and command logs while keeping recent code edits,${filesClause} and active instructions intact.`;
}

function getDuplicateReadAgentHint(agent) {
  if (agent === AGENTS.CLAUDE_CODE) {
    return 'Use targeted line offsets/limits in Read calls or pin key module summaries in CLAUDE.md.';
  }
  if (agent === AGENTS.CODEX) {
    return 'Prefer targeted line slices (`sed -n` / `read_file` offset+limit) and document stable module contracts in AGENTS.md.';
  }
  if (agent === AGENTS.GEMINI_CLI) {
    return 'Pass `offset` and `limit` to `read_file` instead of re-reading full files, and keep recurring repo context in GEMINI.md.';
  }
  return 'Read targeted StartLine/EndLine ranges instead of re-reading full files across turns.';
}

export function getOffloadAgentHint(agent) {
  if (agent === AGENTS.CLAUDE_CODE) {
    return 'Delegate noisy test suites, repo-wide searches, and log triage to a Task subagent so raw stdout stays out of your main context.';
  }
  if (agent === AGENTS.CODEX) {
    return 'Filter verbose shell/exec commands (`--quiet`, `| tail -n 80`) or isolate broad exploration in a subagent rollout.';
  }
  if (agent === AGENTS.GEMINI_CLI) {
    return 'Filter noisy `run_shell_command` output (`--silent`, `| head -n 80`) and run `/compress` after heavy debugging loops.';
  }
  return 'Offload multi-file research and verbose command runs to invoke_subagent (research/self) or filter output before printing.';
}

function getCleanHygieneHint(agent) {
  if (agent === AGENTS.CLAUDE_CODE) {
    return 'Context signal is clean. Keep delegating broad codebase searches to Task subagents to stay in the SMART zone.';
  }
  if (agent === AGENTS.CODEX) {
    return 'Context signal is clean. Keep shell outputs concise and leverage AGENTS.md to preserve high prompt-cache hits.';
  }
  if (agent === AGENTS.GEMINI_CLI) {
    return 'Context signal is clean. Keep using targeted `read_file` slices and filtered shell commands to maintain SMART fidelity.';
  }
  return 'Context signal is clean. Continue batching parallel tool calls and targeted line-range reads.';
}

export const COMPACT_MODES = Object.freeze(['auto', 'low', 'medium', 'high']);

/**
 * Normalize and validate compaction mode ('auto' | 'low' | 'medium' | 'high').
 *
 * @param {string} [rawMode='auto']
 * @returns {'auto'|'low'|'medium'|'high'}
 */
export function normalizeCompactMode(rawMode = 'auto') {
  const val = String(rawMode || 'auto').toLowerCase().trim();
  if (COMPACT_MODES.includes(val)) {
    return /** @type {'auto'|'low'|'medium'|'high'} */ (val);
  }
  throw new Error(
    `Invalid compaction mode "${rawMode}". Expected one of: auto, low, medium, high.`,
  );
}

/**
 * Generate agent-specific compaction and token hygiene recommendations.
 *
 * @param {Record<string, any>} summary
 * @param {{ mode?: 'auto'|'low'|'medium'|'high' }} [options={}]
 * @returns {{
 *   mode: 'auto'|'low'|'medium'|'high',
 *   severity: 'low'|'medium'|'high',
 *   shouldCompactNow: boolean,
 *   summary: string,
 *   compactPrompt: string,
 *   preservedFiles: string[],
 *   subagentOffloadAdvice: string,
 *   tips: Array<{ kind: string, message: string }>
 * }}
 */
export function buildSessionAdvice(summary = {}, options = {}) {
  const mode = normalizeCompactMode(options.mode || 'auto');
  const agent = summary.agent || AGENTS.CLAUDE_CODE;
  const metrics = summary.metrics || {};
  const zone = metrics.zone || ZONES.SMART;
  const signal = Number(metrics.signalRatioPercent ?? 100);
  const waste = Number(metrics.wastePercent ?? 0);
  const win = Number(summary.windowUsagePercent ?? 0);
  const toolBloat = Number(metrics.toolOutputBloatPercent ?? 0);
  const kvHit = Number(metrics.kvCacheHitPercent ?? 0);
  const dupReads = Array.isArray(summary.duplicateReads) ? summary.duplicateReads : [];
  const touchedShort = shortenFileList(summary.touchedFiles || []);

  const autoSeverity = selectCompactSeverity(summary);
  const severity = mode === 'auto' ? autoSeverity : mode;
  const shouldCompactNow = zone === ZONES.ROT || zone === ZONES.CRITICAL || waste >= 40;
  const compactPrompt = buildCompactPrompt(severity, agent, touchedShort);
  const subagentOffloadAdvice = getOffloadAgentHint(agent);

  /** @type {Array<{ kind: string, message: string }>} */
  const tips = [];

  if (dupReads.length > 0) {
    const topDups = dupReads
      .slice(0, 3)
      .map((d) => `${d.basename} (${d.reads}x, ~${formatCompactTokens(d.wastedTokens)})`)
      .join(', ');

    tips.push({
      kind: 'duplicate_reads',
      message: `Duplicate file reads wasted ~${formatCompactTokens(metrics.duplicateReadTokens || 0)} tokens (${topDups}). ${getDuplicateReadAgentHint(agent)}`,
    });
  }

  if (toolBloat >= 45 || (metrics.oversizedToolTokens || 0) >= 4_000) {
    tips.push({
      kind: 'subagent_offload',
      message: `Tool output consumes ${toolBloat}% of active non-base context (~${formatCompactTokens(metrics.oversizedToolTokens || 0)} oversized bloat). ${subagentOffloadAdvice}`,
    });
  }

  if ((summary.turns?.assistantSteps || 0) >= 4 && kvHit > 0 && kvHit < 50) {
    tips.push({
      kind: 'cache_efficiency',
      message: `Low KV-cache hit rate (${kvHit}%). Avoid mutating system prompts mid-session or pausing past provider cache TTLs during heavy loops.`,
    });
  }

  let headline = `Healthy context (${signal}% signal, ${win}% window). Low-touch hygiene only.`;
  if (zone === ZONES.CRITICAL) {
    headline = `Critical window saturation (${win}% of budget, ${signal}% signal) — run a HIGH /compact or start a fresh handoff session immediately.`;
  } else if (zone === ZONES.ROT) {
    headline = `Context rot detected (${signal}% signal, ${waste}% waste) — prune noisy tool history with a ${severity.toUpperCase()} /compact.`;
  } else if (zone === ZONES.CAUTION) {
    headline = `Context entering caution zone (${signal}% signal, ${win}% window) — schedule a ${severity.toUpperCase()} /compact before the next large task.`;
  }

  if (tips.length === 0) {
    tips.push({
      kind: 'hygiene_ok',
      message: getCleanHygieneHint(agent),
    });
  }

  return {
    mode,
    severity,
    shouldCompactNow,
    summary: headline,
    compactPrompt,
    preservedFiles: touchedShort,
    subagentOffloadAdvice,
    tips,
  };
}
