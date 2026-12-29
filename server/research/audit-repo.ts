import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Paper } from '../../shared/types.ts';
import { downloadDocument, pdfUrl } from '../pdf-download.ts';
import type { PaperPage } from './corpus.ts';
import { pythonSubprocessSemaphore } from './semaphore.ts';
import { isInside } from '../paths.ts';

const execFileAsync = promisify(execFile);

export type ArtifactSourceKind = 'github' | 'gitlab' | 'zenodo' | 'figshare' | 'osf' | 'project-page' | 'zip-url' | 'uploaded-zip';

export interface ParsedCodeSource {
  kind: ArtifactSourceKind;
  owner: string;
  name: string;
  fullName: string;
  url: string;
  recordId?: string;
}

export interface DiscoveredCodeSource extends ParsedCodeSource {
  verifiedBy: 'paper-pdf' | 'paper-metadata' | 'datacite-artifact' | 'user-provided';
  score: number;
}

export interface RepoSnapshotMeta {
  kind: ArtifactSourceKind;
  owner: string;
  name: string;
  fullName: string;
  url: string;
  defaultBranch: string;
  totalRepoFiles: number;
  filesInspected: number;
  downloadedFiles: string[];
  fetchedAt: string;
}

const GENERIC_REPOS = new Set([
  'pytorch/pytorch',
  'tensorflow/tensorflow',
  'huggingface/transformers',
  'huggingface/diffusers',
  'huggingface/peft',
  'huggingface/datasets',
  'openai/openai-python',
  'openai/evals',
  'openai/gpt-2',
  'openai/clip',
  'meta-llama/llama',
  'facebookresearch/llama',
  'google-research/bert',
  'vllm-project/vllm',
  'ggerganov/llama.cpp',
  'microsoft/deepspeed',
  'nvidia/megatron-lm',
  'cadquery/cadquery',
  'pythonocc/pythonocc-core',
  'rjust/defects4j',
  'joernio/joern',
  'langchain-ai/langchain',
  'google/safevalues',
  'arxiv/html_feedback',
  'brucemiller/latexml',
  'deepseek-ai/deepseek-coder',
]);

const SKIP_DIR_RE = /(?:^|\/)(?:node_modules|\.git|\.github|dist|build|__pycache__|\.venv|venv|assets|images|imgs|figs|figures|docs\/_build|third_party|vendor|checkpoints|weights|data\/raw)(?:\/|$)/i;
const ALLOWED_EXT_RE = /\.(?:py|ts|tsx|js|jsx|cpp|cc|cxx|c|h|hpp|rs|go|java|jl|cu|sh|yaml|yml|toml|json|ini|cfg|md|txt)$/i;

export function parseGitHubRepoUrl(raw: string): ParsedCodeSource | null {
  const cleaned = raw.trim().replace(/[),.;:>\]]+$/, '');
  const withScheme = /^github\.com\//i.test(cleaned) ? `https://${cleaned}` : cleaned;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    if (host !== 'github.com') return null;
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length < 2) return null;
    const owner = parts[0];
    const name = parts[1].replace(/\.git$/i, '');
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,60}$/.test(owner) || !/^[A-Za-z0-9_.-]{1,100}$/.test(name)) return null;
    if (['topics', 'orgs', 'users', 'features', 'pricing', 'about', 'login', 'settings', 'explore'].includes(owner.toLowerCase())) {
      return null;
    }
    return {
      kind: 'github',
      owner,
      name,
      fullName: `${owner}/${name}`,
      url: `https://github.com/${owner}/${name}`,
    };
  } catch {
    return null;
  }
}

export function parseCodeSourceUrl(raw: string): ParsedCodeSource | null {
  const gh = parseGitHubRepoUrl(raw);
  if (gh) return gh;

  const cleaned = raw.trim().replace(/[),.;:>\]]+$/, '');
  const withScheme = /^(?:gitlab\.com|zenodo\.org|figshare\.com|osf\.io|sites\.google\.com)\//i.test(cleaned)
    ? `https://${cleaned}`
    : cleaned;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    const parts = url.pathname.split('/').filter(Boolean);

    // GitLab
    if (host === 'gitlab.com' && parts.length >= 2) {
      const owner = parts[0];
      const name = parts[1].replace(/\.git$/i, '');
      if (/^[A-Za-z0-9_.-]+$/.test(owner) && /^[A-Za-z0-9_.-]+$/.test(name)) {
        return { kind: 'gitlab', owner, name, fullName: `${owner}/${name}`, url: `https://gitlab.com/${owner}/${name}` };
      }
    }

    // Zenodo (zenodo.org/records/12345 or doi.org/10.5281/zenodo.12345)
    const zenodoMatch = /zenodo\.(\d{4,12})/i.exec(url.href) || (host === 'zenodo.org' ? /\/records?\/(\d{4,12})/i.exec(url.pathname) : null);
    if (zenodoMatch) {
      const id = zenodoMatch[1];
      return { kind: 'zenodo', owner: 'zenodo', name: id, fullName: `zenodo/${id}`, url: `https://zenodo.org/records/${id}`, recordId: id };
    }

    // Figshare
    if (host === 'figshare.com' && parts.length >= 2 && (parts[0] === 's' || parts[0] === 'articles')) {
      const id = parts.at(-1) ?? 'artifact';
      return { kind: 'figshare', owner: 'figshare', name: id, fullName: `figshare/${id}`, url: url.href, recordId: id };
    }

    // OSF
    if (host === 'osf.io' && parts.length >= 1 && /^[a-z0-9]{4,12}$/i.test(parts[0])) {
      return { kind: 'osf', owner: 'osf', name: parts[0], fullName: `osf/${parts[0]}`, url: `https://osf.io/${parts[0]}`, recordId: parts[0] };
    }

    // Direct .zip URL
    if (/\.zip$/i.test(url.pathname) && pdfUrl(url.href)) {
      const name = parts.at(-1) ?? 'archive.zip';
      return { kind: 'zip-url', owner: host, name, fullName: `${host}/${name}`, url: url.href };
    }

    // Companion project pages (Google Sites, github.io, etc.)
    if (
      (host === 'sites.google.com' || host.endsWith('.github.io') || host.endsWith('.pages.dev') || host === 'huggingface.co') &&
      pdfUrl(url.href)
    ) {
      const slug = parts.slice(0, 3).join('/') || host;
      return { kind: 'project-page', owner: host, name: slug, fullName: `${host}/${slug}`, url: url.href };
    }

    return null;
  } catch {
    return null;
  }
}

function extractUrlsWithContext(text: string): Array<{ url: string; context: string }> {
  const out: Array<{ url: string; context: string }> = [];
  const re = /https?:\/\/[^\s<>"'\])]+|\b(?:github\.com|gitlab\.com|zenodo\.org|figshare\.com|osf\.io|sites\.google\.com)\/[^\s<>"'\])]+/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const context = text.slice(Math.max(0, match.index - 140), Math.min(text.length, match.index + match[0].length + 120)).toLowerCase();
    out.push({ url: match[0], context });
  }
  return out;
}

export function discoverPaperGitHubRepos(paper: Paper, pdfPages: PaperPage[]): DiscoveredCodeSource[] {
  return discoverPaperCodeSources(paper, pdfPages).filter(s => s.kind === 'github');
}

export function discoverPaperCodeSources(paper: Paper, pdfPages: PaperPage[]): DiscoveredCodeSource[] {
  const byKey = new Map<string, DiscoveredCodeSource>();
  const titleWords = new Set(
    paper.title
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(w => w.length >= 4),
  );

  const register = (
    rawUrl: string,
    verifiedBy: DiscoveredCodeSource['verifiedBy'],
    context: string,
    pageBonus = 0,
  ) => {
    const parsed = parseCodeSourceUrl(rawUrl);
    if (!parsed) return;
    if (parsed.kind === 'github' && GENERIC_REPOS.has(parsed.fullName.toLowerCase())) return;
    const key = `${parsed.kind}:${parsed.fullName.toLowerCase()}`;
    let score = pageBonus;
    if (parsed.kind === 'github' || parsed.kind === 'gitlab') score += 16;
    if (parsed.kind === 'zenodo' || parsed.kind === 'figshare' || parsed.kind === 'osf') score += 12;
    if (parsed.kind === 'project-page') score += 10;

    if (/\b(?:our code|source code|code is available|code and data|official|implementation|project page|repository|artifact|released at|available at|open science)\b/i.test(context)) {
      score += 26;
    }
    const nameTokens = parsed.name.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 3);
    for (const tok of nameTokens) {
      if (titleWords.has(tok) || paper.title.toLowerCase().includes(tok)) score += 18;
    }
    const prev = byKey.get(key);
    if (!prev || score > prev.score) {
      byKey.set(key, { ...parsed, verifiedBy, score });
    }
  };

  for (const hit of extractUrlsWithContext(`${paper.title} ${paper.abstract}`)) {
    register(hit.url, 'paper-metadata', hit.context, 22);
  }

  for (const pageObj of pdfPages) {
    const isRefPage = /\b(?:references|bibliography)\b/i.test(pageObj.text.slice(0, 140)) && pageObj.page > 4;
    const bonus = pageObj.page <= 2 ? 30 : isRefPage ? -18 : 8;
    for (const hit of extractUrlsWithContext(pageObj.text)) {
      register(hit.url, 'paper-pdf', hit.context, bonus);
    }
  }

  return [...byKey.values()]
    .filter(item => item.score >= 10)
    .sort((a, b) => b.score - a.score || a.fullName.localeCompare(b.fullName))
    .slice(0, 10);
}

/** Follow a companion project page (e.g. Google Sites or github.io) 1 read-only hop to locate GitHub/GitLab/Zenodo/Figshare code links. */
export async function resolveProjectPageLinks(
  pageUrl: string,
  signal: AbortSignal,
  paperTitle = '',
): Promise<ParsedCodeSource[]> {
  const safe = pdfUrl(pageUrl);
  if (!safe) return [];
  try {
    const bytes = await downloadDocument(safe, AbortSignal.any([signal, AbortSignal.timeout(10_000)]), {
      maxBytes: 1_500_000,
      types: ['text/html', 'text/plain', 'application/xhtml+xml'],
    });
    const html = Buffer.from(bytes).toString('utf8');
    const titleWords = new Set(
      paperTitle
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(w => w.length >= 4),
    );
    const found = new Map<string, { source: ParsedCodeSource; score: number }>();
    for (const hit of extractUrlsWithContext(html)) {
      const parsed = parseCodeSourceUrl(hit.url);
      if (!parsed || parsed.kind === 'project-page') continue;
      if (parsed.kind === 'github' && GENERIC_REPOS.has(parsed.fullName.toLowerCase())) continue;
      const key = `${parsed.kind}:${parsed.fullName.toLowerCase()}`;
      let score = parsed.kind === 'github' || parsed.kind === 'gitlab' ? 14 : parsed.kind === 'zenodo' ? 13 : parsed.kind === 'zip-url' ? 12 : 11;
      if (/\b(?:replication|reproduction|artifact|our code|source code|official|implementation|package|download|supplementary)\b/i.test(hit.context)) {
        score += 30;
      }
      if (/\b(?:baseline|baselines|compared|existing|prior work|competitor|issues)\b/i.test(hit.context)) {
        score -= 22;
      }
      for (const tok of parsed.name.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 3)) {
        if (titleWords.has(tok) || paperTitle.toLowerCase().includes(tok)) score += 20;
      }
      const prev = found.get(key);
      if (!prev || score > prev.score) found.set(key, { source: parsed, score });
    }
    return [...found.values()]
      .sort((a, b) => b.score - a.score)
      .map(entry => entry.source);
  } catch {
    return [];
  }
}

function scoreRepoFilePath(path: string, size: number, repoName = ''): number {
  if (SKIP_DIR_RE.test(path)) return -1;
  if (!ALLOWED_EXT_RE.test(path)) return -1;
  if (size <= 0 || size > 120_000) return -1;
  const low = path.toLowerCase();
  const base = low.split('/').at(-1) ?? low;
  if (base === 'package-lock.json' || base === 'yarn.lock' || base === 'pnpm-lock.yaml' || base === 'uv.lock') return -1;

  let score = 10;
  if (base.startsWith('readme')) score += 90;
  if (/\.(?:yaml|yml|toml|ini|cfg)$/.test(base) || base.includes('config')) score += 45;
  if (/(?:train|eval|model|loss|net|arch|infer|decode|sample|pipeline|main|run|metric|benchmark|dataset|agent|tool|rag|layer|layers|linear|attention|attn|adapter|core|kernel|ops|block|module|utils|engine|repair|search)/.test(low)) {
    score += 40;
  }
  if (/\.(?:py|ts|tsx|cpp|rs|cu|java|c|h)$/.test(base)) score += 25;

  // Strongly favor the repository's own core package/directory (e.g. loralib/ in microsoft/LoRA, flash_attn/ in flash-attention)
  const repoTokens = repoName
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(t => t.length >= 3 && !['the', 'code', 'official', 'paper', 'repo', 'pytorch', 'implementation'].includes(t));
  const segments = low.split('/');
  const topDir = segments.length > 1 ? segments[0] : '';
  if (repoTokens.some(tok => (topDir && topDir.includes(tok)) || base.includes(tok))) {
    score += 55;
  }

  if (segments.length <= 2) score += 18;
  else if (segments.length >= 5) score -= 18;

  // Prevent vendored example/tutorial/test folders from crowding out the core library
  if (/(?:^|\/)(?:examples?|notebooks?|tutorials?|demos?|samples?|scripts\/examples?)\//i.test(low)) {
    score -= 42;
  }
  if (/(?:^|\/)(?:tests?|__tests__|spec)\//i.test(low) || /(?:_test\.|\.test\.|test_)/.test(base)) {
    score -= 22;
  }
  if (/(?:setup\.py|conftest\.py)/.test(base)) score -= 10;
  return score;
}

function selectDiverseTopFiles<T extends { path: string }>(
  scored: Array<{ item: T; score: number }>,
  limit: number,
  repoName = '',
): Array<{ item: T; score: number }> {
  const sorted = [...scored]
    .filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.item.path.localeCompare(b.item.path));

  const repoTokens = repoName.toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length >= 3);
  const perDirCount = new Map<string, number>();
  const picked: Array<{ item: T; score: number }> = [];
  const overflow: Array<{ item: T; score: number }> = [];

  for (const entry of sorted) {
    if (picked.length >= limit) break;
    const parts = entry.item.path.toLowerCase().split('/');
    const topDir = parts.length > 1 ? parts[0] : '__root__';
    const isCoreDir = topDir === '__root__' || topDir === 'src' || repoTokens.some(t => topDir.includes(t));
    const cap = isCoreDir ? 24 : 10;
    const count = perDirCount.get(topDir) ?? 0;
    if (count < cap) {
      perDirCount.set(topDir, count + 1);
      picked.push(entry);
    } else {
      overflow.push(entry);
    }
  }
  for (const entry of overflow) {
    if (picked.length >= limit) break;
    picked.push(entry);
  }
  return picked;
}

function githubHeaders(): Record<string, string> {
  const token = process.env.GITHUB_TOKEN?.trim();
  return {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'OpenPapers/0.1 (read-only paper verification)',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

export async function extractUploadedZipSnapshot(input: {
  zipBytes: Uint8Array;
  fileName: string;
  auditDir: string;
  signal: AbortSignal;
}): Promise<RepoSnapshotMeta> {
  await mkdir(input.auditDir, { recursive: true });
  const zipPath = join(input.auditDir, 'uploaded-artifact.zip');
  await writeFile(zipPath, input.zipBytes);
  const meta = await extractZipFileToSnapshot({
    zipPath,
    auditDir: input.auditDir,
    kind: 'uploaded-zip',
    owner: 'archive',
    name: input.fileName.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'artifact.zip',
    url: '',
    signal: input.signal,
  });
  return meta;
}

async function extractZipFileToSnapshot(input: {
  zipPath: string;
  auditDir: string;
  kind: ArtifactSourceKind;
  owner: string;
  name: string;
  url: string;
  signal: AbortSignal;
}): Promise<RepoSnapshotMeta> {
  const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
  const localVenv = `${repoRoot}.venv/bin/python`;
  const pythonPath = process.env.GRAPHIFY_PYTHON ?? (existsSync(localVenv) ? localVenv : 'python3');
  const scriptPath = fileURLToPath(new URL('./audit_graph.py', import.meta.url));
  const { stdout } = await pythonSubprocessSemaphore.run(
    () => execFileAsync(
      pythonPath,
      [scriptPath, '--workspace', input.auditDir, '--extract-zip', input.zipPath],
      { timeout: 45_000, maxBuffer: 8 * 1024 * 1024, signal: input.signal },
    ),
    input.signal,
  );
  const parsed = JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}') as {
    ok?: boolean;
    error?: string;
    totalRepoFiles?: number;
    filesInspected?: number;
    downloadedFiles?: string[];
  };
  if (!parsed.ok || !parsed.filesInspected) {
    throw new Error(parsed.error || 'Archive did not contain inspectable source code files.');
  }
  const meta: RepoSnapshotMeta = {
    kind: input.kind,
    owner: input.owner,
    name: input.name,
    fullName: `${input.owner}/${input.name}`,
    url: input.url,
    defaultBranch: 'archive',
    totalRepoFiles: parsed.totalRepoFiles ?? parsed.filesInspected,
    filesInspected: parsed.filesInspected,
    downloadedFiles: parsed.downloadedFiles ?? [],
    fetchedAt: new Date().toISOString(),
  };
  await writeFile(join(input.auditDir, 'repo-meta.json'), JSON.stringify(meta, null, 2), 'utf8');
  return meta;
}

export async function fetchCodeSourceSnapshot(input: {
  source: ParsedCodeSource;
  auditDir: string;
  refresh?: boolean;
  signal: AbortSignal;
}): Promise<RepoSnapshotMeta> {
  const { source, auditDir, refresh = false, signal } = input;

  if (source.kind === 'github') {
    return fetchGitHubRepoSnapshot({ owner: source.owner, name: source.name, auditDir, refresh, signal });
  }

  if (source.kind === 'gitlab') {
    return fetchGitLabRepoSnapshot({ owner: source.owner, name: source.name, auditDir, refresh, signal });
  }

  if (source.kind === 'zenodo' && source.recordId) {
    return fetchZenodoArchiveSnapshot({ recordId: source.recordId, url: source.url, auditDir, refresh, signal });
  }

  if (source.kind === 'zip-url') {
    const safe = pdfUrl(source.url);
    if (!safe) throw new Error('Unsafe archive URL.');
    const bytes = await downloadDocument(safe, AbortSignal.any([signal, AbortSignal.timeout(25_000)]), {
      maxBytes: 20 * 1024 * 1024,
      types: ['application/zip', 'application/octet-stream', 'application/x-zip-compressed'],
    });
    await mkdir(auditDir, { recursive: true });
    const zipPath = join(auditDir, 'remote-artifact.zip');
    await writeFile(zipPath, bytes);
    return extractZipFileToSnapshot({
      zipPath,
      auditDir,
      kind: 'zip-url',
      owner: source.owner,
      name: source.name,
      url: source.url,
      signal,
    });
  }

  if (source.kind === 'figshare') {
    throw new Error(`Figshare (${source.url}) blocks automated downloads with a browser challenge. Download the code .zip from Figshare and drop it in the Upload ZIP button above to audit it.`);
  }

  throw new Error(`Automatic fetching from ${source.kind} is not supported yet. Paste a GitHub, GitLab, Zenodo, or .zip link, or upload the code archive directly.`);
}

async function fetchGitLabRepoSnapshot(input: {
  owner: string;
  name: string;
  auditDir: string;
  refresh?: boolean;
  signal: AbortSignal;
}): Promise<RepoSnapshotMeta> {
  const { owner, name, auditDir, refresh = false, signal } = input;
  const metaPath = join(auditDir, 'repo-meta.json');
  const repoDir = resolve(join(auditDir, 'repo'));
  const encodedProject = encodeURIComponent(`${owner}/${name}`);

  if (!refresh) {
    try {
      const existing = JSON.parse(await readFile(metaPath, 'utf8')) as RepoSnapshotMeta;
      if (existing.fullName.toLowerCase() === `${owner}/${name}`.toLowerCase() && existing.filesInspected > 0) return existing;
    } catch { /* fetch fresh */ }
  }

  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  const projRes = await fetch(`https://gitlab.com/api/v4/projects/${encodedProject}`, { signal: deadline });
  if (!projRes.ok) throw new Error(`GitLab project ${owner}/${name} could not be accessed (HTTP ${projRes.status}).`);
  const proj = (await projRes.json()) as { default_branch?: string; web_url?: string };
  const branch = proj.default_branch || 'main';

  const treeRes = await fetch(`https://gitlab.com/api/v4/projects/${encodedProject}/repository/tree?recursive=true&per_page=100&ref=${encodeURIComponent(branch)}`, { signal: deadline });
  if (!treeRes.ok) throw new Error(`Could not list GitLab files (HTTP ${treeRes.status}).`);
  const items = (await treeRes.json()) as Array<{ path?: string; type?: string }>;
  const blobs = items.filter((i): i is { path: string; type: 'blob' } => i.type === 'blob' && typeof i.path === 'string');
  const ranked = selectDiverseTopFiles(
    blobs.map(b => ({ item: b, score: scoreRepoFilePath(b.path, 5000, name) })),
    40,
    name,
  ).map(e => e.item);

  await mkdir(repoDir, { recursive: true });
  const downloaded: string[] = [];
  for (let i = 0; i < ranked.length; i += 6) {
    await Promise.allSettled(
      ranked.slice(i, i + 6).map(async ({ path }) => {
        if (path.includes('..') || path.startsWith('/')) return;
        const dest = resolve(join(repoDir, path));
        if (!isInside(repoDir, dest)) return;
        const rawUrl = `https://gitlab.com/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/-/raw/${encodeURIComponent(branch)}/${path.split('/').map(encodeURIComponent).join('/')}`;
        const r = await fetch(rawUrl, { signal: AbortSignal.any([deadline, AbortSignal.timeout(10_000)]) });
        if (!r.ok) return;
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.byteLength > 120_000 || buf.includes(0)) return;
        await mkdir(dirname(dest), { recursive: true });
        await writeFile(dest, buf);
        downloaded.push(path);
      }),
    );
  }

  downloaded.sort();
  const meta: RepoSnapshotMeta = {
    kind: 'gitlab',
    owner,
    name,
    fullName: `${owner}/${name}`,
    url: proj.web_url || `https://gitlab.com/${owner}/${name}`,
    defaultBranch: branch,
    totalRepoFiles: blobs.length,
    filesInspected: downloaded.length,
    downloadedFiles: downloaded,
    fetchedAt: new Date().toISOString(),
  };
  await writeFile(metaPath, JSON.stringify(meta, null, 2), 'utf8');
  return meta;
}

async function fetchZenodoArchiveSnapshot(input: {
  recordId: string;
  url: string;
  auditDir: string;
  refresh?: boolean;
  signal: AbortSignal;
}): Promise<RepoSnapshotMeta> {
  const { recordId, url, auditDir, refresh = false, signal } = input;
  const metaPath = join(auditDir, 'repo-meta.json');
  if (!refresh) {
    try {
      const existing = JSON.parse(await readFile(metaPath, 'utf8')) as RepoSnapshotMeta;
      if (existing.kind === 'zenodo' && existing.name === recordId && existing.filesInspected > 0) return existing;
    } catch { /* fetch fresh */ }
  }

  const deadline = AbortSignal.any([signal, AbortSignal.timeout(35_000)]);
  const recRes = await fetch(`https://zenodo.org/api/records/${encodeURIComponent(recordId)}`, { signal: deadline });
  if (!recRes.ok) throw new Error(`Zenodo record ${recordId} could not be fetched (HTTP ${recRes.status}).`);
  const rec = (await recRes.json()) as {
    files?: Array<{ key?: string; size?: number; links?: { self?: string } }>;
  };
  const zips = (rec.files ?? [])
    .filter(f => typeof f.key === 'string' && /\.zip$/i.test(f.key) && typeof f.size === 'number' && f.size > 0 && f.size <= 25 * 1024 * 1024 && f.links?.self)
    .sort((a, b) => (a.size ?? 0) - (b.size ?? 0));

  const chosen = zips[0];
  if (!chosen?.links?.self) {
    throw new Error(`Zenodo record ${recordId} has no code .zip archive under 25 MB.`);
  }
  const zipRes = await fetch(chosen.links.self, { signal: deadline });
  if (!zipRes.ok) throw new Error(`Failed to download Zenodo archive (${zipRes.status}).`);
  const bytes = new Uint8Array(await zipRes.arrayBuffer());
  await mkdir(auditDir, { recursive: true });
  const zipPath = join(auditDir, 'zenodo-artifact.zip');
  await writeFile(zipPath, bytes);

  return extractZipFileToSnapshot({
    zipPath,
    auditDir,
    kind: 'zenodo',
    owner: 'zenodo',
    name: `${recordId}/${chosen.key}`,
    url,
    signal,
  });
}

export async function fetchGitHubRepoSnapshot(input: {
  owner: string;
  name: string;
  auditDir: string;
  refresh?: boolean;
  signal: AbortSignal;
}): Promise<RepoSnapshotMeta> {
  const { owner, name, auditDir, refresh = false, signal } = input;
  const metaPath = join(auditDir, 'repo-meta.json');
  const repoDir = resolve(join(auditDir, 'repo'));

  if (!refresh) {
    try {
      const existing = JSON.parse(await readFile(metaPath, 'utf8')) as RepoSnapshotMeta;
      if (existing.fullName.toLowerCase() === `${owner}/${name}`.toLowerCase() && existing.filesInspected > 0) {
        return existing;
      }
    } catch {
      // Fetch fresh snapshot
    }
  }

  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  const repoRes = await fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`, {
    headers: githubHeaders(),
    signal: deadline,
  });
  if (repoRes.status === 404) {
    throw new Error(`Repository ${owner}/${name} was not found or is private on GitHub.`);
  }
  if (repoRes.status === 403) {
    throw new Error('GitHub API rate limit reached. Add GITHUB_TOKEN in .env or try again shortly.');
  }
  if (!repoRes.ok) {
    throw new Error(`GitHub API returned HTTP ${repoRes.status} for ${owner}/${name}.`);
  }
  const repoJson = (await repoRes.json()) as { default_branch?: string; full_name?: string; html_url?: string };
  const defaultBranch = repoJson.default_branch || 'main';
  const fullName = repoJson.full_name || `${owner}/${name}`;

  const treeRes = await fetch(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/git/trees/${encodeURIComponent(defaultBranch)}?recursive=1`,
    { headers: githubHeaders(), signal: deadline },
  );
  if (!treeRes.ok) {
    throw new Error(`Could not list repository files for ${fullName} (HTTP ${treeRes.status}).`);
  }
  const treeJson = (await treeRes.json()) as {
    tree?: Array<{ path?: string; type?: string; size?: number }>;
  };
  const blobs = (treeJson.tree ?? []).filter(
    (item): item is { path: string; type: 'blob'; size: number } =>
      item.type === 'blob' && typeof item.path === 'string' && typeof item.size === 'number',
  );

  const ranked = selectDiverseTopFiles(
    blobs.map(blob => ({ item: blob, score: scoreRepoFilePath(blob.path, blob.size, name) })),
    45,
    name,
  ).map(e => ({ blob: e.item, score: e.score }));

  await mkdir(repoDir, { recursive: true });
  const downloaded: string[] = [];

  const BATCH = 6;
  for (let i = 0; i < ranked.length; i += BATCH) {
    deadline.throwIfAborted();
    const slice = ranked.slice(i, i + BATCH);
    await Promise.allSettled(
      slice.map(async ({ blob }) => {
        if (blob.path.includes('..') || blob.path.startsWith('/')) return;
        const dest = resolve(join(repoDir, blob.path));
        if (!isInside(repoDir, dest)) return;
        const encodedPath = blob.path.split('/').map(encodeURIComponent).join('/');
        const rawUrl = `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/${encodeURIComponent(defaultBranch)}/${encodedPath}`;
        const fileRes = await fetch(rawUrl, {
          headers: { 'User-Agent': 'OpenPapers/0.1 (read-only paper verification)' },
          signal: AbortSignal.any([deadline, AbortSignal.timeout(10_000)]),
        });
        if (!fileRes.ok) return;
        const buf = Buffer.from(await fileRes.arrayBuffer());
        if (buf.byteLength > 120_000 || buf.includes(0)) return;
        await mkdir(dirname(dest), { recursive: true });
        await writeFile(dest, buf);
        downloaded.push(blob.path);
      }),
    );
  }

  downloaded.sort();
  const meta: RepoSnapshotMeta = {
    kind: 'github',
    owner,
    name,
    fullName,
    url: repoJson.html_url || `https://github.com/${fullName}`,
    defaultBranch,
    totalRepoFiles: blobs.length,
    filesInspected: downloaded.length,
    downloadedFiles: downloaded,
    fetchedAt: new Date().toISOString(),
  };
  await writeFile(metaPath, JSON.stringify(meta, null, 2), 'utf8');
  return meta;
}
