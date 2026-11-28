import { VERSION } from '../core/model.mjs';

/**
 * Render structured JSON for `rotscope --json`.
 *
 * @param {Array<Record<string, any>>} sessions
 * @param {Record<string, any>} fleet
 * @param {Record<string, any>|null} [ciGate=null]
 * @returns {string}
 */
export function renderOverviewJson(sessions, fleet, ciGate = null) {
  return JSON.stringify(
    {
      version: VERSION,
      generatedAt: new Date().toISOString(),
      fleet,
      ciGate,
      sessions,
    },
    null,
    2,
  );
}

/**
 * Render structured JSON for `rotscope session <id> --json`.
 *
 * @param {Record<string, any>} session
 * @param {Record<string, any>|null} [ciGate=null]
 * @returns {string}
 */
export function renderSessionJson(session, ciGate = null) {
  return JSON.stringify(
    {
      version: VERSION,
      generatedAt: new Date().toISOString(),
      ciGate,
      session,
    },
    null,
    2,
  );
}

/**
 * Render structured JSON for `rotscope statusline --json`.
 *
 * @param {Record<string, any>|null} session
 * @param {string} statusline
 * @param {Record<string, any>|null} [ciGate=null]
 * @returns {string}
 */
export function renderStatuslineJson(session, statusline, ciGate = null) {
  return JSON.stringify(
    {
      version: VERSION,
      generatedAt: new Date().toISOString(),
      statusline,
      ciGate,
      sessionId: session?.id || null,
      agent: session?.agent || null,
      zone: session?.metrics?.zone || 'IDLE',
      signalRatioPercent: session?.metrics?.signalRatioPercent ?? 100,
      wastePercent: session?.metrics?.wastePercent ?? 0,
      currentContextTokens: session?.currentContextTokens ?? 0,
      windowBudgetTokens: session?.windowBudgetTokens ?? 0,
      kvCacheHitPercent: session?.metrics?.kvCacheHitPercent ?? 0,
      totalWasteTokens: session?.metrics?.totalWasteTokens ?? 0,
    },
    null,
    2,
  );
}
