import { AGENTS, VERSION, ZONES, formatCompactTokens } from '../core/model.mjs';

/**
 * Determine whether ANSI colors should be emitted.
 *
 * @param {boolean} [noColorFlag=false]
 * @returns {boolean}
 */
export function shouldUseColor(noColorFlag = false) {
  if (noColorFlag) return false;
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '') return false;
  if (process.env.NO_COLOR === '') return false; // Standard NO_COLOR presence check
  if (process.env.TERM === 'dumb') return false;
  return true;
}

/**
 * Determine whether ASCII-only output should be emitted (no Unicode box chars or emoji).
 *
 * @param {boolean} [asciiFlag=false]
 * @returns {boolean}
 */
export function shouldUseAscii(asciiFlag = false) {
  if (asciiFlag) return true;
  if (process.env.ROTSCOPE_ASCII === '1' || process.env.ROTSCOPE_ASCII === 'true') return true;
  if (process.env.TERM === 'dumb') return true;
  return false;
}

function getGlyphs(ascii = false) {
  if (ascii) {
    return {
      dash: '-',
      emDash: '-',
      dot: '|',
      ellipsis: '...',
      barFull: '#',
      barEmpty: '-',
      bullet: '-',
      check: '[OK]',
      arrow: '->',
      idleIcon: '[IDLE]',
      smartIcon: '[OK]',
      cautionIcon: '[WARN]',
      rotIcon: '[!]',
    };
  }
  return {
    dash: '─',
    emDash: '—',
    dot: '·',
    ellipsis: '…',
    barFull: '█',
    barEmpty: '░',
    bullet: '•',
    check: '✓',
    arrow: '→',
    idleIcon: '⚪',
    smartIcon: '🟢',
    cautionIcon: '🟡',
    rotIcon: '🔴',
  };
}

function createPalette(enabled) {
  const wrap = (open, close = '\x1b[0m') => (str) => (enabled ? `${open}${str}${close}` : String(str));
  return {
    enabled,
    bold: wrap('\x1b[1m'),
    dim: wrap('\x1b[2m'),
    cyan: wrap('\x1b[36m'),
    green: wrap('\x1b[32m'),
    yellow: wrap('\x1b[33m'),
    magenta: wrap('\x1b[35m'),
    red: wrap('\x1b[31m'),
    boldRed: wrap('\x1b[1m\x1b[31m'),
    boldGreen: wrap('\x1b[1m\x1b[32m'),
    boldYellow: wrap('\x1b[1m\x1b[33m'),
    boldCyan: wrap('\x1b[1m\x1b[36m'),
  };
}

function stripAnsi(str) {
  // eslint-disable-next-line no-control-regex
  return String(str).replace(/\x1b\[[0-9;]*m/g, '');
}

function padEndVisible(str, width) {
  const s = String(str);
  const vis = stripAnsi(s).length;
  return vis >= width ? s : `${s}${' '.repeat(width - vis)}`;
}

function padStartVisible(str, width) {
  const s = String(str);
  const vis = stripAnsi(s).length;
  return vis >= width ? s : `${' '.repeat(width - vis)}${s}`;
}

function truncateText(str, maxLen, ellipsis = '…') {
  const clean = String(str || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - ellipsis.length))}${ellipsis}`;
}

/**
 * Render a visual Signal Ratio bar (e.g. ██████░░ or ######--) colored by signal health.
 *
 * @param {number} signalPercent
 * @param {number} width
 * @param {ReturnType<typeof createPalette>} c
 * @param {boolean} [ascii=false]
 */
export function renderSignalBar(signalPercent, width, c, ascii = false) {
  const g = getGlyphs(ascii);
  const clamped = Math.max(0, Math.min(100, Math.round(Number(signalPercent) || 0)));
  const filledCount = Math.round((clamped / 100) * width);
  const emptyCount = Math.max(0, width - filledCount);

  const filledStr = g.barFull.repeat(filledCount);
  const emptyStr = g.barEmpty.repeat(emptyCount);

  let coloredFilled = filledStr;
  if (clamped >= 75) coloredFilled = c.green(filledStr);
  else if (clamped >= 55) coloredFilled = c.yellow(filledStr);
  else coloredFilled = c.red(filledStr);

  return `${coloredFilled}${c.dim(emptyStr)}`;
}

function renderZoneBadge(zone, c, padWidth = 8) {
  const raw = String(zone || ZONES.SMART).toUpperCase();
  const padded = raw.padEnd(padWidth);
  if (raw === ZONES.SMART) return c.green(padded);
  if (raw === ZONES.CAUTION) return c.yellow(padded);
  if (raw === ZONES.ROT) return c.magenta(padded);
  return c.boldRed(padded);
}

function formatShortAgent(agent) {
  if (agent === AGENTS.CLAUDE_CODE) return 'claude';
  if (agent === AGENTS.CODEX) return 'codex';
  if (agent === AGENTS.GEMINI_CLI) return 'gemini';
  if (agent === AGENTS.ANTIGRAVITY) return 'antigrav';
  return String(agent || 'unknown').slice(0, 8);
}

function formatStatusTokens(count) {
  return formatCompactTokens(count).replace(/\.00([KM])$/, '$1').replace(/\.0([KM])$/, '$1');
}

function formatCiGateLine(ciGate, c, g = getGlyphs(false)) {
  if (!ciGate) return '';
  if (ciGate.passed) {
    return `${c.boldGreen('CI GATE PASS')} ${c.dim(g.dot)} Observed waste ${ciGate.observedWastePercent}% <= ${ciGate.maxWastePercent}% threshold`;
  }
  const target = ciGate.offendingSessionId ? ` (session ${ciGate.offendingSessionId.slice(0, 8)})` : '';
  return `${c.boldRed('CI GATE FAIL')} ${c.dim(g.dot)} Observed waste ${ciGate.observedWastePercent}% > ${ciGate.maxWastePercent}% threshold${target}`;
}

/**
 * Render the multi-session overview table and fleet headline.
 *
 * @param {Array<Record<string, any>>} sessions
 * @param {Record<string, any>} fleet
 * @param {{ noColor?: boolean, ascii?: boolean, ciGate?: Record<string, any>|null }} [options={}]
 * @returns {string}
 */
export function renderOverview(sessions = [], fleet = {}, options = {}) {
  const ascii = shouldUseAscii(Boolean(options.ascii));
  const g = getGlyphs(ascii);
  const c = createPalette(shouldUseColor(Boolean(options.noColor)));
  const lines = [];

  lines.push(
    `${c.boldCyan('rotscope')} ${c.dim(`v${VERSION}`)} ${c.dim(`${g.emDash} See context rot before your agent does.`)}`,
  );

  const dupAndBloat = fleet.duplicateAndBloatTokens ?? fleet.totalWasteTokens ?? 0;
  lines.push(
    `Scanned ${c.bold(String(fleet.sessionCount || 0))} sessions ${g.dot} Avg Signal ${c.bold(`${fleet.avgSignalRatioPercent ?? 100}%`)} ${g.dot} ${c.bold(formatCompactTokens(dupAndBloat))} tokens wasted on duplicate reads & tool bloat`,
  );
  lines.push('');

  if (sessions.length === 0) {
    lines.push(
      c.dim(
        'No agent transcripts found in default paths (~/.claude/projects, ~/.codex/sessions, ~/.gemini/tmp, ~/.gemini/antigravity/brain).',
      ),
    );
    lines.push(c.dim('Pass --dir <path> to analyze transcripts in a custom directory.'));
    if (options.ciGate) {
      lines.push('');
      lines.push(formatCiGateLine(options.ciGate, c, g));
    }
    return lines.join('\n');
  }

  const header = [
    padEndVisible(c.dim('ID'), 9),
    padEndVisible(c.dim('AGENT'), 9),
    padEndVisible(c.dim('ZONE'), 9),
    padEndVisible(c.dim('SIGNAL'), 14),
    padEndVisible(c.dim('CONTEXT'), 20),
    padStartVisible(c.dim('CACHE'), 6),
    padStartVisible(c.dim('WASTE'), 7),
    c.dim('TITLE'),
  ].join(' ');
  lines.push(header);
  lines.push(c.dim(g.dash.repeat(104)));

  for (const s of sessions) {
    const sig = s.metrics?.signalRatioPercent ?? 100;
    const zone = s.metrics?.zone || ZONES.SMART;
    const bar = renderSignalBar(sig, 8, c, ascii);
    const sigCell = `${bar} ${String(`${sig}%`).padStart(4)}`;

    const ctxStr = `${formatCompactTokens(s.currentContextTokens)}/${formatCompactTokens(s.windowBudgetTokens)} (${Math.round(s.windowUsagePercent)}%)`;
    const cacheStr = `${s.metrics?.kvCacheHitPercent ?? 0}%`;
    const wasteTokens = s.metrics?.totalWasteTokens || 0;
    const wasteStr = wasteTokens > 0 ? formatCompactTokens(wasteTokens) : '0';
    const coloredWaste = wasteTokens >= 10_000 ? c.yellow(wasteStr) : (wasteTokens > 0 ? wasteStr : c.dim('0'));

    const row = [
      padEndVisible(c.cyan(s.shortId), 9),
      padEndVisible(formatShortAgent(s.agent), 9),
      padEndVisible(renderZoneBadge(zone, c, 8), 9),
      padEndVisible(sigCell, 14),
      padEndVisible(ctxStr, 20),
      padStartVisible(cacheStr, 6),
      padStartVisible(coloredWaste, 7),
      truncateText(s.title, 30, g.ellipsis),
    ].join(' ');
    lines.push(row);
  }

  lines.push('');
  const inspectId = fleet.worstSessionId ? fleet.worstSessionId.slice(0, 8) : sessions[0].shortId;
  lines.push(c.dim(`Inspect a session: rotscope session ${inspectId}`));

  if (options.ciGate) {
    lines.push(formatCiGateLine(options.ciGate, c, g));
  }

  return lines.join('\n');
}

/**
 * Render the deep-dive forensic report for a single session.
 *
 * @param {Record<string, any>} session
 * @param {{ noColor?: boolean, ascii?: boolean, ciGate?: Record<string, any>|null }} [options={}]
 * @returns {string}
 */
export function renderSessionDetail(session, options = {}) {
  const ascii = shouldUseAscii(Boolean(options.ascii));
  const g = getGlyphs(ascii);
  const c = createPalette(shouldUseColor(Boolean(options.noColor)));
  const m = session.metrics || {};
  const b = m.breakdown || {};
  const lines = [];

  lines.push(`${c.boldCyan('rotscope')} ${c.dim(`v${VERSION}`)} ${g.dot} ${c.bold('Session Forensics')}`);
  lines.push(c.dim(g.dash.repeat(88)));
  lines.push(`${c.dim('Title:')}    ${c.bold(session.title)}`);
  lines.push(`${c.dim('Session:')}  ${c.cyan(session.id)} ${c.dim(`(${session.agent} ${g.dot} ${session.model})`)}`);
  if (session.updatedAt) {
    lines.push(`${c.dim('Updated:')}  ${session.updatedAt}`);
  }
  if (session.sourcePath) {
    lines.push(`${c.dim('Source:')}   ${c.dim(session.sourcePath)}`);
  }
  lines.push('');

  // Signal & Zone Scorecard
  const bar = renderSignalBar(m.signalRatioPercent, 16, c, ascii);
  const badge = renderZoneBadge(m.zone, c, m.zone?.length || 5);
  lines.push(
    `${c.bold('Signal Ratio:')}  ${bar}  ${c.bold(`${m.signalRatioPercent}% signal`)} ${c.dim(`(${m.wastePercent}% waste)`)}  [${badge}]`,
  );
  lines.push(
    `${c.bold('Context Load:')}  ${formatCompactTokens(session.currentContextTokens)} / ${formatCompactTokens(session.windowBudgetTokens)} (${session.windowUsagePercent}%) ${c.dim(`${g.dot} Peak ${formatCompactTokens(session.peakContextTokens)}`)}`,
  );
  lines.push(
    `${c.bold('KV-Cache Hit:')}  ${m.kvCacheHitPercent}% latest turn ${c.dim(`(${m.sessionCacheReadPercent}% cumulative)`)} ${g.dot} ${c.bold('Tool Bloat:')} ${m.toolOutputBloatPercent}% of non-base`,
  );
  lines.push(
    `${c.bold('Activity:')}      ${session.turns.userTurns} user turns ${g.dot} ${session.turns.assistantSteps} assistant steps ${g.dot} ${session.turns.toolCalls} tool calls ${g.dot} ${session.turns.compactions} compactions`,
  );
  lines.push('');

  // Waste & Composition Breakdown
  lines.push(c.bold('Token Waste & Context Composition'));
  lines.push(
    `  Waste Total:     ${c.bold(formatCompactTokens(m.totalWasteTokens))} (${formatCompactTokens(m.duplicateReadTokens)} duplicate reads ${g.dot} ${formatCompactTokens(m.oversizedToolTokens)} oversized tool output ${g.dot} ${formatCompactTokens(m.staleCompactionTokens)} stale churn)`,
  );
  lines.push(
    `  Active Context:  ${formatCompactTokens(b.basePrefixTokens)} base prefix ${g.dot} ${formatCompactTokens(b.fileReadTokens)} file reads ${g.dot} ${formatCompactTokens(b.commandOutputTokens)} cmd/search ${g.dot} ${formatCompactTokens(b.subagentTokens)} subagent ${g.dot} ${formatCompactTokens(b.dialogueTokens)} dialogue`,
  );
  lines.push('');

  // Duplicate File Reads
  lines.push(c.bold('Duplicate File Reads'));
  if (!session.duplicateReads || session.duplicateReads.length === 0) {
    lines.push(`  ${c.green(g.check)} None detected ${g.emDash} every file in the active segment was read cleanly.`);
  } else {
    for (const dup of session.duplicateReads) {
      const readsTag = c.yellow(`${dup.reads}x reads`);
      const wasteTag = c.red(`~${formatCompactTokens(dup.wastedTokens)} wasted`);
      lines.push(`  ${g.bullet} ${padEndVisible(dup.basename, 28)} ${padEndVisible(readsTag, 11)} ${padEndVisible(wasteTag, 16)} ${c.dim(truncateText(dup.path, 42, g.ellipsis))}`);
    }
  }
  lines.push('');

  // Top Bloating Steps
  lines.push(c.bold('Top Bloating Steps'));
  if (!session.topBloatingSteps || session.topBloatingSteps.length === 0) {
    lines.push(`  ${c.dim('No steps added >= 500 tokens to active context.')}`);
  } else {
    for (const st of session.topBloatingSteps) {
      const stepLabel = c.dim(`#${String(st.step).padEnd(3)}`);
      const deltaTag = st.excessTokens > 0
        ? c.yellow(`+${formatCompactTokens(st.deltaTokens)}`)
        : `+${formatCompactTokens(st.deltaTokens)}`;
      lines.push(
        `  ${stepLabel} ${padEndVisible(deltaTag, 9)} ${padEndVisible(c.dim(`(${st.percentOfContext}%)`), 8)} ${truncateText(st.label, 58, g.ellipsis)}`,
      );
    }
  }
  lines.push('');

  // Subagent Rollup
  if (session.subagents && session.subagents.count > 0) {
    lines.push(
      `${c.bold('Subagent Token Rollup')} ${c.dim(`(${session.subagents.count} spawned ${g.dot} ${formatCompactTokens(session.subagents.totalPeakTokens)} combined peak ${g.dot} ${formatCompactTokens(session.subagents.totalOutputTokens)} output)`)}`,
    );
    for (const sub of session.subagents.items.slice(0, 8)) {
      lines.push(
        `  ${g.bullet} ${c.cyan(sub.shortId)}  ${padEndVisible(truncateText(sub.role, 26, g.ellipsis), 28)} ${padEndVisible(`${sub.steps} steps`, 10)} peak ${formatCompactTokens(sub.peakContextTokens)}`,
      );
    }
    lines.push('');
  }

  // Advisor
  if (session.advice) {
    const sev = session.advice.severity.toUpperCase();
    const sevBadge = sev === 'HIGH' ? c.boldRed(sev) : (sev === 'MEDIUM' ? c.boldYellow(sev) : c.boldGreen(sev));
    const sanitizeText = (text) => (ascii ? String(text).replace(/[—–]/g, '-').replace(/·/g, '|').replace(/→/g, '->') : String(text));
    lines.push(`${c.bold('Advisor')} ${c.dim(g.dot)} Recommended Compaction: ${sevBadge}`);
    lines.push(`  ${sanitizeText(session.advice.summary)}`);
    for (const tip of session.advice.tips || []) {
      lines.push(`  ${g.bullet} ${sanitizeText(tip.message)}`);
    }
    lines.push('');
    lines.push(`  ${c.dim('Suggested command:')}`);
    lines.push(`  ${c.cyan(sanitizeText(session.advice.compactPrompt))}`);
  }

  if (options.ciGate) {
    lines.push('');
    lines.push(formatCiGateLine(options.ciGate, c, g));
  }

  return lines.join('\n');
}

/**
 * Render a crisp single-line status badge for Claude Code `statusLine`, tmux, or shell prompts.
 *
 * Examples:
 * - `🟢 SMART 82% sig · 34K/200K · 94% cache`
 * - `🔴 ROT 29% sig · 3 dup reads · 24K waste → /compact`
 * - ASCII (`--ascii` / `TERM=dumb`): `[OK] SMART 82% sig | 34K/200K | 94% cache`
 *
 * @param {Record<string, any>|null} session
 * @param {{ noColor?: boolean, ascii?: boolean }} [options={}]
 * @returns {string}
 */
export function renderStatusline(session, options = {}) {
  const ascii = shouldUseAscii(Boolean(options.ascii));
  const g = getGlyphs(ascii);
  const c = createPalette(shouldUseColor(Boolean(options.noColor)));
  const sep = ` ${c.dim(g.dot)} `;

  if (!session) {
    return ascii
      ? `${g.idleIcon} ${c.dim('no active session')}`
      : `${g.idleIcon} ${c.dim('IDLE · no active session')}`;
  }

  const m = session.metrics || {};
  const zone = String(m.zone || ZONES.SMART).toUpperCase();
  const sig = Number(m.signalRatioPercent ?? 100);
  const kvHit = Number(m.kvCacheHitPercent ?? 0);
  const wasteTokens = Number(m.totalWasteTokens || 0);
  const ctxCompact = `${formatStatusTokens(session.currentContextTokens)}/${formatStatusTokens(session.windowBudgetTokens)}`;
  const dupReadsCount = Array.isArray(session.duplicateReads)
    ? session.duplicateReads.reduce((sum, d) => sum + (Number(d.reads) || 0), 0)
    : 0;

  if (zone === ZONES.SMART) {
    return [
      `${g.smartIcon} ${c.boldGreen(`SMART ${sig}% sig`)}`,
      ctxCompact,
      `${kvHit}% cache`,
    ].join(sep);
  }

  if (zone === ZONES.CAUTION) {
    const parts = [`${g.cautionIcon} ${c.boldYellow(`CAUTION ${sig}% sig`)}`, ctxCompact];
    if (dupReadsCount > 0) {
      parts.push(`${dupReadsCount} dup reads`);
    }
    if (wasteTokens > 0) {
      parts.push(c.yellow(`${formatStatusTokens(wasteTokens)} waste`));
    } else {
      parts.push(`${kvHit}% cache`);
    }
    return parts.join(sep);
  }

  // ROT or CRITICAL
  const badgeText = `${zone} ${sig}% sig`;
  const coloredBadge = zone === ZONES.ROT ? c.boldRed(badgeText) : c.boldRed(badgeText);
  const parts = [`${g.rotIcon} ${coloredBadge}`];
  if (dupReadsCount > 0) {
    parts.push(c.yellow(`${dupReadsCount} dup reads`));
  } else {
    parts.push(ctxCompact);
  }
  parts.push(`${c.red(`${formatStatusTokens(wasteTokens)} waste`)} ${c.cyan(`${g.arrow} /compact`)}`);
  return parts.join(sep);
}
