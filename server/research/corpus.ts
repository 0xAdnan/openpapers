import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Paper } from '../../shared/types.ts';
import type { ProviderId } from '../../shared/providers.ts';
import type { ResearchPaper } from '../../shared/research.ts';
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

export function locateEvidenceInPages(
  pages: PaperPage[],
  query: string,
  preferredPages: number[] = [],
): Array<{ page: number; quote: string; terms: string[]; score: number }> {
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

  const candidates: Array<{ page: number; quote: string; terms: string[]; score: number }> = [];

  for (const pageObj of pages) {
    // Skip reference-heavy tail pages unless preferred
    const isRefPage = /\b(?:references|bibliography)\b/i.test(pageObj.text.slice(0, 140)) && pageObj.page > 4;
    // Split page into clean sentence-ish units
    const sentences = pageObj.text
      .replace(/(\p{L})-\s*\n\s*(?=\p{L})/gu, '$1')
      .replace(/\s+/g, ' ')
      .split(/(?<=[.!?])\s+(?=[A-Z0-9(\[])/)
      .map(s => s.trim())
      .filter(s => s.length >= 25);

    const units = sentences.length ? sentences : [pageObj.text.replace(/\s+/g, ' ').trim()];
    let bestWindow: { quote: string; terms: string[]; score: number } | null = null;

    for (let i = 0; i < units.length; i++) {
      const windowText = units.slice(i, Math.min(units.length, i + 2)).join(' ').slice(0, 560);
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
      candidates.push({
        page: pageObj.page,
        quote: bestWindow.quote,
        terms: bestWindow.terms,
        score: Number(bestWindow.score.toFixed(2)),
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.page - b.page);
  if (!candidates.length && pages.length) {
    const first = pages[0];
    return [{
      page: first.page,
      quote: first.text.replace(/\s+/g, ' ').trim().slice(0, 360),
      terms: tokens.slice(0, 10),
      score: 0,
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
