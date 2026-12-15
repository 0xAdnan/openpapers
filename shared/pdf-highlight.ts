import type { LocatePassageSpan, LocatePassageSpanRole } from './research.ts';

export interface HighlightRect {
  x: number;
  y: number;
  w: number;
  h: number;
  spanIndex: number;
  role: LocatePassageSpanRole;
  label?: string;
}

export interface PdfTextItemLike {
  str: string;
  transform: number[];
  width: number;
  height: number;
}

const MATCH_STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'with', 'this', 'from', 'are', 'was', 'were',
  'have', 'has', 'had', 'not', 'but', 'our', 'can', 'into', 'also', 'their',
  'these', 'those', 'which', 'where', 'when', 'than', 'then', 'such', 'using',
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/(\p{L})-\s+(?=\p{L})/gu, '$1')
    .split(/[^a-z0-9]+/)
    .filter(t => t.length >= 3 && !MATCH_STOPWORDS.has(t));
}

function mergeLineRects(rects: HighlightRect[]): HighlightRect[] {
  if (!rects.length) return [];
  const sorted = [...rects].sort((a, b) => a.spanIndex - b.spanIndex || Math.round(a.y / 6) - Math.round(b.y / 6) || a.x - b.x);
  const merged: HighlightRect[] = [];
  for (const r of sorted) {
    const prev = merged.at(-1);
    if (
      prev &&
      prev.spanIndex === r.spanIndex &&
      Math.abs(prev.y - r.y) <= Math.max(prev.h, r.h) * 0.55 &&
      r.x <= prev.x + prev.w + 14 &&
      r.x >= prev.x - 6
    ) {
      const right = Math.max(prev.x + prev.w, r.x + r.w);
      const bottom = Math.max(prev.y + prev.h, r.y + r.h);
      prev.x = Math.min(prev.x, r.x);
      prev.y = Math.min(prev.y, r.y);
      prev.w = right - prev.x;
      prev.h = bottom - prev.y;
    } else {
      merged.push({ ...r });
    }
  }
  return merged;
}

function findBestIndicesForSpan(
  itemTokens: string[][],
  quote: string,
  terms: string[],
  role: LocatePassageSpanRole,
  excludedIndices: Set<number>,
): number[] {
  const quoteTokens = new Set(tokenize(quote));
  const termTokens = new Set(terms.map(t => t.toLowerCase()).filter(t => t.length >= 3));
  const targetTokens = quoteTokens.size >= 2 ? quoteTokens : termTokens;
  if (!targetTokens.size) return [];

  const isCompactSpan = role === 'footnote' || role === 'caveat';
  const minSeen = targetTokens.size <= 2 ? Math.max(1, targetTokens.size) : isCompactSpan ? 2 : 3;
  const minScore = isCompactSpan ? 4.5 : 7;
  const maxSpan = Math.min(itemTokens.length, isCompactSpan ? 20 : 32);

  let bestStart = -1;
  let bestEnd = -1;
  let bestScore = 0;

  for (let start = 0; start < itemTokens.length; start++) {
    if (excludedIndices.has(start)) continue;
    if (!itemTokens[start].some(t => targetTokens.has(t))) continue;
    const seen = new Set<string>();
    let hits = 0;
    let totalWords = 0;
    let lastHitIdx = start;
    for (let end = start; end < Math.min(itemTokens.length, start + maxSpan); end++) {
      if (excludedIndices.has(end)) break;
      const toks = itemTokens[end];
      totalWords += Math.max(1, toks.length);
      let itemMatched = false;
      for (const t of toks) {
        if (targetTokens.has(t)) {
          seen.add(t);
          hits++;
          itemMatched = true;
        }
      }
      if (itemMatched) lastHitIdx = end;
      if (seen.size >= minSeen) {
        const coverage = seen.size / Math.min(targetTokens.size, 22);
        const density = hits / Math.max(1, totalWords);
        const score = seen.size * 2.2 + coverage * 12 + density * 6;
        if (score > bestScore) {
          bestScore = score;
          bestStart = start;
          bestEnd = lastHitIdx;
        }
      }
    }
  }

  const chosen: number[] = [];
  if (bestStart >= 0 && bestEnd >= bestStart && bestScore >= minScore) {
    for (let i = bestStart; i <= bestEnd; i++) chosen.push(i);
    return chosen;
  }

  // Fallback for primary span only: highlight items containing the key query terms
  if (role === 'primary') {
    for (let i = 0; i < itemTokens.length; i++) {
      if (!excludedIndices.has(i) && itemTokens[i].some(t => targetTokens.has(t))) {
        chosen.push(i);
      }
    }
  }
  return chosen;
}

export function computeMultiSpanHighlightRects(
  rawItems: unknown[],
  viewport: { scale: number; transformItem: (itemTransform: number[]) => number[] },
  spans: LocatePassageSpan[],
): HighlightRect[] {
  const items = rawItems.filter(
    (item): item is PdfTextItemLike =>
      Boolean(
        item &&
        typeof item === 'object' &&
        'str' in item &&
        typeof (item as PdfTextItemLike).str === 'string' &&
        (item as PdfTextItemLike).str.trim().length > 0 &&
        Array.isArray((item as PdfTextItemLike).transform),
      ),
  );
  if (!items.length || !spans.length) return [];

  const itemTokens = items.map(it => tokenize(it.str));
  const usedIndices = new Set<number>();
  const allRects: HighlightRect[] = [];

  for (let spanIndex = 0; spanIndex < spans.length; spanIndex++) {
    const span = spans[spanIndex];
    const chosenIndices = findBestIndicesForSpan(
      itemTokens,
      span.quote,
      span.terms,
      span.role,
      usedIndices,
    );
    if (!chosenIndices.length) continue;

    const spanRects: HighlightRect[] = [];
    for (const idx of chosenIndices) {
      usedIndices.add(idx);
      const item = items[idx];
      const tx = viewport.transformItem(item.transform);
      const fontHeight = Math.hypot(tx[2], tx[3]) || (item.height * viewport.scale) || 11;
      const w = Math.max(6, item.width * viewport.scale);
      const h = Math.max(10, fontHeight * 1.18);
      spanRects.push({
        x: tx[4] - 2,
        y: tx[5] - fontHeight * 0.9,
        w: w + 4,
        h,
        spanIndex,
        role: span.role,
        label: span.label,
      });
    }
    allRects.push(...mergeLineRects(spanRects));
  }

  return allRects;
}
