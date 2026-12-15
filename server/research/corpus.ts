import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Paper } from '../../shared/types.ts';
import type { ProviderId } from '../../shared/providers.ts';
import type { LocatePassageSpan, ResearchPaper } from '../../shared/research.ts';
import { discoverBenchmarks } from '../../shared/benchmark-discovery.ts';
import { normalizeText } from '../../shared/fuzzy.ts';
import { downloadPdf, pdfUrl } from '../pdf-download.ts';
import { pdfText } from '../pdf-references.ts';
import type { PaperService } from '../service.ts';
import type { SemanticService } from '../semantic-service.ts';

export interface TopicManifest {
  topicId: string;
  topic: string;
  provider: ProviderId;
  builtAt: string;
  papers: ResearchPaper[];
}

export interface PaperPage {
  page: number;
  text: string;
}

export function topicSlug(topic: string, provider: ProviderId, seedPaperIds: string[] = []): string {
  const norm = normalizeText(topic).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 42) || 'topic';
  const hash = createHash('sha256')
    .update(`${provider}:${normalizeText(topic)}:${[...seedPaperIds].sort().join(',')}`)
    .digest('hex')
    .slice(0, 10);
  return `${norm}-${hash}`;
}

export function safeFileId(paperId: string): string {
  return paperId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
}

function paperBenchmarks(paper: Paper): string[] {
  const found = [
    ...discoverBenchmarks({ kind: 'title', text: paper.title, url: paper.url }),
    ...discoverBenchmarks({ kind: 'abstract', text: paper.abstract, url: paper.url }),
  ];
  return [...new Set(found.map(item => item.name.trim()).filter(Boolean))].slice(0, 12);
}

export function selectBalancedPapers(
  candidates: Paper[],
  limit: number,
  seedIds: string[] = [],
  neighborIds: Set<string> = new Set(),
): ResearchPaper[] {
  const unique = new Map<string, Paper>();
  for (const paper of candidates) {
    if (!paper.id || !paper.title.trim()) continue;
    if (!unique.has(paper.id)) unique.set(paper.id, paper);
  }
  const all = [...unique.values()];
  if (!all.length) return [];

  const chosen = new Map<string, ResearchPaper>();
  const add = (paper: Paper, role: ResearchPaper['role']) => {
    if (chosen.has(paper.id) || chosen.size >= limit) return;
    chosen.set(paper.id, {
      ...paper,
      role,
      pdfIndexed: false,
      pdfPages: 0,
      benchmarks: paperBenchmarks(paper),
    });
  };

  // 1. Explicit seed papers first (e.g. opened from a Paper Graph)
  for (const id of seedIds) {
    const p = unique.get(id);
    if (p) add(p, 'anchor');
  }

  // 2. Top relevance papers with abstracts
  const withAbstract = all.filter(p => p.abstract.trim().length >= 40);
  const pool = withAbstract.length >= Math.min(4, limit) ? withAbstract : all;
  for (const p of pool.slice(0, Math.max(3, Math.ceil(limit * 0.4)))) {
    add(p, chosen.size < 2 ? 'anchor' : 'relevant');
  }

  // 3. High-citation anchors
  const byCitations = [...pool].sort((a, b) => b.citations - a.citations || a.id.localeCompare(b.id));
  for (const p of byCitations.slice(0, Math.max(2, Math.ceil(limit * 0.25)))) {
    add(p, 'anchor');
  }

  // 4. Recent work (last 3 years)
  const currentYear = new Date().getUTCFullYear();
  const recent = [...pool]
    .filter(p => p.year !== null && p.year >= currentYear - 3)
    .sort((a, b) => (b.year ?? 0) - (a.year ?? 0) || b.citations - a.citations);
  for (const p of recent.slice(0, Math.max(2, Math.ceil(limit * 0.2)))) {
    add(p, 'recent');
  }

  // 5. Citation-neighborhood bridges & remaining top results
  const citationBridges = all.filter(p => neighborIds.has(p.id) && !chosen.has(p.id))
    .sort((a, b) => b.citations - a.citations);
  for (const p of citationBridges) add(p, 'citation');
  for (const p of pool) add(p, 'relevant');
  for (const p of all) add(p, 'relevant');

  return [...chosen.values()];
}

export async function gatherTopicPapers(input: {
  topic: string;
  provider: ProviderId;
  paperLimit: number;
  seedPaperIds?: string[];
  service: PaperService;
  semanticService: SemanticService;
  signal: AbortSignal;
}): Promise<ResearchPaper[]> {
  const { topic, provider, paperLimit, seedPaperIds = [], service, semanticService, signal } = input;
  const activeService = provider === 'semantic-scholar' ? semanticService : service;

  const collected: Paper[] = [];
  const neighborIds = new Set<string>();

  // Fetch explicit seed papers if supplied
  if (seedPaperIds.length) {
    const seedResults = await Promise.allSettled(
      seedPaperIds.slice(0, 3).map(id => activeService.paper(id, signal)),
    );
    for (const res of seedResults) {
      if (res.status === 'fulfilled') collected.push(res.value.paper);
    }
  }

  // Primary topic search
  const searchRes = await activeService.search(topic, 1, signal);
  collected.push(...searchRes.results);

  // Pull citation neighborhood around the strongest anchor paper (bounded 6s budget)
  const anchor = collected.find(p => p.references.length > 0 || p.citations > 10) ?? collected[0];
  if (anchor && !service.offline) {
    try {
      const graphSignal = AbortSignal.any([signal, AbortSignal.timeout(6_500)]);
      const graph = await activeService.graph([anchor.id], graphSignal);
      const topicWords = new Set(normalizeText(topic).split(/\s+/).filter(w => w.length >= 4));
      for (const node of graph.nodes) {
        if (node.id === anchor.id) continue;
        const text = normalizeText(`${node.title} ${node.abstract} ${node.topics.join(' ')}`);
        const matchesTopic = topicWords.size === 0 || [...topicWords].some(w => text.includes(w));
        if (matchesTopic) {
          neighborIds.add(node.id);
          collected.push(node);
        }
      }
    } catch {
      // Non-fatal: primary search results are sufficient when neighborhood times out.
    }
  }

  return selectBalancedPapers(collected, paperLimit, seedPaperIds, neighborIds);
}

export function renderPaperMarkdown(
  paper: ResearchPaper,
  corpusById: Map<string, ResearchPaper>,
  pdfExcerpts?: PaperPage[],
): string {
  const citedInCorpus = paper.references
    .filter(ref => corpusById.has(ref) && ref !== paper.id)
    .map(ref => `${ref} (${corpusById.get(ref)!.title})`);

  const lines: string[] = [
    `# ${paper.title}`,
    '',
    `- Paper ID: ${paper.id}`,
    `- Authors: ${paper.authors.slice(0, 8).join(', ') || 'Unknown'}`,
    `- Year: ${paper.year ?? 'n.d.'}`,
    `- Venue: ${paper.venue || 'Preprint / Unspecified'}`,
    `- Citations: ${paper.citations}`,
    ...(paper.doi ? [`- DOI: ${paper.doi}`] : []),
    ...(paper.topics.length ? [`- Topics: ${paper.topics.slice(0, 8).join(', ')}`] : []),
    ...(paper.benchmarks.length ? [`- Benchmarks: ${paper.benchmarks.join(', ')}`] : []),
    ...(citedInCorpus.length ? [`- Cites in corpus: ${citedInCorpus.slice(0, 10).join('; ')}`] : []),
    '',
    '## Abstract',
    paper.abstract.trim() || 'Abstract not indexed in metadata.',
  ];

  if (pdfExcerpts?.length) {
    lines.push('', '## Key Full-Text Sections (Extracted from PDF)');
    for (const item of pdfExcerpts) {
      lines.push('', `### Page ${item.page}`, item.text.slice(0, 2600));
    }
  }

  return `${lines.join('\n')}\n`;
}

export async function writeTopicWorkspace(workspaceDir: string, manifest: TopicManifest): Promise<void> {
  const papersDir = join(workspaceDir, 'papers');
  await mkdir(papersDir, { recursive: true });
  await writeFile(join(workspaceDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

  const byId = new Map(manifest.papers.map(p => [p.id, p]));
  await Promise.all(manifest.papers.map(async paper => {
    const pages = await loadPaperPages(workspaceDir, paper.id);
    const md = renderPaperMarkdown(paper, byId, pages?.slice(0, 4));
    await writeFile(join(papersDir, `${safeFileId(paper.id)}.md`), md, 'utf8');
  }));
}

export async function readTopicManifest(workspaceDir: string): Promise<TopicManifest | null> {
  try {
    const raw = await readFile(join(workspaceDir, 'manifest.json'), 'utf8');
    return JSON.parse(raw) as TopicManifest;
  } catch {
    return null;
  }
}

export async function loadPaperPages(workspaceDir: string, paperId: string): Promise<PaperPage[] | null> {
  try {
    const raw = await readFile(join(workspaceDir, 'pdf-pages', `${safeFileId(paperId)}.json`), 'utf8');
    const parsed = JSON.parse(raw) as PaperPage[];
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function searchPages(pages: PaperPage[], query: string, limit = 4): PaperPage[] {
  const tokens = [...new Set(normalizeText(query).split(/\s+/).filter(t => t.length >= 3))];
  if (!tokens.length) return pages.slice(0, limit);
  const scored = pages.map(item => {
    const low = normalizeText(item.text);
    let score = 0;
    for (const tok of tokens) {
      if (low.includes(tok)) score += 4;
      const count = low.split(tok).length - 1;
      score += Math.min(4, count);
    }
    // Slight preference for intro/method/results pages over bibliography-only pages
    if (/\b(?:references|bibliography)\b/i.test(item.text.slice(0, 120)) && item.page > 4) score *= 0.4;
    return { item, score };
  });
  scored.sort((a, b) => b.score - a.score || a.item.page - b.item.page);
  const top = scored.filter(row => row.score > 0).slice(0, limit).map(row => row.item);
  return top.length ? top : pages.slice(0, Math.min(2, limit));
}

const LOCATE_STOPWORDS = new Set([
  'about', 'above', 'across', 'after', 'again', 'against', 'also', 'although', 'among', 'analysis',
  'approach', 'approaches', 'based', 'because', 'been', 'before', 'being', 'between', 'both', 'could',
  'different', 'does', 'during', 'each', 'either', 'existing', 'first', 'from', 'further', 'have',
  'having', 'here', 'however', 'including', 'into', 'large', 'many', 'method', 'methods', 'model',
  'models', 'more', 'most', 'much', 'only', 'other', 'over', 'paper', 'papers', 'performance',
  'present', 'presents', 'propose', 'proposed', 'provide', 'provides', 'related', 'report', 'reports',
  'research', 'result', 'results', 'same', 'several', 'should', 'show', 'shown', 'shows', 'since',
  'some', 'study', 'such', 'system', 'systems', 'than', 'that', 'their', 'them', 'then', 'there',
  'these', 'they', 'this', 'those', 'through', 'under', 'using', 'various', 'very', 'what', 'when',
  'where', 'which', 'while', 'will', 'with', 'within', 'without', 'work', 'works', 'would',
]);

const CAVEAT_RE = /\b(?:exclud(?:e|ed|es|ing)|omit(?:ted|ting|s)?|timeout(?:s)?|timed\s+out|except(?:ing)?|only\s+(?:on|for|when|in)|subset|failed|filter(?:ed|ing)|truncat(?:ed|ing)|discard(?:ed|ing)|ignor(?:e|ed|ing)|not\s+included|skip(?:ped|ping)|dropped|capped|limit(?:ed)?\s+to|caveat|without\s+(?:timeout|failed|error|outlier|empty|invalid|truncated))\b/i;

const SUPERSCRIPT_MAP: Record<string, string> = {
  '¹': '1', '²': '2', '³': '3', '⁴': '4', '⁵': '5', '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9',
};

function extractMeaningfulTerms(text: string, limit = 16): string[] {
  const raw = normalizeText(text)
    .split(/[^a-z0-9]+/)
    .filter(t => t.length >= 3 && !LOCATE_STOPWORDS.has(t));
  return [...new Set(raw)].slice(0, limit);
}

function isDistinctSpan(candidate: string, existing: string[]): boolean {
  const normCand = normalizeText(candidate).replace(/[^a-z0-9]+/g, ' ').trim();
  if (normCand.length < 12) return false;
  const candToks = new Set(normCand.split(' ').filter(t => t.length >= 3));
  for (const prev of existing) {
    const normPrev = normalizeText(prev).replace(/[^a-z0-9]+/g, ' ').trim();
    if (!normPrev) continue;
    if (normPrev.includes(normCand) || normCand.includes(normPrev)) return false;
    const prevToks = new Set(normPrev.split(' ').filter(t => t.length >= 3));
    if (!candToks.size || !prevToks.size) continue;
    let overlap = 0;
    for (const t of candToks) if (prevToks.has(t)) overlap++;
    const minLen = Math.min(candToks.size, prevToks.size);
    if (minLen > 0 && overlap / minLen >= 0.65) return false;
  }
  return true;
}

function extractInlineFootnoteMarkers(text: string): Set<string> {
  const markers = new Set<string>();
  for (const sym of ['*', '†', '‡', '§', '¶']) {
    if (text.includes(sym)) markers.add(sym);
  }
  for (const [sup, digit] of Object.entries(SUPERSCRIPT_MAP)) {
    if (text.includes(sup)) markers.add(digit);
  }
  for (const m of text.matchAll(/(?:\d(?:\.\d+)?%?|Table\s+\d+|[A-Za-z]{3,})\s*\(([a-z*†‡1-9])\)/g)) {
    markers.add(m[1].toLowerCase());
  }
  return markers;
}

function splitPageUnits(pageText: string): string[] {
  const dehyphenated = pageText.replace(/(\p{L})-\s*\n\s*(?=\p{L})/gu, '$1');
  const rawBlocks = dehyphenated
    .split(/\n{2,}/)
    .map(b => b.trim())
    .filter(Boolean);

  const units: string[] = [];
  for (const block of rawBlocks) {
    // Separate explicit footnote / table-note lines so they never get glued onto a table or paragraph
    const lines = block.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const proseLines: string[] = [];
    const flushProse = () => {
      if (!proseLines.length) return;
      const joined = proseLines.join(' ').replace(/\s+/g, ' ').trim();
      proseLines.length = 0;
      const sentences = joined
        .split(/(?<=[.!?])\s+(?=[A-Z0-9(\[*†‡])/)
        .map(s => s.trim())
        .filter(s => s.length >= 16);
      if (sentences.length) units.push(...sentences);
      else if (joined.length >= 16) units.push(joined);
    };

    for (const line of lines) {
      const isFootnoteStart =
        /^[*†‡§¶]{1,2}\s*\S/.test(line) ||
        /^(?:Note|Notes|Footnote\s*\d*|Table\s+\d+\s+note)\s*[:.]/i.test(line) ||
        /^[¹²³⁴⁵⁶⁷⁸⁹]\s*\S/.test(line);
      if (isFootnoteStart) {
        flushProse();
        units.push(line);
      } else {
        proseLines.push(line);
      }
    }
    flushProse();
  }

  return units.length ? units : [pageText.replace(/\s+/g, ' ').trim()];
}

function findSupportingPageSpans(input: {
  pageText: string;
  units: string[];
  primaryQuote: string;
  primaryTerms: string[];
  queryTokens: string[];
  weight: (tok: string) => number;
}): LocatePassageSpan[] {
  const { pageText, units, primaryQuote, primaryTerms, queryTokens, weight } = input;
  const supporting: LocatePassageSpan[] = [];
  const existingQuotes = [primaryQuote];
  const primaryMarkers = extractInlineFootnoteMarkers(primaryQuote);
  const primaryContentTokens = new Set([
    ...extractMeaningfulTerms(primaryQuote, 24),
    ...primaryTerms,
    ...queryTokens,
  ]);
  const primaryLooksTabular = /\b(?:table|tab\.|accuracy|pass@|f1|bleu|rouge|speedup|latency|score|exact\s+match)\b|\d+(?:\.\d+)?%/i.test(primaryQuote);

  // 1. Footnote & table-note detector (preserves line layout so footnotes at bottom of page / under tables are caught)
  const rawLines = pageText
    .replace(/(\p{L})-\s*\n\s*(?=\p{L})/gu, '$1')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);

  let bestFootnote: { quote: string; score: number } | null = null;
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    const isBottomHalf = i >= Math.floor(rawLines.length * 0.45);
    let marker: string | null = null;
    let isExplicitNote = false;

    const symMatch = /^([*†‡§¶]{1,2})\s*(.{8,})$/.exec(line);
    const noteMatch = /^(?:Note|Notes|Footnote\s*\d*|Table\s+\d+\s+note)\s*[:.]\s*(.{8,})$/i.exec(line);
    const supMatch = /^([¹²³⁴⁵⁶⁷⁸⁹])\s*(.{8,})$/.exec(line);
    const numMatch = isBottomHalf ? /^(\d{1,2}|\([a-z*†‡1-9]\)|[a-z]\))\s+([A-Z].{10,})$/.exec(line) : null;

    if (symMatch) {
      marker = symMatch[1][0];
    } else if (noteMatch) {
      isExplicitNote = true;
    } else if (supMatch) {
      marker = SUPERSCRIPT_MAP[supMatch[1]] ?? supMatch[1];
    } else if (numMatch) {
      marker = numMatch[1].replace(/[()]/g, '').toLowerCase();
    } else {
      continue;
    }

    // Merge wrapped continuation line if the footnote spans multiple lines
    let fullFootnote = line;
    if (i + 1 < rawLines.length && fullFootnote.length < 220) {
      const next = rawLines[i + 1];
      const nextStartsBlock =
        /^([*†‡§¶¹²³⁴⁵⁶⁷⁸⁹]|\d{1,2}\s+[A-Z]|Table\s+\d|Figure\s+\d|Note\s*[:.]|Section\s+\d)/i.test(next);
      if (!nextStartsBlock && next.length >= 10 && !/[.!?]$/.test(fullFootnote)) {
        fullFootnote = `${fullFootnote} ${next}`.slice(0, 360);
      }
    }

    if (!isDistinctSpan(fullFootnote, existingQuotes)) continue;

    let score = 0;
    const markerMatched = Boolean(marker && primaryMarkers.has(marker));
    const hasCaveat = CAVEAT_RE.test(fullFootnote);
    if (markerMatched) score += 10;
    if (isExplicitNote) score += 4;
    if (hasCaveat) score += 6;
    if (symMatch && primaryLooksTabular) score += 3;

    const footTokens = extractMeaningfulTerms(fullFootnote, 20);
    let shared = 0;
    for (const tok of footTokens) {
      if (primaryContentTokens.has(tok)) shared++;
    }
    score += Math.min(6, shared * 2);

    // Require either an explicit marker link, OR a footnote/table-note carrying a real caveat/qualifier, OR strong term overlap
    const qualifies = markerMatched || hasCaveat || (isExplicitNote && shared >= 1) || (Boolean(symMatch) && shared >= 2);
    if (qualifies && (!bestFootnote || score > bestFootnote.score)) {
      bestFootnote = { quote: fullFootnote.slice(0, 360), score };
    }
  }

  if (bestFootnote && bestFootnote.score >= 6) {
    supporting.push({
      role: 'footnote',
      label: 'Footnote',
      quote: bestFootnote.quote,
      terms: extractMeaningfulTerms(bestFootnote.quote, 16),
    });
    existingQuotes.push(bestFootnote.quote);
  }

  // 2. Same-page caveat / scope qualifier (e.g. table caption or prose exclusion sentence)
  let bestCaveat: { quote: string; score: number } | null = null;
  for (const unit of units) {
    if (unit.length < 18 || unit.length > 480) continue;
    if (!CAVEAT_RE.test(unit)) continue;
    if (!isDistinctSpan(unit, existingQuotes)) continue;

    const isCaption = /^(?:Table|Tab\.|Figure|Fig\.)\s+\d+/i.test(unit);
    const unitTokens = extractMeaningfulTerms(unit, 20);
    let shared = 0;
    for (const tok of unitTokens) {
      if (primaryContentTokens.has(tok)) shared++;
    }
    if (!isCaption && shared < 1) continue;

    const score = 5 + (isCaption ? 3 : 0) + Math.min(6, shared * 2);
    if (!bestCaveat || score > bestCaveat.score) {
      bestCaveat = { quote: unit.slice(0, 380), score };
    }
  }

  if (bestCaveat) {
    supporting.push({
      role: 'caveat',
      label: 'Caveat',
      quote: bestCaveat.quote,
      terms: extractMeaningfulTerms(bestCaveat.quote, 16),
    });
    existingQuotes.push(bestCaveat.quote);
  }

  // 3. Secondary distinct query match (when query mentions two distinct facts on the same page)
  if (supporting.length < 2 && queryTokens.length >= 3) {
    const coveredByPrimary = new Set(primaryTerms);
    for (const s of supporting) {
      const low = normalizeText(s.quote);
      for (const tok of queryTokens) if (low.includes(tok)) coveredByPrimary.add(tok);
    }
    const uncovered = queryTokens.filter(t => !coveredByPrimary.has(t));
    if (uncovered.length >= 2) {
      let bestSecondary: { quote: string; terms: string[]; score: number } | null = null;
      for (const unit of units) {
        if (unit.length < 16 || !isDistinctSpan(unit, existingQuotes)) continue;
        const low = normalizeText(unit);
        const hits: string[] = [];
        let score = 0;
        for (const tok of uncovered) {
          if (low.includes(tok)) {
            hits.push(tok);
            score += weight(tok);
          }
        }
        if (hits.length >= 2 && (!bestSecondary || score > bestSecondary.score)) {
          bestSecondary = { quote: unit.slice(0, 380), terms: hits.slice(0, 14), score };
        }
      }
      if (bestSecondary) {
        supporting.push({
          role: 'secondary',
          label: 'Related passage',
          quote: bestSecondary.quote,
          terms: bestSecondary.terms.length ? bestSecondary.terms : extractMeaningfulTerms(bestSecondary.quote, 14),
        });
      }
    }
  }

  return supporting.slice(0, 2);
}

export function locateEvidenceInPages(
  pages: PaperPage[],
  query: string,
  preferredPages: number[] = [],
): Array<{ page: number; quote: string; terms: string[]; score: number; spans: LocatePassageSpan[] }> {
  const rawTokens = normalizeText(query)
    .split(/[^a-z0-9]+/)
    .filter(t => t.length >= 3 && !LOCATE_STOPWORDS.has(t));
  const tokens = [...new Set(rawTokens)];
  const preferred = new Set(preferredPages);

  // IDF-like weighting across pages so rare technical terms dominate scoring
  const docFreq = new Map<string, number>();
  for (const p of pages) {
    const low = normalizeText(p.text);
    for (const tok of tokens) {
      if (low.includes(tok)) docFreq.set(tok, (docFreq.get(tok) ?? 0) + 1);
    }
  }
  const weight = (tok: string) => {
    const df = docFreq.get(tok) ?? 0;
    const idf = Math.log(1 + pages.length / (1 + df));
    return (tok.length >= 6 ? 1.35 : 1.0) * (1 + idf);
  };

  const candidates: Array<{ page: number; quote: string; terms: string[]; score: number; spans: LocatePassageSpan[] }> = [];

  for (const pageObj of pages) {
    // Skip reference-heavy tail pages unless preferred
    const isRefPage = /\b(?:references|bibliography)\b/i.test(pageObj.text.slice(0, 140)) && pageObj.page > 4;
    const units = splitPageUnits(pageObj.text);
    let bestWindow: { quote: string; terms: string[]; score: number } | null = null;

    for (let i = 0; i < units.length; i++) {
      // Never glue an explicit footnote line onto a preceding prose/table unit in the primary window
      const nextUnit = units[i + 1];
      const nextIsFootnote = nextUnit && (
        /^[*†‡§¶¹²³⁴⁵⁶⁷⁸⁹]/.test(nextUnit) ||
        /^(?:Note|Notes|Footnote\s*\d*|Table\s+\d+\s+note)\s*[:.]/i.test(nextUnit)
      );
      const windowText = (nextUnit && !nextIsFootnote ? `${units[i]} ${nextUnit}` : units[i]).slice(0, 560);
      const normWindow = normalizeText(windowText);
      const matched: string[] = [];
      let score = 0;
      for (const tok of tokens) {
        if (normWindow.includes(tok)) {
          matched.push(tok);
          score += weight(tok);
        }
      }
      if (matched.length >= 2) score += matched.length * 1.4;
      if (preferred.has(pageObj.page)) score += 2.5;
      if (isRefPage && !preferred.has(pageObj.page)) score *= 0.35;
      if (!bestWindow || score > bestWindow.score) {
        bestWindow = { quote: windowText, terms: matched.slice(0, 18), score };
      }
    }

    if (bestWindow && bestWindow.score > 0) {
      const supporting = findSupportingPageSpans({
        pageText: pageObj.text,
        units,
        primaryQuote: bestWindow.quote,
        primaryTerms: bestWindow.terms,
        queryTokens: tokens,
        weight,
      });
      const spans: LocatePassageSpan[] = [
        { role: 'primary', label: 'Evidence', quote: bestWindow.quote, terms: bestWindow.terms },
        ...supporting,
      ];
      candidates.push({
        page: pageObj.page,
        quote: bestWindow.quote,
        terms: bestWindow.terms,
        score: Number(bestWindow.score.toFixed(2)),
        spans,
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.page - b.page);
  if (!candidates.length && pages.length) {
    const first = pages[0];
    const fallbackQuote = first.text.replace(/\s+/g, ' ').trim().slice(0, 360);
    const fallbackTerms = tokens.slice(0, 10);
    return [{
      page: first.page,
      quote: fallbackQuote,
      terms: fallbackTerms,
      score: 0,
      spans: [{ role: 'primary', label: 'Evidence', quote: fallbackQuote, terms: fallbackTerms }],
    }];
  }
  return candidates.slice(0, 5);
}

function arxivFallbackPdfUrl(paper: ResearchPaper): URL | undefined {
  const candidates = [paper.doi ?? '', paper.url ?? ''];
  for (const raw of candidates) {
    const m = /(?:arxiv\.org\/(?:abs|pdf)\/|10\.48550\/arxiv\.)(\d{4}\.\d{4,5}(?:v\d+)?)/i.exec(raw);
    if (m) {
      const u = pdfUrl(`https://arxiv.org/pdf/${m[1]}.pdf`);
      if (u) return u;
    }
  }
  return undefined;
}

async function findArxivMirrorByTitle(paper: ResearchPaper, signal: AbortSignal): Promise<URL | undefined> {
  const cleanTitle = paper.title.replace(/["\\]/g, ' ').replace(/\s+/g, ' ').trim();
  if (cleanTitle.length < 12) return undefined;
  try {
    const queryUrl = new URL('https://export.arxiv.org/api/query');
    queryUrl.searchParams.set('search_query', `ti:"${cleanTitle.slice(0, 140)}"`);
    queryUrl.searchParams.set('max_results', '3');
    const res = await fetch(queryUrl, {
      headers: { 'User-Agent': 'OpenPapers/0.1 (open-access lookup)' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(6_000)]),
    });
    if (!res.ok) return undefined;
    const xml = await res.text();
    const entries = xml.split('<entry>').slice(1);
    const targetNorm = normalizeText(cleanTitle).replace(/[^a-z0-9]+/g, ' ').trim();
    for (const entry of entries) {
      const titleMatch = /<title>([\s\S]*?)<\/title>/i.exec(entry);
      const idMatch = /<id>https?:\/\/arxiv\.org\/abs\/(\d{4}\.\d{4,5}(?:v\d+)?)<\/id>/i.exec(entry);
      if (!titleMatch || !idMatch) continue;
      const candNorm = normalizeText(titleMatch[1]).replace(/[^a-z0-9]+/g, ' ').trim();
      if (candNorm === targetNorm) {
        return pdfUrl(`https://arxiv.org/pdf/${idMatch[1]}.pdf`);
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export async function getPaperPdfBytes(input: {
  workspaceDir: string;
  paper: ResearchPaper;
  signal: AbortSignal;
  download?: typeof downloadPdf;
}): Promise<Uint8Array> {
  const pdfPath = join(input.workspaceDir, 'pdfs', `${safeFileId(input.paper.id)}.pdf`);
  try {
    const cached = await readFile(pdfPath);
    if (cached.byteLength > 100 && cached.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
      return new Uint8Array(cached);
    }
  } catch {
    // Not cached yet
  }

  const urlsToTry: URL[] = [];
  const primary = pdfUrl(input.paper.pdfUrl);
  if (primary) urlsToTry.push(primary);
  const arxivMirror = arxivFallbackPdfUrl(input.paper);
  if (arxivMirror && !urlsToTry.some(u => u.href === arxivMirror.href)) urlsToTry.push(arxivMirror);

  if (!urlsToTry.length) {
    throw new Error('No open-access PDF link is available for this paper.');
  }

  let lastError: unknown;
  for (const targetUrl of urlsToTry) {
    const deadline = AbortSignal.any([input.signal, AbortSignal.timeout(20_000)]);
    try {
      const bytes = await (input.download ?? downloadPdf)(targetUrl, deadline);
      await mkdir(join(input.workspaceDir, 'pdfs'), { recursive: true });
      await writeFile(pdfPath, bytes);
      return bytes;
    } catch (err) {
      lastError = err;
    }
  }

  // If the primary publisher blocked automated downloads (e.g. Cloudflare on ACM/journals), check exact-title arXiv mirror
  if (!arxivMirror && !input.download) {
    const titleMirror = await findArxivMirrorByTitle(input.paper, input.signal);
    if (titleMirror && !urlsToTry.some(u => u.href === titleMirror.href)) {
      try {
        const bytes = await downloadPdf(titleMirror, AbortSignal.any([input.signal, AbortSignal.timeout(20_000)]));
        await mkdir(join(input.workspaceDir, 'pdfs'), { recursive: true });
        await writeFile(pdfPath, bytes);
        return bytes;
      } catch (err) {
        lastError = err;
      }
    }
  }

  const rawMsg = lastError instanceof Error ? lastError.message : '';
  if (/PDF download rejected|Not a PDF/i.test(rawMsg)) {
    throw new Error('This publisher blocked direct PDF fetching (bot protection, redirect, or paywall). Open the original PDF in a new tab.');
  }
  throw new Error(rawMsg || 'Could not download this paper PDF.');
}

/**
 * Safely downloads and extracts page-numbered text for an open-access paper PDF
 * using Open Papers' SSRF-pinned downloadPdf + isolated pdf-text-worker.
 */
export async function deepenPaperPdf(input: {
  workspaceDir: string;
  paper: ResearchPaper;
  corpusById: Map<string, ResearchPaper>;
  signal: AbortSignal;
  download?: typeof downloadPdf;
  extract?: typeof pdfText;
}): Promise<{ ok: boolean; pages: number; reason?: string }> {
  const { workspaceDir, paper, corpusById, signal } = input;
  const existing = await loadPaperPages(workspaceDir, paper.id);
  if (existing?.length) {
    paper.pdfIndexed = true;
    paper.pdfPages = existing.length;
    return { ok: true, pages: existing.length };
  }

  const parsedUrl = pdfUrl(paper.pdfUrl);
  if (!parsedUrl) {
    return { ok: false, pages: 0, reason: 'No public HTTPS PDF URL is available for this paper.' };
  }

  try {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
    const bytes = await getPaperPdfBytes({ workspaceDir, paper, signal: deadline, download: input.download });
    const fullText = await (input.extract ?? pdfText)(bytes, deadline);
    const rawPages = fullText
      .split('\f')
      .map((text, index) => ({
        page: index + 1,
        text: text.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim(),
      }))
      .filter(p => p.text.length >= 60);

    if (!rawPages.length) {
      return { ok: false, pages: 0, reason: 'PDF contained no extractable text (possibly scanned).' };
    }

    const pagesDir = join(workspaceDir, 'pdf-pages');
    await mkdir(pagesDir, { recursive: true });
    await writeFile(join(pagesDir, `${safeFileId(paper.id)}.json`), JSON.stringify(rawPages), 'utf8');

    // Enrich benchmarks from full text as well
    const extraBench = discoverBenchmarks({ kind: 'fulltext', text: fullText.slice(0, 120_000), url: parsedUrl.href });
    paper.benchmarks = [...new Set([...paper.benchmarks, ...extraBench.map(b => b.name)])].slice(0, 16);
    paper.pdfIndexed = true;
    paper.pdfPages = rawPages.length;

    // Pick representative pages (first 2 pages + highest-signal results/method pages) for Graphify card
    const keyPages = [
      ...rawPages.slice(0, 2),
      ...searchPages(rawPages.slice(2), 'method architecture algorithm experiment results ablation benchmark limitation', 3),
    ];
    const uniqueKeyPages = [...new Map(keyPages.map(p => [p.page, p])).values()].sort((a, b) => a.page - b.page);

    const md = renderPaperMarkdown(paper, corpusById, uniqueKeyPages);
    await writeFile(join(workspaceDir, 'papers', `${safeFileId(paper.id)}.md`), md, 'utf8');
    return { ok: true, pages: rawPages.length };
  } catch (error) {
    return {
      ok: false,
      pages: 0,
      reason: error instanceof Error ? error.message : 'PDF download or extraction failed.',
    };
  }
}
