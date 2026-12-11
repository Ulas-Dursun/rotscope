import {
  AGENTS,
  BLOAT_THRESHOLDS,
  ZONES,
  ZONE_THRESHOLDS,
  createSessionSummary,
  parseWindowBudget,
  resolveWindowBudget,
} from './model.mjs';
import { detectDuplicateReads } from './duplicates.mjs';
import { buildSessionAdvice } from './advisor.mjs';

/**
 * Classify a session into SMART, CAUTION, ROT, or CRITICAL based on both
 * context window saturation and Signal Ratio %.
 *
 * Zone rules:
 * - CRITICAL: >= 70% window
 * - ROT:      55-70% window OR signal < 50%
 * - CAUTION:  35-55% window OR signal 50-64%
 * - SMART:    < 35% window AND signal >= 65%
 *
 * @param {number} windowUsagePercent
 * @param {number} signalRatioPercent
 * @returns {'SMART'|'CAUTION'|'ROT'|'CRITICAL'}
 */
export function classifyZone(windowUsagePercent, signalRatioPercent) {
  const win = Number(windowUsagePercent) || 0;
  const sig = Number.isFinite(Number(signalRatioPercent)) ? Number(signalRatioPercent) : 100;

  if (win >= ZONE_THRESHOLDS.criticalWindowPercent) {
    return ZONES.CRITICAL;
  }
  if (win >= ZONE_THRESHOLDS.rotWindowPercent || sig < ZONE_THRESHOLDS.cautionSignalPercent) {
    return ZONES.ROT;
  }
  if (win >= ZONE_THRESHOLDS.smartWindowPercent || sig < ZONE_THRESHOLDS.smartSignalPercent) {
    return ZONES.CAUTION;
  }
  return ZONES.SMART;
}

/**
 * Largest-remainder integer apportionment so category breakdowns sum cleanly.
 *
 * @param {number} total
 * @param {number[]} weights
 * @returns {number[]}
 */
export function apportionTokens(total, weights) {
  const target = Math.max(0, Math.round(Number(total) || 0));
  if (target <= 0) return weights.map(() => 0);

  const cleanWeights = weights.map((w) => Math.max(0, Number(w) || 0));
  const sum = cleanWeights.reduce((acc, w) => acc + w, 0);
  if (sum <= 0) {
    const fallback = weights.map(() => 0);
    if (fallback.length > 0) fallback[fallback.length - 1] = target;
    return fallback;
  }

  const exact = cleanWeights.map((w) => (w / sum) * target);
  const floored = exact.map((v) => Math.floor(v));
  let remainder = target - floored.reduce((acc, v) => acc + v, 0);

  const order = exact
    .map((v, idx) => ({ idx, frac: v - floored[idx] }))
    .sort((a, b) => b.frac - a.frac);

  for (let i = 0; i < order.length && remainder > 0; i += 1) {
    floored[order[i].idx] += 1;
    remainder -= 1;
  }
  return floored;
}

/**
 * Compute full Signal Ratio, Zone, KV-Cache efficiency, Tool Output Bloat,
 * Duplicate Read waste, Top Bloating Steps, Subagent Rollup, and Compaction Advice.
 *
 * @param {Record<string, any>} raw
 * @returns {Record<string, any>}
 */
export function computeSessionMetrics(raw = {}) {
  const agent = raw.agent || AGENTS.CLAUDE_CODE;
  const model = raw.model || 'unknown';
  const explicitOverride = parseWindowBudget(raw.budgetOverrideTokens);
  const envOverride = parseWindowBudget(process.env.ROTSCOPE_WINDOW_BUDGET);
  const transcriptBudget = parseWindowBudget(raw.windowBudgetTokens);
  const windowBudgetTokens =
    explicitOverride ||
    envOverride ||
    transcriptBudget ||
    resolveWindowBudget(model, agent, { ignoreEnv: true });

  const currentContextTokens = Math.max(0, Math.round(Number(raw.currentContextTokens) || 0));
  const peakContextTokens = Math.max(currentContextTokens, Math.round(Number(raw.peakContextTokens) || 0));
  const basePrefixTokens = Math.min(
    currentContextTokens,
    Math.max(0, Math.round(Number(raw.basePrefixTokens) || 0)),
  );

  const lastInputTokens = Math.max(0, Math.round(Number(raw.lastInputTokens) || 0));
  const lastCacheCreationTokens = Math.max(0, Math.round(Number(raw.lastCacheCreationTokens) || 0));
  const lastCacheReadTokens = Math.max(0, Math.round(Number(raw.lastCacheReadTokens) || 0));

  const totalInputTokens = Math.max(0, Math.round(Number(raw.totalInputTokens) || 0));
  const totalCacheCreationTokens = Math.max(0, Math.round(Number(raw.totalCacheCreationTokens) || 0));
  const totalCacheReadTokens = Math.max(0, Math.round(Number(raw.totalCacheReadTokens) || 0));
  const totalOutputTokens = Math.max(0, Math.round(Number(raw.totalOutputTokens) || 0));

  const userTurns = Math.max(0, Math.round(Number(raw.userTurns) || 0));
  const assistantSteps = Math.max(0, Math.round(Number(raw.assistantSteps) || 0));
  const toolCalls = Math.max(0, Math.round(Number(raw.toolCalls) || 0));
  const compactions = Math.max(0, Math.round(Number(raw.compactions) || 0));
  const stepsSinceCompaction = Number.isFinite(Number(raw.stepsSinceCompaction))
    ? Math.max(0, Math.round(Number(raw.stepsSinceCompaction)))
    : assistantSteps;

  const windowUsagePercent = windowBudgetTokens > 0
    ? Number(((currentContextTokens / windowBudgetTokens) * 100).toFixed(1))
    : 0;

  // 1. Apportion non-base active context across categories
  const nonBaseTokens = Math.max(0, currentContextTokens - basePrefixTokens);
  const catRaw = raw.categoryRaw || {};
  const [fileReadTokens, commandOutputTokens, subagentTokens, dialogueTokens] = apportionTokens(
    nonBaseTokens,
    [
      catRaw.fileRead || 0,
      catRaw.commandOutput || 0,
      catRaw.subagent || 0,
      catRaw.dialogue || 0,
    ],
  );

  const toolOutputBloatPercent = nonBaseTokens > 0
    ? Math.min(100, Math.round(((fileReadTokens + commandOutputTokens) / nonBaseTokens) * 100))
    : 0;

  // 2. Duplicate file read detection
  const dupReport = detectDuplicateReads(raw.readRecords || []);
  const duplicateReadTokens = Math.min(currentContextTokens, dupReport.totalWastedTokens);

  // 3. Oversized tool output bloat & Top Bloating Steps
  const stepDeltas = Array.isArray(raw.stepDeltas) ? raw.stepDeltas : [];
  let rawOversizedTokens = 0;
  const enrichedSteps = [];

  for (const step of stepDeltas) {
    const delta = Math.max(0, Math.round(Number(step.deltaTokens) || 0));
    if (delta <= 0) continue;

    let excess = 0;
    const category = step.category || 'other';
    if (category === 'command_output' || category === 'other') {
      excess = Math.max(0, delta - BLOAT_THRESHOLDS.commandStepTokens);
    } else if (category === 'file_read' && !step.isDuplicateRead) {
      excess = Math.max(0, delta - BLOAT_THRESHOLDS.fileReadStepTokens);
    }
    rawOversizedTokens += excess;

    if (delta >= BLOAT_THRESHOLDS.notableStepDeltaTokens) {
      enrichedSteps.push({
        step: Number(step.step) || 0,
        toolName: step.toolName || 'tool_call',
        category,
        label: step.label || step.toolName || 'tool_call',
        deltaTokens: delta,
        excessTokens: excess,
        percentOfContext: currentContextTokens > 0
          ? Number(((delta / currentContextTokens) * 100).toFixed(1))
          : 0,
      });
    }
  }

  enrichedSteps.sort((a, b) => b.deltaTokens - a.deltaTokens || a.step - b.step);
  const topBloatingSteps = enrichedSteps.slice(0, 6);

  const remainingAfterDup = Math.max(0, currentContextTokens - duplicateReadTokens);
  const oversizedToolTokens = Math.min(remainingAfterDup, rawOversizedTokens);

  // 4. Stale pre-compaction / uncompacted churn
  const unpenalizedToolTokens = Math.max(
    0,
    fileReadTokens + commandOutputTokens - duplicateReadTokens - oversizedToolTokens,
  );
  let rawStaleChurn = Math.max(0, Math.round(Number(raw.preCompactionChurnTokens) || 0));
  if (stepsSinceCompaction > 18 && unpenalizedToolTokens > 0) {
    const ageFactor = Math.min(0.4, (stepsSinceCompaction - 18) * 0.015);
    rawStaleChurn += Math.round(unpenalizedToolTokens * ageFactor);
  }
  if (windowUsagePercent > ZONE_THRESHOLDS.smartWindowPercent) {
    const overSmartTokens = Math.max(
      0,
      currentContextTokens - Math.round((ZONE_THRESHOLDS.smartWindowPercent / 100) * windowBudgetTokens),
    );
    rawStaleChurn += Math.round(overSmartTokens * 0.12);
  }

  const remainingAfterOversized = Math.max(0, remainingAfterDup - oversizedToolTokens);
  const staleCompactionTokens = Math.min(remainingAfterOversized, rawStaleChurn);
  const totalWasteTokens = duplicateReadTokens + oversizedToolTokens + staleCompactionTokens;

  // 5. Signal Ratio % & Waste %
  let wastePercent = 0;
  if (currentContextTokens > 0 && totalWasteTokens > 0) {
    wastePercent = Math.max(0, Math.min(100, Math.round((totalWasteTokens / currentContextTokens) * 100)));
  }
  const signalRatioPercent = 100 - wastePercent;
  const zone = classifyZone(windowUsagePercent, signalRatioPercent);

  // 6. KV-Cache Hit %
  const lastTurnPrompt = lastCacheReadTokens + lastInputTokens + lastCacheCreationTokens;
  const kvDenom = lastTurnPrompt > 0 ? lastTurnPrompt : currentContextTokens;
  const kvCacheHitPercent = kvDenom > 0
    ? Math.min(100, Math.round((lastCacheReadTokens / kvDenom) * 100))
    : 0;

  const cumulativePrompt = totalCacheReadTokens + totalInputTokens + totalCacheCreationTokens;
  const sessionCacheReadPercent = cumulativePrompt > 0
    ? Math.min(100, Math.round((totalCacheReadTokens / cumulativePrompt) * 100))
    : 0;

  // 7. Subagent Token Rollup
  const subagentItems = (Array.isArray(raw.subagents) ? raw.subagents : []).map((sub) => ({
    id: String(sub.id || 'subagent'),
    shortId: String(sub.id || 'subagent').slice(0, 8),
    role: sub.role || 'Subagent',
    model: sub.model || 'inherit',
    steps: Math.max(0, Math.round(Number(sub.steps) || 0)),
    peakContextTokens: Math.max(0, Math.round(Number(sub.peakContextTokens) || 0)),
    totalOutputTokens: Math.max(0, Math.round(Number(sub.totalOutputTokens) || 0)),
  }));

  const subagentsTotalPeak = subagentItems.reduce((acc, s) => acc + s.peakContextTokens, 0);
  const subagentsTotalOut = subagentItems.reduce((acc, s) => acc + s.totalOutputTokens, 0);
  const subagentsTotalSteps = subagentItems.reduce((acc, s) => acc + s.steps, 0);

  const summary = createSessionSummary({
    id: raw.id,
    agent,
    title: raw.title,
    model,
    sourcePath: raw.sourcePath,
    updatedAt: raw.updatedAt,
    isSubagent: Boolean(raw.isSubagent),
    windowBudgetTokens,
    currentContextTokens,
    peakContextTokens,
    windowUsagePercent,
    totalInputTokens,
    totalCacheCreationTokens,
    totalCacheReadTokens,
    totalOutputTokens,
    turns: {
      userTurns,
      assistantSteps,
      toolCalls,
      compactions,
      stepsSinceCompaction,
    },
    metrics: {
      signalRatioPercent,
      wastePercent,
      zone,
      kvCacheHitPercent,
      sessionCacheReadPercent,
      toolOutputBloatPercent,
      duplicateReadTokens,
      oversizedToolTokens,
      staleCompactionTokens,
      totalWasteTokens,
      breakdown: {
        basePrefixTokens,
        fileReadTokens,
        commandOutputTokens,
        subagentTokens,
        dialogueTokens,
      },
    },
    duplicateReads: dupReport.items,
    topBloatingSteps,
    subagents: {
      count: subagentItems.length,
      totalPeakTokens: subagentsTotalPeak,
      totalOutputTokens: subagentsTotalOut,
      totalSteps: subagentsTotalSteps,
      combinedContextTokens: currentContextTokens + subagentsTotalPeak,
      items: subagentItems,
    },
    touchedFiles: Array.isArray(raw.touchedFiles) ? raw.touchedFiles : [],
  });

  summary.advice = buildSessionAdvice(summary);
  return summary;
}

/**
 * Aggregate fleet-level summary metrics across multiple analyzed sessions.
 *
 * @param {Array<Record<string, any>>} sessions
 */
export function summarizeFleet(sessions = []) {
  if (!Array.isArray(sessions) || sessions.length === 0) {
    return {
      sessionCount: 0,
      avgSignalRatioPercent: 100,
      avgWastePercent: 0,
      maxWastePercent: 0,
      worstSessionId: null,
      totalWasteTokens: 0,
      totalDuplicateReadTokens: 0,
      totalOversizedToolTokens: 0,
      zoneCounts: {
        [ZONES.SMART]: 0,
        [ZONES.CAUTION]: 0,
        [ZONES.ROT]: 0,
        [ZONES.CRITICAL]: 0,
      },
    };
  }

  let signalSum = 0;
  let maxWastePercent = 0;
  let worstSessionId = sessions[0].id;
  let totalWasteTokens = 0;
  let totalDuplicateReadTokens = 0;
  let totalOversizedToolTokens = 0;

  const zoneCounts = {
    [ZONES.SMART]: 0,
    [ZONES.CAUTION]: 0,
    [ZONES.ROT]: 0,
    [ZONES.CRITICAL]: 0,
  };

  for (const s of sessions) {
    const sig = Number(s.metrics?.signalRatioPercent ?? 100);
    const waste = Number(s.metrics?.wastePercent ?? 0);
    const zone = s.metrics?.zone || ZONES.SMART;

    signalSum += sig;
    if (waste > maxWastePercent) {
      maxWastePercent = waste;
      worstSessionId = s.id;
    }

    const dupWaste = Number(s.metrics?.duplicateReadTokens) || 0;
    const toolWaste = Number(s.metrics?.oversizedToolTokens) || 0;
    const totalSessionWaste = Number(s.metrics?.totalWasteTokens) || 0;

    totalDuplicateReadTokens += dupWaste;
    totalOversizedToolTokens += toolWaste;
    totalWasteTokens += totalSessionWaste;

    if (zoneCounts[zone] !== undefined) {
      zoneCounts[zone] += 1;
    }
  }

  const avgSignalRatioPercent = Math.round(signalSum / sessions.length);

  return {
    sessionCount: sessions.length,
    avgSignalRatioPercent,
    avgWastePercent: 100 - avgSignalRatioPercent,
    maxWastePercent,
    worstSessionId,
    totalWasteTokens,
    totalDuplicateReadTokens,
    totalOversizedToolTokens,
    duplicateAndBloatTokens: totalDuplicateReadTokens + totalOversizedToolTokens,
    zoneCounts,
  };
}
