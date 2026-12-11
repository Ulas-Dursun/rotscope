import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION, ZONES, formatCompactTokens } from '../core/model.mjs';
import { summarizeFleet } from '../core/metrics.mjs';
import { buildSessionAdvice, normalizeCompactMode } from '../core/advisor.mjs';
import {
  discoverSessions,
  findSessionByPrefix,
  normalizeAgentFilter,
} from '../adapters/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const DASHBOARD_RESOURCE_URI = 'ui://rotscope/dashboard.html';
export const DASHBOARD_MIME_TYPE = 'text/html;profile=mcp-app';

export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);

const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

const JSONRPC_ERRORS = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  RESOURCE_NOT_FOUND: -32002,
});

class InvalidParamsError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InvalidParamsError';
    this.code = JSONRPC_ERRORS.INVALID_PARAMS;
  }
}

class ResourceNotFoundError extends Error {
  constructor(uri) {
    super(`Resource not found: ${uri}`);
    this.name = 'ResourceNotFoundError';
    this.code = JSONRPC_ERRORS.RESOURCE_NOT_FOUND;
  }
}

function readDashboardHtml() {
  const customPath = process.env.ROTSCOPE_APP_HTML;
  const htmlPath = customPath && customPath.trim()
    ? customPath.trim()
    : path.join(__dirname, 'ui', 'dashboard.html');
  if (!fs.existsSync(htmlPath)) {
    return '<!DOCTYPE html><html lang="en"><body><p>Rotscope dashboard UI asset missing.</p></body></html>';
  }
  return fs.readFileSync(htmlPath, 'utf8');
}

export const MCP_RESOURCES = Object.freeze([
  {
    uri: DASHBOARD_RESOURCE_URI,
    name: 'rotscope-dashboard',
    title: 'Rotscope — Context Rot Dashboard',
    description:
      'Zero-dependency interactive Context Rot dashboard showing Signal Ratio %, duplicate file reads, tool output bloat, subagent token rollups, and lossless /compact plans.',
    mimeType: DASHBOARD_MIME_TYPE,
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
]);

const SERVER_INSTRUCTIONS =
  'Use rotscope to audit coding-agent context window health locally. Call open_rotscope_dashboard to launch the interactive Context Rot side-pane dashboard; call check_context_health to inspect Signal Ratio %, Zone (SMART/CAUTION/ROT/CRITICAL), duplicate file reads, and tool bloat; call get_compact_plan before context rot degrades code quality; call list_recent_sessions to compare recent sessions.';

export const MCP_TOOLS = Object.freeze([
  {
    name: 'open_rotscope_dashboard',
    title: 'Rotscope',
    description:
      'Open the interactive Rotscope Context Rot dashboard in the side pane (or inline) with fleet Signal Ratio %, waste breakdown, duplicate file reads, top bloating steps, subagent token rollups, and live /compact command generation.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'Optional session ID or prefix to focus in the forensic inspector.',
        },
        agent: {
          type: 'string',
          enum: ['all', 'claude', 'codex', 'gemini', 'antigravity'],
          description: 'Optional agent filter (default: server --agent or "all").',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          default: 20,
          description: 'Maximum number of recent sessions to include in the dashboard (default: 20, max: 100).',
        },
        dir: {
          type: 'string',
          description: 'Optional custom directory containing session transcripts.',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: 'Open Rotscope Context Rot Dashboard',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: {
      ui: {
        resourceUri: DASHBOARD_RESOURCE_URI,
        visibility: ['model', 'app'],
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Rotscope' },
          { type: 'global', title: 'Rotscope' },
        ],
      },
    },
  },
  {
    name: 'check_context_health',
    description:
      'Audit the active/latest coding-agent session (or a specific sessionId) and return Signal Ratio %, operational Zone (SMART/CAUTION/ROT/CRITICAL), Waste %, Duplicate File Reads, Top Bloating Steps, KV-Cache Hit %, and an immediate context-rot verdict.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'Optional session ID or prefix to inspect. Omit to audit the most recent session.',
        },
        agent: {
          type: 'string',
          enum: ['all', 'claude', 'codex', 'gemini', 'antigravity'],
          description: 'Optional agent filter (default: server --agent or "all").',
        },
        dir: {
          type: 'string',
          description: 'Optional custom directory containing session transcripts.',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: 'Check Context Window Health',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: {
      ui: {
        resourceUri: DASHBOARD_RESOURCE_URI,
        visibility: ['model', 'app'],
      },
    },
  },
  {
    name: 'list_recent_sessions',
    description:
      'List recent local coding-agent sessions across Claude Code, Codex CLI, Gemini CLI, and Antigravity with Signal Ratio %, Zone, Context Usage, KV-Cache Hit %, and Waste tokens.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          default: 10,
          description: 'Maximum number of recent sessions to list (default: 10, max: 100).',
        },
        agent: {
          type: 'string',
          enum: ['all', 'claude', 'codex', 'gemini', 'antigravity'],
          description: 'Optional agent filter: all | claude | codex | gemini | antigravity.',
        },
        dir: {
          type: 'string',
          description: 'Optional custom directory containing session transcripts.',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: 'List Recent Agent Sessions',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: {
      ui: {
        visibility: ['model', 'app'],
      },
    },
  },
  {
    name: 'get_compact_plan',
    description:
      'Generate a tailored compaction and context-hygiene plan (mode: auto | low | medium | high) with a ready-to-paste /compact command, touched files to preserve, and subagent offload advice.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['auto', 'low', 'medium', 'high'],
          default: 'auto',
          description: 'Compaction aggressiveness: auto (zone-driven), low, medium, or high.',
        },
        sessionId: {
          type: 'string',
          description: 'Optional session ID or prefix. Omit to target the most recent session.',
        },
        agent: {
          type: 'string',
          enum: ['all', 'claude', 'codex', 'gemini', 'antigravity'],
          description: 'Optional agent filter when resolving the target session.',
        },
        dir: {
          type: 'string',
          description: 'Optional custom directory containing session transcripts.',
        },
      },
      additionalProperties: false,
    },
    annotations: {
      title: 'Generate Lossless /compact Plan',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: {
      ui: {
        visibility: ['model', 'app'],
      },
    },
  },
]);

function zoneEmoji(zone) {
  if (zone === ZONES.SMART) return '🟢';
  if (zone === ZONES.CAUTION) return '🟡';
  if (zone === ZONES.ROT) return '🔴';
  if (zone === ZONES.CRITICAL) return '🚨';
  return '⚪';
}

function buildVerdictText(session) {
  const m = session.metrics || {};
  const zone = m.zone || ZONES.SMART;
  const sig = m.signalRatioPercent ?? 100;
  const waste = m.wastePercent ?? 0;
  const win = session.windowUsagePercent ?? 0;

  if (zone === ZONES.CRITICAL) {
    return `${zoneEmoji(zone)} CRITICAL (${sig}% signal, ${win}% window) — Severe context saturation. Run a HIGH /compact or hand off to a fresh session immediately.`;
  }
  if (zone === ZONES.ROT) {
    return `${zoneEmoji(zone)} ROT (${sig}% signal, ${waste}% waste) — Active context rot detected. Run /compact now before starting new edits.`;
  }
  if (zone === ZONES.CAUTION) {
    return `${zoneEmoji(zone)} CAUTION (${sig}% signal, ${win}% window) — Distractor noise is rising. Schedule a /compact at the next milestone.`;
  }
  return `${zoneEmoji(zone)} SMART (${sig}% signal, ${win}% window) — Context window is clean and operating at peak reasoning fidelity.`;
}

function resolveEffectiveScope(args, defaults) {
  const rawAgent = args.agent !== undefined ? args.agent : (defaults.defaultAgent || 'all');
  if (typeof rawAgent !== 'string') {
    throw new InvalidParamsError('Parameter "agent" must be a string.');
  }
  let agent;
  try {
    agent = normalizeAgentFilter(rawAgent);
  } catch (err) {
    throw new InvalidParamsError(err.message);
  }

  let dir = defaults.defaultDir || null;
  if (args.dir !== undefined) {
    if (typeof args.dir !== 'string' || !args.dir.trim()) {
      throw new InvalidParamsError('Parameter "dir" must be a non-empty string path.');
    }
    dir = args.dir.trim();
  }

  return { agent, dir, windowBudgetTokens: defaults.defaultBudget || null };
}

function resolveTargetSession(args, defaults) {
  const { agent, dir, windowBudgetTokens } = resolveEffectiveScope(args, defaults);

  if (args.sessionId !== undefined) {
    if (typeof args.sessionId !== 'string' || !args.sessionId.trim()) {
      throw new InvalidParamsError('Parameter "sessionId" must be a non-empty string.');
    }
    const found = findSessionByPrefix(args.sessionId.trim(), { agent, dir, windowBudgetTokens });
    return { session: found, requestedId: args.sessionId.trim(), agent, dir };
  }

  const latest = discoverSessions({ agent, dir, limit: 1, windowBudgetTokens });
  return { session: latest[0] || null, requestedId: null, agent, dir };
}

function serializeSessionForDashboard(session) {
  const m = session.metrics || {};
  return {
    id: session.id,
    shortId: session.shortId,
    agent: session.agent,
    model: session.model,
    title: session.title,
    updatedAt: session.updatedAt,
    currentContextTokens: session.currentContextTokens,
    peakContextTokens: session.peakContextTokens,
    windowBudgetTokens: session.windowBudgetTokens,
    windowUsagePercent: session.windowUsagePercent,
    turns: session.turns || {},
    metrics: {
      zone: m.zone,
      signalRatioPercent: m.signalRatioPercent,
      wastePercent: m.wastePercent,
      totalWasteTokens: m.totalWasteTokens,
      kvCacheHitPercent: m.kvCacheHitPercent,
      sessionCacheReadPercent: m.sessionCacheReadPercent,
      toolOutputBloatPercent: m.toolOutputBloatPercent,
      duplicateReadTokens: m.duplicateReadTokens,
      oversizedToolTokens: m.oversizedToolTokens,
      staleCompactionTokens: m.staleCompactionTokens,
    },
    duplicateReads: (session.duplicateReads || []).slice(0, 10).map((d) => ({
      basename: d.basename,
      path: d.path,
      reads: d.reads,
      wastedTokens: d.wastedTokens,
    })),
    topBloatingSteps: (session.topBloatingSteps || []).slice(0, 10).map((s) => ({
      step: s.step,
      deltaTokens: s.deltaTokens,
      percentOfContext: s.percentOfContext,
      label: s.label,
    })),
    subagents: {
      count: session.subagents?.count || 0,
      totalPeakTokens: session.subagents?.totalPeakTokens || 0,
      totalOutputTokens: session.subagents?.totalOutputTokens || 0,
      totalSteps: session.subagents?.totalSteps || 0,
      combinedContextTokens: session.subagents?.combinedContextTokens || 0,
      items: (session.subagents?.items || []).slice(0, 10).map((item) => ({
        id: item.id,
        shortId: item.shortId,
        model: item.model,
        title: item.title,
        currentContextTokens: item.currentContextTokens,
        peakContextTokens: item.peakContextTokens,
        outputTokens: item.outputTokens,
      })),
    },
    touchedFiles: (session.touchedFiles || []).slice(-20),
    advice: session.advice || null,
  };
}

function buildCompactPlanPayload(session, mode) {
  const advice = buildSessionAdvice(session, { mode });
  const m = session.metrics || {};
  const touchedFiles = Array.isArray(session.touchedFiles) ? session.touchedFiles : [];
  return {
    advice,
    payload: {
      sessionId: session.id,
      shortId: session.shortId,
      agent: session.agent,
      zone: m.zone,
      signalRatioPercent: m.signalRatioPercent,
      wastePercent: m.wastePercent,
      requestedMode: mode,
      effectiveSeverity: advice.severity,
      shouldCompactNow: advice.shouldCompactNow,
      summary: advice.summary,
      compactCommand: advice.compactPrompt,
      touchedFilesToPreserve: touchedFiles,
      preservedBasenames: advice.preservedFiles,
      subagentOffloadAdvice: advice.subagentOffloadAdvice,
      tips: advice.tips,
    },
  };
}

function executeOpenRotscopeDashboard(args, defaults) {
  const { agent, dir, windowBudgetTokens } = resolveEffectiveScope(args, defaults);

  let limit = 20;
  if (args.limit !== undefined) {
    const n = Number(args.limit);
    if (!Number.isFinite(n) || n < 1 || !Number.isInteger(n)) {
      throw new InvalidParamsError('Parameter "limit" must be a positive integer (1..100).');
    }
    limit = Math.min(100, n);
  }

  let requestedSessionId = null;
  if (args.sessionId !== undefined) {
    if (typeof args.sessionId !== 'string' || !args.sessionId.trim()) {
      throw new InvalidParamsError('Parameter "sessionId" must be a non-empty string.');
    }
    requestedSessionId = args.sessionId.trim();
  }

  const sessions = discoverSessions({ agent, dir, limit, windowBudgetTokens });
  let selected = null;
  if (requestedSessionId) {
    const prefix = requestedSessionId.toLowerCase();
    selected = sessions.find((s) => s.id.toLowerCase().startsWith(prefix))
      || findSessionByPrefix(requestedSessionId, { agent, dir, windowBudgetTokens });
    if (selected && !sessions.some((s) => s.id === selected.id)) {
      sessions.unshift(selected);
    }
  }
  if (!selected) {
    selected = sessions[0] || null;
  }

  const fleet = summarizeFleet(sessions);
  const serializedSessions = sessions.map(serializeSessionForDashboard);
  const selectedDetail = selected ? serializeSessionForDashboard(selected) : null;
  const compactPlan = selected ? buildCompactPlanPayload(selected, 'auto').payload : null;
  const generatedAt = new Date().toISOString();

  const structuredContent = {
    version: VERSION,
    generatedAt,
    activeAgent: agent,
    fleet,
    sessions: serializedSessions,
    selectedSessionId: selected?.id || null,
    selectedSession: selectedDetail,
    compactPlan,
  };

  if (!selected) {
    return {
      content: [
        {
          type: 'text',
          text: `⚪ **Rotscope Dashboard** — No local coding-agent transcripts found for filter \`${agent}\`.`,
        },
      ],
      structuredContent,
    };
  }

  const verdict = buildVerdictText(selected);
  const lines = [
    `## Rotscope Context Rot Dashboard (${sessions.length} scanned · Avg Signal ${fleet.avgSignalRatioPercent}% · ${formatCompactTokens(fleet.totalWasteTokens)} total waste)`,
    '',
    `- **Focused Session**: \`${selected.shortId}\` (\`${selected.agent}\` · \`${selected.model}\`) — ${verdict}`,
    `- **Context Load**: ${formatCompactTokens(selected.currentContextTokens)} / ${formatCompactTokens(selected.windowBudgetTokens)} (${selected.windowUsagePercent}%) · **KV-Cache Hit**: ${selected.metrics?.kvCacheHitPercent ?? 0}%`,
  ];
  if (compactPlan?.compactCommand) {
    lines.push(`- **Suggested Command**: \`${compactPlan.compactCommand}\``);
  }

  return {
    content: [{ type: 'text', text: lines.join('\n') }],
    structuredContent,
  };
}

function executeCheckContextHealth(args, defaults) {
  const { session, requestedId } = resolveTargetSession(args, defaults);

  if (!session) {
    if (requestedId) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Session not found matching "${requestedId}". Call list_recent_sessions to inspect available session IDs.`,
          },
        ],
      };
    }
    return {
      content: [
        {
          type: 'text',
          text: [
            '⚪ **IDLE** — No local coding-agent transcripts found in configured paths.',
            '',
            '```json',
            JSON.stringify({ zone: 'IDLE', signalRatioPercent: 100, wastePercent: 0, sessionId: null }, null, 2),
            '```',
          ].join('\n'),
        },
      ],
    };
  }

  const m = session.metrics || {};
  const verdict = buildVerdictText(session);
  const dupLines = session.duplicateReads?.length
    ? session.duplicateReads
        .slice(0, 5)
        .map(
          (d) =>
            `- \`${d.basename}\` — **${d.reads}x reads** (~${formatCompactTokens(d.wastedTokens)} wasted) · \`${d.path}\``,
        )
    : ['- None — no redundant overlapping file reads detected.'];

  const bloatLines = session.topBloatingSteps?.length
    ? session.topBloatingSteps
        .slice(0, 5)
        .map(
          (s) =>
            `- Step #${s.step}: **+${formatCompactTokens(s.deltaTokens)}** (${s.percentOfContext}% of window) — ${s.label}`,
        )
    : ['- None — no single tool step added >= 500 tokens.'];

  const payload = {
    sessionId: session.id,
    shortId: session.shortId,
    agent: session.agent,
    model: session.model,
    title: session.title,
    zone: m.zone,
    signalRatioPercent: m.signalRatioPercent,
    wastePercent: m.wastePercent,
    totalWasteTokens: m.totalWasteTokens,
    duplicateReadTokens: m.duplicateReadTokens,
    oversizedToolTokens: m.oversizedToolTokens,
    staleCompactionTokens: m.staleCompactionTokens,
    currentContextTokens: session.currentContextTokens,
    peakContextTokens: session.peakContextTokens,
    windowBudgetTokens: session.windowBudgetTokens,
    windowUsagePercent: session.windowUsagePercent,
    kvCacheHitPercent: m.kvCacheHitPercent,
    sessionCacheReadPercent: m.sessionCacheReadPercent,
    toolOutputBloatPercent: m.toolOutputBloatPercent,
    shouldCompactNow: Boolean(session.advice?.shouldCompactNow),
    turns: session.turns || {},
    duplicateReads: (session.duplicateReads || []).slice(0, 5).map((d) => ({
      file: d.basename,
      basename: d.basename,
      path: d.path,
      reads: d.reads,
      wastedTokens: d.wastedTokens,
    })),
    topBloatingSteps: (session.topBloatingSteps || []).slice(0, 5).map((s) => ({
      step: s.step,
      deltaTokens: s.deltaTokens,
      percentOfContext: s.percentOfContext,
      label: s.label,
    })),
    subagents: session.subagents || { count: 0, items: [] },
    touchedFiles: (session.touchedFiles || []).slice(-15),
    advice: session.advice || null,
  };

  const lines = [
    `## Context Health: ${verdict}`,
    '',
    `- **Session**: \`${session.shortId}\` (\`${session.id}\`) · **Agent**: \`${session.agent}\` · **Model**: \`${session.model}\``,
    `- **Signal Ratio**: **${m.signalRatioPercent}%** (**Zone**: \`${m.zone}\`) · **Waste**: **${m.wastePercent}%** (~${formatCompactTokens(m.totalWasteTokens)} tokens)`,
    `- **Context Load**: ${formatCompactTokens(session.currentContextTokens)} / ${formatCompactTokens(session.windowBudgetTokens)} (${session.windowUsagePercent}%) · Peak ${formatCompactTokens(session.peakContextTokens)}`,
    `- **KV-Cache Hit**: **${m.kvCacheHitPercent}%** latest turn (${m.sessionCacheReadPercent}% cumulative) · **Tool Bloat**: ${m.toolOutputBloatPercent}% of non-base`,
    '',
    '### Duplicate File Reads',
    ...dupLines,
    '',
    '### Top Bloating Steps',
    ...bloatLines,
  ];

  if (session.advice?.shouldCompactNow || m.zone === ZONES.CAUTION) {
    lines.push(
      '',
      '### Recommended Action',
      `- ${session.advice?.summary || 'Run /compact to prune stale tool output.'}`,
      `- Ready-to-run command: \`${session.advice?.compactPrompt}\``,
    );
  }

  lines.push('', '```json', JSON.stringify(payload, null, 2), '```');

  return {
    content: [{ type: 'text', text: lines.join('\n') }],
    structuredContent: payload,
  };
}

function executeListRecentSessions(args, defaults) {
  const { agent, dir, windowBudgetTokens } = resolveEffectiveScope(args, defaults);

  let limit = 10;
  if (args.limit !== undefined) {
    const n = Number(args.limit);
    if (!Number.isFinite(n) || n < 1 || !Number.isInteger(n)) {
      throw new InvalidParamsError('Parameter "limit" must be a positive integer (1..100).');
    }
    limit = Math.min(100, n);
  }

  const sessions = discoverSessions({ agent, dir, limit, windowBudgetTokens });
  const fleet = summarizeFleet(sessions);

  if (sessions.length === 0) {
    return {
      content: [
        {
          type: 'text',
          text: [
            'No coding-agent sessions found for the requested filter.',
            '',
            '```json',
            JSON.stringify({ fleet, sessions: [] }, null, 2),
            '```',
          ].join('\n'),
        },
      ],
    };
  }

  const tableRows = sessions.map((s) => {
    const m = s.metrics || {};
    const title = String(s.title || s.shortId).replace(/\|/g, '/').replace(/\s+/g, ' ').trim().slice(0, 44);
    const ctx = `${formatCompactTokens(s.currentContextTokens)}/${formatCompactTokens(s.windowBudgetTokens)} (${Math.round(s.windowUsagePercent)}%)`;
    return `| \`${s.shortId}\` | \`${s.agent}\` | ${zoneEmoji(m.zone)} \`${m.zone}\` | **${m.signalRatioPercent}%** | ${ctx} | ${m.kvCacheHitPercent}% | ${formatCompactTokens(m.totalWasteTokens)} | ${title} |`;
  });

  const compactItems = sessions.map((s) => ({
    id: s.id,
    shortId: s.shortId,
    agent: s.agent,
    model: s.model,
    zone: s.metrics?.zone,
    signalRatioPercent: s.metrics?.signalRatioPercent,
    wastePercent: s.metrics?.wastePercent,
    totalWasteTokens: s.metrics?.totalWasteTokens,
    currentContextTokens: s.currentContextTokens,
    windowBudgetTokens: s.windowBudgetTokens,
    windowUsagePercent: s.windowUsagePercent,
    kvCacheHitPercent: s.metrics?.kvCacheHitPercent,
    updatedAt: s.updatedAt,
    title: s.title,
  }));

  const lines = [
    `## Recent Agent Sessions (${sessions.length} scanned · Avg Signal ${fleet.avgSignalRatioPercent}% · ${formatCompactTokens(fleet.totalWasteTokens)} total waste)`,
    '',
    '| ID | Agent | Zone | Signal | Context | Cache | Waste | Title |',
    '| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
    ...tableRows,
    '',
    '```json',
    JSON.stringify({ fleet, sessions: compactItems }, null, 2),
    '```',
  ];

  return {
    content: [{ type: 'text', text: lines.join('\n') }],
    structuredContent: { fleet, sessions: compactItems },
  };
}

function executeGetCompactPlan(args, defaults) {
  let mode = 'auto';
  if (args.mode !== undefined) {
    if (typeof args.mode !== 'string') {
      throw new InvalidParamsError('Parameter "mode" must be one of: auto, low, medium, high.');
    }
    try {
      mode = normalizeCompactMode(args.mode);
    } catch (err) {
      throw new InvalidParamsError(err.message);
    }
  }

  const { session, requestedId } = resolveTargetSession(args, defaults);
  if (!session) {
    if (requestedId) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Session not found matching "${requestedId}". Call list_recent_sessions to inspect available session IDs.`,
          },
        ],
      };
    }
    return {
      content: [
        {
          type: 'text',
          text: 'No active coding-agent sessions found to generate a compaction plan.',
        },
      ],
    };
  }

  const { advice, payload: planPayload } = buildCompactPlanPayload(session, mode);
  const m = session.metrics || {};
  const touchedFiles = Array.isArray(session.touchedFiles) ? session.touchedFiles : [];

  const preservedDisplay = touchedFiles.length > 0
    ? touchedFiles.slice(-10).map((f) => `- \`${f}\``)
    : ['- *(No modified/read file paths recorded yet)*'];

  const lines = [
    `## Compaction & Hygiene Plan · ${zoneEmoji(m.zone)} \`${m.zone}\` (${m.signalRatioPercent}% signal)`,
    '',
    `- **Session**: \`${session.shortId}\` (\`${session.agent}\` · \`${session.model}\`)`,
    `- **Compaction Mode**: \`${mode}\` → **${advice.severity.toUpperCase()}** · **Compact Immediately**: **${advice.shouldCompactNow ? 'YES' : 'OPTIONAL'}**`,
    `- **Summary**: ${advice.summary}`,
    '',
    '### Ready-to-Paste `/compact` Command',
    '```text',
    advice.compactPrompt,
    '```',
    '',
    '### Touched Files to Preserve',
    ...preservedDisplay,
    '',
    '### Subagent Offload & Context Hygiene',
    `- **Subagent Offload**: ${advice.subagentOffloadAdvice}`,
    ...advice.tips
      .filter((t) => t.kind !== 'subagent_offload')
      .map((t) => `- ${t.message}`),
    '',
    '```json',
    JSON.stringify(planPayload, null, 2),
    '```',
  ];

  return {
    content: [{ type: 'text', text: lines.join('\n') }],
    structuredContent: planPayload,
  };
}

/**
 * Process a single parsed JSON-RPC 2.0 request/notification object.
 *
 * @param {unknown} msg
 * @param {{ defaultAgent?: string, defaultDir?: string|null }} defaults
 * @returns {Record<string, any>|null}
 */
export function handleJsonRpcMessage(msg, defaults = {}) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return {
      jsonrpc: '2.0',
      id: null,
      error: {
        code: JSONRPC_ERRORS.INVALID_REQUEST,
        message: 'Invalid JSON-RPC 2.0 request object.',
      },
    };
  }

  const req = /** @type {Record<string, any>} */ (msg);
  const hasId = Object.prototype.hasOwnProperty.call(req, 'id');
  const id = hasId ? req.id : null;

  if (req.jsonrpc !== '2.0' || typeof req.method !== 'string' || !req.method) {
    return {
      jsonrpc: '2.0',
      id,
      error: {
        code: JSONRPC_ERRORS.INVALID_REQUEST,
        message: 'Malformed JSON-RPC 2.0 envelope: expected jsonrpc="2.0" and string method.',
      },
    };
  }

  // Notifications have no `id` and must never emit a response frame.
  if (!hasId) {
    return null;
  }

  const { method, params } = req;

  if (params !== undefined && (params === null || typeof params !== 'object' || Array.isArray(params))) {
    return {
      jsonrpc: '2.0',
      id,
      error: {
        code: JSONRPC_ERRORS.INVALID_PARAMS,
        message: 'JSON-RPC "params" must be an object when provided.',
      },
    };
  }

  try {
    if (method === 'initialize') {
      const requestedVersion = typeof params?.protocolVersion === 'string'
        ? params.protocolVersion.trim()
        : '';
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
        ? requestedVersion
        : DEFAULT_PROTOCOL_VERSION;

      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: {
              listChanged: false,
            },
            resources: {
              subscribe: false,
              listChanged: false,
            },
          },
          serverInfo: {
            name: 'rotscope',
            version: VERSION,
          },
          instructions: SERVER_INSTRUCTIONS,
        },
      };
    }

    if (method === 'ping') {
      return {
        jsonrpc: '2.0',
        id,
        result: {},
      };
    }

    if (method === 'resources/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          resources: MCP_RESOURCES,
        },
      };
    }

    if (method === 'resources/read') {
      if (!params || typeof params.uri !== 'string' || !params.uri.trim()) {
        throw new InvalidParamsError('Missing required string parameter "uri" in resources/read.');
      }
      const uri = params.uri.trim();
      if (uri !== DASHBOARD_RESOURCE_URI) {
        throw new ResourceNotFoundError(uri);
      }
      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [
            {
              uri: DASHBOARD_RESOURCE_URI,
              mimeType: DASHBOARD_MIME_TYPE,
              text: readDashboardHtml(),
              _meta: {
                ui: {
                  prefersBorder: false,
                  csp: {
                    connectDomains: [],
                    resourceDomains: [],
                    frameDomains: [],
                    baseUriDomains: [],
                  },
                },
              },
            },
          ],
        },
      };
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: MCP_TOOLS,
        },
      };
    }

    if (method === 'tools/call') {
      if (!params || typeof params.name !== 'string' || !params.name.trim()) {
        throw new InvalidParamsError('Missing required string parameter "name" in tools/call.');
      }

      const rawArgs = params.arguments === undefined ? {} : params.arguments;
      if (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
        throw new InvalidParamsError('Tool "arguments" must be an object.');
      }

      const toolName = params.name.trim();
      let toolResult;
      if (toolName === 'open_rotscope_dashboard') {
        toolResult = executeOpenRotscopeDashboard(rawArgs, defaults);
      } else if (toolName === 'check_context_health') {
        toolResult = executeCheckContextHealth(rawArgs, defaults);
      } else if (toolName === 'list_recent_sessions') {
        toolResult = executeListRecentSessions(rawArgs, defaults);
      } else if (toolName === 'get_compact_plan') {
        toolResult = executeGetCompactPlan(rawArgs, defaults);
      } else {
        throw new InvalidParamsError(`Unknown tool "${toolName}".`);
      }

      return {
        jsonrpc: '2.0',
        id,
        result: toolResult,
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: {
        code: JSONRPC_ERRORS.METHOD_NOT_FOUND,
        message: `Method not found: ${method}`,
      },
    };
  } catch (err) {
    if (err instanceof InvalidParamsError) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: JSONRPC_ERRORS.INVALID_PARAMS,
          message: err.message,
        },
      };
    }

    if (err instanceof ResourceNotFoundError) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: JSONRPC_ERRORS.RESOURCE_NOT_FOUND,
          message: err.message,
        },
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: {
        code: JSONRPC_ERRORS.INTERNAL_ERROR,
        message: err?.message || 'Internal MCP server error',
      },
    };
  }
}

function serializeFrame(payloadObj, framing) {
  const json = JSON.stringify(payloadObj);
  if (framing === 'content-length') {
    const byteLen = Buffer.byteLength(json, 'utf8');
    return `Content-Length: ${byteLen}\r\n\r\n${json}`;
  }
  return `${json}\n`;
}

function findHeaderTerminator(buf) {
  const crlfIdx = buf.indexOf('\r\n\r\n');
  const lfIdx = buf.indexOf('\n\n');
  if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx <= lfIdx)) {
    return { index: crlfIdx, length: 4 };
  }
  if (lfIdx !== -1) {
    return { index: lfIdx, length: 2 };
  }
  return null;
}

/**
 * Start the zero-dependency stdio MCP server.
 * Transparently supports both newline-delimited JSON-RPC (MCP 2024-11-05 / 2025-03-26 stdio)
 * and LSP-style `Content-Length` framed JSON-RPC over stdin/stdout.
 *
 * @param {{
 *   stdin?: NodeJS.ReadableStream,
 *   stdout?: NodeJS.WritableStream,
 *   defaultAgent?: string,
 *   defaultDir?: string|null
 * }} [options={}]
 */
export function startMcpServer(options = {}) {
  const stdin = options.stdin || process.stdin;
  const stdout = options.stdout || process.stdout;
  const defaults = {
    defaultAgent: options.defaultAgent || 'all',
    defaultDir: options.defaultDir || null,
    defaultBudget: options.defaultBudget || null,
  };

  let buffer = Buffer.alloc(0);
  let lastFraming = 'ndjson';

  const emitPayload = (responsePayload, framing) => {
    if (!responsePayload) return;
    stdout.write(serializeFrame(responsePayload, framing));
  };

  const dispatchRawJson = (rawText, framing) => {
    lastFraming = framing;
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      emitPayload(
        {
          jsonrpc: '2.0',
          id: null,
          error: {
            code: JSONRPC_ERRORS.PARSE_ERROR,
            message: 'Parse error: invalid JSON payload.',
          },
        },
        framing,
      );
      return;
    }

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        emitPayload(
          {
            jsonrpc: '2.0',
            id: null,
            error: {
              code: JSONRPC_ERRORS.INVALID_REQUEST,
              message: 'Invalid empty JSON-RPC batch.',
            },
          },
          framing,
        );
        return;
      }
      const responses = parsed
        .map((item) => handleJsonRpcMessage(item, defaults))
        .filter((res) => res !== null);
      if (responses.length > 0) {
        emitPayload(responses, framing);
      }
      return;
    }

    const response = handleJsonRpcMessage(parsed, defaults);
    if (response) {
      emitPayload(response, framing);
    }
  };

  const drainBuffer = (flushRemainder = false) => {
    while (buffer.length > 0) {
      // Strip inter-frame CR/LF bytes
      let leading = 0;
      while (leading < buffer.length && (buffer[leading] === 0x0d || buffer[leading] === 0x0a)) {
        leading += 1;
      }
      if (leading > 0) {
        buffer = buffer.subarray(leading);
      }
      if (buffer.length === 0) break;

      const firstNl = buffer.indexOf(0x0a);
      if (firstNl === -1) {
        if (flushRemainder) {
          const tail = buffer.toString('utf8').trim();
          buffer = Buffer.alloc(0);
          if (tail) dispatchRawJson(tail, lastFraming);
        }
        break;
      }

      const firstLine = buffer.subarray(0, firstNl).toString('ascii').trim();
      const isHeaderFrame = /^[A-Za-z][A-Za-z0-9-]*:\s*.+$/.test(firstLine);

      if (isHeaderFrame) {
        const term = findHeaderTerminator(buffer);
        if (!term) break;

        const headerBlock = buffer.subarray(0, term.index).toString('ascii');
        const match = headerBlock.match(/(?:^|\r?\n)content-length\s*:\s*(\d+)\s*(?:\r?\n|$)/i);
        if (!match) {
          buffer = buffer.subarray(term.index + term.length);
          emitPayload(
            {
              jsonrpc: '2.0',
              id: null,
              error: {
                code: JSONRPC_ERRORS.INVALID_REQUEST,
                message: 'Missing Content-Length header in framed JSON-RPC message.',
              },
            },
            'content-length',
          );
          continue;
        }

        const contentLength = Number(match[1]);
        const bodyStart = term.index + term.length;
        const bodyEnd = bodyStart + contentLength;
        if (buffer.length < bodyEnd) {
          break;
        }

        const rawBody = buffer.subarray(bodyStart, bodyEnd).toString('utf8');
        buffer = buffer.subarray(bodyEnd);
        dispatchRawJson(rawBody, 'content-length');
        continue;
      }

      // Standard MCP newline-delimited JSON-RPC frame
      const rawLine = buffer.subarray(0, firstNl).toString('utf8').trim();
      buffer = buffer.subarray(firstNl + 1);
      if (!rawLine) continue;
      dispatchRawJson(rawLine, 'ndjson');
    }
  };

  const onData = (chunk) => {
    const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    buffer = buffer.length === 0 ? bufChunk : Buffer.concat([buffer, bufChunk]);
    drainBuffer(false);
  };

  const onEnd = () => {
    drainBuffer(true);
    cleanup();
  };

  const cleanup = () => {
    stdin.removeListener('data', onData);
    stdin.removeListener('end', onEnd);
  };

  stdin.on('data', onData);
  stdin.once('end', onEnd);
  if (typeof stdin.resume === 'function') {
    stdin.resume();
  }

  return { close: cleanup };
}
