import { BLOAT_THRESHOLDS, unquoteString } from './model.mjs';

/**
 * Normalize file paths across POSIX and Windows so repeated reads of the same file
 * are reliably matched regardless of slash direction or drive-letter casing.
 *
 * @param {unknown} rawPath
 * @returns {string}
 */
export function normalizeFilePath(rawPath) {
  const unquoted = unquoteString(rawPath);
  if (!unquoted) return '';

  let p = unquoted.replace(/\\/g, '/').trim();
  if (!p) return '';

  // Normalize Windows drive letter to lowercase (e.g. C:/repo -> c:/repo)
  if (/^[A-Za-z]:\//.test(p)) {
    p = `${p[0].toLowerCase()}${p.slice(1)}`;
  }

  // Collapse redundant slashes (preserving leading // for UNC if present)
  const isUnc = p.startsWith('//');
  p = p.replace(/\/+/g, '/');
  if (isUnc && !p.startsWith('//')) {
    p = `/${p}`;
  }

  // Strip leading ./ segments and mid-path /./ segments
  while (p.startsWith('./')) {
    p = p.slice(2);
  }
  p = p.replace(/\/\.\//g, '/');

  // Remove trailing slash unless root
  if (p.length > 1 && p.endsWith('/') && !/^[a-z]:\/$/.test(p)) {
    p = p.slice(0, -1);
  }

  return p;
}

/**
 * Extract the trailing filename from any POSIX or Windows path.
 *
 * @param {string} filePath
 * @returns {string}
 */
export function extractBasename(filePath) {
  const norm = normalizeFilePath(filePath);
  if (!norm) return '';
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function parsePositiveLine(val, fallback) {
  const n = Number(unquoteString(val));
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function rangesOverlap(a, b) {
  return a.start <= b.end && b.start <= a.end;
}

/**
 * Detect duplicate file reads across a session or active context segment.
 *
 * Two reads of the same normalized path are flagged as redundant when they read
 * the whole file or overlapping line ranges (strictly disjoint paginated slices
 * like lines 1-400 followed by 401-800 are not penalized as duplicates).
 *
 * @param {Array<{
 *   path: string,
 *   startLine?: number|string|null,
 *   endLine?: number|string|null,
 *   estimatedTokens?: number,
 *   tokens?: number,
 *   step?: number
 * }>} readRecords
 * @param {{ floorTokensPerRead?: number, maxItems?: number }} [options={}]
 */
export function detectDuplicateReads(readRecords = [], options = {}) {
  const floorTokens = Number.isFinite(options.floorTokensPerRead)
    ? Math.max(0, Number(options.floorTokensPerRead))
    : BLOAT_THRESHOLDS.defaultDuplicateFloorTokens;
  const maxItems = Number(options.maxItems) > 0 ? Number(options.maxItems) : 10;

  /** @type {Map<string, Array<{ start: number, end: number, tokens: number, step: number|null }>>} */
  const byPath = new Map();

  for (const rec of readRecords) {
    if (!rec || !rec.path) continue;
    const normPath = normalizeFilePath(rec.path);
    if (!normPath) continue;

    const start = parsePositiveLine(rec.startLine, 1);
    const end = parsePositiveLine(rec.endLine, Number.POSITIVE_INFINITY);
    const normalizedRange = end >= start ? { start, end } : { start, end: Number.POSITIVE_INFINITY };
    const tokens = Math.max(0, Number(rec.estimatedTokens ?? rec.tokens) || 0);

    const list = byPath.get(normPath) || [];
    list.push({
      start: normalizedRange.start,
      end: normalizedRange.end,
      tokens,
      step: typeof rec.step === 'number' ? rec.step : null,
    });
    byPath.set(normPath, list);
  }

  const duplicates = [];
  let totalRedundantReads = 0;
  let totalWastedTokens = 0;

  for (const [normPath, reads] of byPath.entries()) {
    if (reads.length < 2) continue;

    const seenRanges = [];
    let redundantReads = 0;
    let explicitRedundantTokens = 0;
    const knownTokenSamples = reads.filter((r) => r.tokens > 0).map((r) => r.tokens);
    const avgKnownTokens = knownTokenSamples.length > 0
      ? knownTokenSamples.reduce((acc, v) => acc + v, 0) / knownTokenSamples.length
      : 0;

    for (const r of reads) {
      const overlapsPrior = seenRanges.some((prior) => rangesOverlap(prior, r));
      if (overlapsPrior) {
        redundantReads += 1;
        const est = r.tokens > 0 ? r.tokens : (avgKnownTokens > 0 ? avgKnownTokens : floorTokens);
        explicitRedundantTokens += est;
      }
      seenRanges.push({ start: r.start, end: r.end });
    }

    if (redundantReads === 0) continue;

    const wastedTokens = Math.max(
      redundantReads * floorTokens,
      Math.round(explicitRedundantTokens),
    );

    totalRedundantReads += redundantReads;
    totalWastedTokens += wastedTokens;

    duplicates.push({
      path: normPath,
      basename: extractBasename(normPath),
      reads: reads.length,
      redundantReads,
      wastedTokens,
    });
  }

  duplicates.sort((a, b) => b.wastedTokens - a.wastedTokens || b.reads - a.reads || a.path.localeCompare(b.path));

  return {
    items: duplicates.slice(0, maxItems),
    allItems: duplicates,
    totalDuplicateFiles: duplicates.length,
    totalRedundantReads,
    totalWastedTokens,
  };
}
