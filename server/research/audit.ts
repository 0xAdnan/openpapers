import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  AuditCategorySchema,
  AuditVerdictSchema,
  PaperAuditResponseSchema,
  type PaperAuditClaim,
  type PaperAuditResponse,
  type ResearchPaper,
} from '../../shared/research.ts';
import {
  discoverPaperCodeSources,
  extractUploadedZipSnapshot,
  fetchCodeSourceSnapshot,
  parseCodeSourceUrl,
  resolveProjectPageLinks,
  type ParsedCodeSource,
  type RepoSnapshotMeta,
} from './audit-repo.ts';
import { deepenPaperPdf, loadPaperPages, searchPages, type PaperPage } from './corpus.ts';
import { LlmError, type LlmClient, type LlmMessage, type LlmToolDefinition } from './llm.ts';
import { pythonSubprocessSemaphore } from './semaphore.ts';
import { isInside } from '../paths.ts';

const execFileAsync = promisify(execFile);

const STATIC_LIMITATIONS =
  'Static code inspection only — repository code is never executed. Results reflect the inspected public files on the default branch and cannot confirm numerical reproducibility, private weights, or code living in other branches or repositories.';

interface AstSymbol {
  id: string;
  label: string;
  file: string;
  line: number | null;
  callerCount: number;
  calleeCount: number;
  sampleCallers: string[];
  sampleCallees: string[];
}

interface AstAnalysis {
  ok: boolean;
  filesCount: number;
  symbolsCount: number;
  edgesCount: number;
  languages: string[];
  stubs: Array<{ file: string; line: number; text: string }>;
  configFiles: string[];
  entryPoints: string[];
  unwiredSymbols?: AstSymbol[];
  symbols: AstSymbol[];
}

async function runAstAnalysis(auditDir: string, signal: AbortSignal): Promise<AstAnalysis> {
  const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
  const localVenv = `${repoRoot}.venv/bin/python`;
  const pythonPath = process.env.GRAPHIFY_PYTHON ?? (existsSync(localVenv) ? localVenv : 'python3');
  const scriptPath = fileURLToPath(new URL('./audit_graph.py', import.meta.url));
  return pythonSubprocessSemaphore.run(async () => {
    const { stdout } = await execFileAsync(pythonPath, [scriptPath, '--workspace', auditDir], {
      timeout: 70_000,
      maxBuffer: 16 * 1024 * 1024,
      signal,
      env: process.env,
    });
    const line = stdout.trim().split('\n').at(-1) ?? '{}';
    return JSON.parse(line) as AstAnalysis;
  }, signal);
}

async function readSafeRepoSlice(repoDir: string, relPath: string, startLine = 1, endLine = 90): Promise<{ ok: boolean; content?: string; error?: string }> {
  const clean = relPath.replace(/^\/+/, '').replace(/^repo\//, '');
  if (!clean || clean.includes('..')) return { ok: false, error: 'Invalid file path.' };
  const target = resolve(join(repoDir, clean));
  if (!isInside(repoDir, target)) return { ok: false, error: 'Path outside repository.' };
  try {
    const raw = await readFile(target, 'utf8');
    const lines = raw.split('\n');
    const s = Math.max(1, Math.min(lines.length, startLine));
    const e = Math.max(s, Math.min(lines.length, Math.min(endLine, s + 110)));
    const numbered = lines.slice(s - 1, e).map((line, i) => `${s + i}: ${line}`).join('\n');
    return { ok: true, content: numbered.slice(0, 6000) };
  } catch {
    return { ok: false, error: `File "${clean}" was not found in the inspected snapshot.` };
  }
}

async function searchRepoText(repoDir: string, files: string[], query: string): Promise<Array<{ file: string; line: number; text: string }>> {
  const needle = query.trim().toLowerCase();
  if (needle.length < 2) return [];
  const hits: Array<{ file: string; line: number; text: string }> = [];
  for (const rel of files) {
    try {
      const text = await readFile(join(repoDir, rel), 'utf8');
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(needle)) {
          hits.push({ file: rel, line: i + 1, text: lines[i].trim().slice(0, 200) });
          if (hits.length >= 25) return hits;
        }
      }
    } catch {
      // Skip unreadable
    }
  }
  return hits;
}

const AUDIT_TOOLS: LlmToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'read_repo_file',
      description: 'Read numbered lines from a file in the repository snapshot to inspect exact implementation, hyperparameters, losses, or evaluation logic.',
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', description: 'Relative path from the repository root (e.g. train.py or configs/default.yaml).' },
          startLine: { type: 'integer', minimum: 1 },
          endLine: { type: 'integer', minimum: 1 },
        },
        required: ['file'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_repo',
      description: 'Case-insensitive text search across all inspected repository files (useful for checking hyperparameter names, benchmarks, loss functions, or module names).',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Term, symbol, benchmark name, or parameter to search for.' },
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'inspect_symbol',
      description: 'Look up a class or function in the repository call graph to see its exact file:line, who calls it, and what it calls (catches unwired/dead implementations).',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Class or function name to inspect.' },
        },
        required: ['name'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_paper_page',
      description: 'Read a specific page of the paper PDF to verify exact wording, equations, hyperparameters, or benchmark lists.',
      parameters: {
        type: 'object',
        properties: {
          page: { type: 'integer', minimum: 1 },
        },
        required: ['page'],
        additionalProperties: false,
      },
    },
  },
];

const RawLlmAuditSchema = z.object({
  overview: z.string().min(10).max(1600),
  claims: z.array(z.object({
    category: AuditCategorySchema,
    claim: z.string().min(5).max(600),
    paperPage: z.number().int().min(1).nullable().optional(),
    paperQuote: z.string().max(600).optional(),
    verdict: AuditVerdictSchema,
    explanation: z.string().min(5).max(1200),
    evidence: z.array(z.object({
      file: z.string().max(300),
      line: z.number().int().min(1).optional(),
      symbol: z.string().max(200).optional(),
      snippet: z.string().max(1200).optional(),
      calledInPipeline: z.boolean().optional(),
    })).max(4).default([]),
  })).min(1).max(14),
});

function extractJsonObject(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = (fenced ? fenced[1] : text).trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('No JSON object found in audit response.');
  return JSON.parse(candidate.slice(start, end + 1));
}

function summarizeVerdicts(claims: PaperAuditClaim[]) {
  return {
    matched: claims.filter(c => c.verdict === 'matched').length,
    differs: claims.filter(c => c.verdict === 'differs').length,
    unwired: claims.filter(c => c.verdict === 'unwired').length,
    notFound: claims.filter(c => c.verdict === 'not_found').length,
    unverifiable: claims.filter(c => c.verdict === 'unverifiable').length,
  };
}

function attachGitHubUrls(
  claims: PaperAuditClaim[],
  repo: RepoSnapshotMeta,
  validFiles: Set<string>,
): PaperAuditClaim[] {
  return claims.map((c, idx) => ({
    ...c,
    id: `claim-${idx + 1}`,
    evidence: c.evidence
      .map(ev => {
        const cleanFile = ev.file.replace(/^\/+/, '').replace(/^repo\//, '');
        if (!validFiles.has(cleanFile)) return null;
        const encoded = cleanFile.split('/').map(encodeURIComponent).join('/');
        let githubUrl: string | undefined;
        if (repo.kind === 'github') {
          githubUrl = `${repo.url}/blob/${encodeURIComponent(repo.defaultBranch)}/${encoded}${ev.line ? `#L${ev.line}` : ''}`;
        } else if (repo.kind === 'gitlab') {
          githubUrl = `${repo.url}/-/blob/${encodeURIComponent(repo.defaultBranch)}/${encoded}${ev.line ? `#L${ev.line}` : ''}`;
        }
        return { ...ev, file: cleanFile, ...(githubUrl ? { githubUrl } : {}) };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null),
  }));
}

async function buildStaticFallbackAudit(input: {
  paper: ResearchPaper;
  repo: RepoSnapshotMeta;
  repoDir: string;
  ast: AstAnalysis;
  pages: PaperPage[];
}): Promise<{ overview: string; claims: PaperAuditClaim[] }> {
  const { paper, repo, repoDir, ast, pages } = input;
  const claims: PaperAuditClaim[] = [];
  const validFiles = new Set(repo.downloadedFiles);

  // 1. Check paper benchmarks against repo text
  for (const bench of paper.benchmarks.slice(0, 5)) {
    const hits = await searchRepoText(repoDir, repo.downloadedFiles, bench);
    const codeHits = hits.filter(h => !h.file.toLowerCase().startsWith('readme'));
    const chosen = codeHits[0] ?? hits[0];
    claims.push({
      id: `bench-${claims.length + 1}`,
      category: 'benchmarks',
      claim: `Paper references evaluation benchmark "${bench}".`,
      paperPage: pages.length ? (searchPages(pages, bench, 1)[0]?.page ?? 1) : null,
      verdict: codeHits.length ? 'matched' : hits.length ? 'unwired' : 'not_found',
      explanation: codeHits.length
        ? `Referenced directly in code at ${chosen.file}:${chosen.line}.`
        : hits.length
          ? `Mentioned in documentation (${chosen.file}:${chosen.line}), but no matching evaluation code was found in the inspected source files.`
          : `No reference to "${bench}" was found in the ${repo.filesInspected} inspected repository files.`,
      evidence: chosen ? [{ file: chosen.file, line: chosen.line, snippet: chosen.text }] : [],
    });
  }

  // 2. Check for NotImplementedError / TODO stubs in core implementation files
  if (ast.stubs.length) {
    const first = ast.stubs[0];
    claims.push({
      id: `stub-${claims.length + 1}`,
      category: 'architecture',
      claim: 'All claimed components are completely implemented without placeholder stubs.',
      paperPage: null,
      verdict: 'unwired',
      explanation: `Detected ${ast.stubs.length} stub or TODO marker(s) in inspected source files (e.g. ${first.file}:${first.line}).`,
      evidence: ast.stubs.slice(0, 3).map(s => ({ file: s.file, line: s.line, snippet: s.text })),
    });
  }

  // 3. Check training / evaluation entry points
  const hasTrain = ast.entryPoints.some(f => /train/i.test(f));
  const hasEval = ast.entryPoints.some(f => /eval|test|bench|infer|generate|predict/i.test(f));
  claims.push({
    id: `entry-train`,
    category: 'algorithm',
    claim: 'Repository provides training scripts for the proposed method.',
    paperPage: null,
    verdict: hasTrain ? 'matched' : 'not_found',
    explanation: hasTrain
      ? `Found training entry point(s): ${ast.entryPoints.filter(f => /train/i.test(f)).slice(0, 3).join(', ')}.`
      : 'No training script was detected among inspected files (the release may be inference-only or incomplete).',
    evidence: ast.entryPoints.filter(f => /train/i.test(f)).slice(0, 2).map(file => ({ file })),
  });
  claims.push({
    id: `entry-eval`,
    category: 'benchmarks',
    claim: 'Repository provides evaluation or inference scripts.',
    paperPage: null,
    verdict: hasEval ? 'matched' : 'not_found',
    explanation: hasEval
      ? `Found evaluation/inference entry point(s): ${ast.entryPoints.filter(f => /eval|test|bench|infer|generate|predict/i.test(f)).slice(0, 3).join(', ')}.`
      : 'No evaluation or inference entry point was detected among inspected files.',
    evidence: ast.entryPoints.filter(f => /eval|test|bench|infer|generate|predict/i.test(f)).slice(0, 2).map(file => ({ file })),
  });

  // 4. Config / hyperparameter presence
  claims.push({
    id: `configs`,
    category: 'hyperparameters',
    claim: 'Hyperparameters and configuration files are provided alongside the code.',
    paperPage: null,
    verdict: ast.configFiles.length ? 'matched' : 'unverifiable',
    explanation: ast.configFiles.length
      ? `Found ${ast.configFiles.length} configuration file(s): ${ast.configFiles.slice(0, 4).join(', ')}. Connect a model to compare exact paper values against these configs.`
      : 'No standalone config files (.yaml/.json/.toml) were found; hyperparameters may be passed as CLI flags or hardcoded.',
    evidence: ast.configFiles.slice(0, 2).map(file => ({ file })),
  });

  const finalClaims = attachGitHubUrls(claims, repo, validFiles);
  return {
    overview: `Static scan mapped ${ast.symbolsCount} symbols and ${ast.edgesCount} code connections across ${repo.filesInspected} files in ${repo.fullName}. Add an API key under Models for full claim-by-claim verification of equations, hyperparameters, and architecture details.`,
    claims: finalClaims,
  };
}

function normalizePaperTitle(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** Exact-title arXiv PDF fallback when OpenAlex's primary conference/journal record is paywalled. */
async function findArxivPdfUrlByTitle(title: string, signal: AbortSignal): Promise<string | null> {
  const target = normalizePaperTitle(title);
  if (target.length < 10) return null;
  try {
    const q = `ti:"${title.replace(/["\r\n]+/g, ' ').trim().slice(0, 180)}"`;
    const res = await fetch(
      `https://export.arxiv.org/api/query?search_query=${encodeURIComponent(q)}&max_results=3`,
      {
        headers: { 'User-Agent': 'OpenPapers/0.1 (paper verification)' },
        signal: AbortSignal.any([signal, AbortSignal.timeout(6_000)]),
      },
    );
    if (!res.ok) return null;
    const xml = await res.text();
    for (const entryMatch of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/gi)) {
      const entry = entryMatch[1];
      const entryTitle = entry.match(/<title>([\s\S]*?)<\/title>/i)?.[1]?.replace(/\s+/g, ' ').trim() ?? '';
      if (normalizePaperTitle(entryTitle) !== target) continue;
      const idRaw = entry.match(/<id>([\s\S]*?)<\/id>/i)?.[1]?.trim() ?? '';
      const arxivId = idRaw.match(/arxiv\.org\/abs\/([0-9]{4}\.[0-9]{4,5}|[a-z-]+\/[0-9]{7})(?:v\d+)?/i)?.[1];
      if (arxivId) return `https://arxiv.org/pdf/${arxivId}`;
    }
    return null;
  } catch {
    return null;
  }
}

export async function runPaperCodeAudit(input: {
  workspaceDir: string;
  paper: ResearchPaper;
  corpusById: Map<string, ResearchPaper>;
  repoUrlOverride?: string;
  uploadedZip?: { bytes: Uint8Array; fileName: string };
  refresh?: boolean;
  llm: LlmClient;
  signal: AbortSignal;
}): Promise<PaperAuditResponse> {
  const { workspaceDir, paper, corpusById, repoUrlOverride, uploadedZip, refresh = false, llm, signal } = input;

  // 1. Ensure paper PDF pages are extracted (using paper.pdfUrl or an exact-title arXiv preprint fallback for paywalled venues)
  let pages = await loadPaperPages(workspaceDir, paper.id);
  let effectivePaper = paper;
  if (!pages?.length) {
    if (!effectivePaper.pdfUrl) {
      const arxivPdf = await findArxivPdfUrlByTitle(paper.title, signal);
      if (arxivPdf) effectivePaper = { ...paper, pdfUrl: arxivPdf };
    }
    if (effectivePaper.pdfUrl) {
      await deepenPaperPdf({
        workspaceDir,
        paper: effectivePaper,
        corpusById,
        signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      }).catch(() => {});
      pages = await loadPaperPages(workspaceDir, paper.id);
    }
  }
  const validPages = pages ?? [];

  // 2. Resolve repository / artifact source (uploaded ZIP, user URL, or auto-discovered from paper + 1-hop project page)
  const discovered = discoverPaperCodeSources(paper, validPages);
  const discoveredUrls = new Set(discovered.map(d => d.url));
  let targetSource: (ParsedCodeSource & { verifiedBy: 'paper-pdf' | 'paper-metadata' | 'datacite-artifact' | 'user-provided' }) | null = null;
  let repoMeta: RepoSnapshotMeta | null = null;
  let auditDir = '';
  let ephemeralAuditDir = '';

  try {
  if (uploadedZip) {
    const zipHash = createHash('sha256').update(paper.id).update(uploadedZip.bytes).digest('hex').slice(0, 12);
    auditDir = resolve(join(workspaceDir, 'audits', `zip-tmp-${zipHash}-${randomBytes(6).toString('hex')}`));
    ephemeralAuditDir = auditDir;
    repoMeta = await extractUploadedZipSnapshot({
      zipBytes: uploadedZip.bytes,
      fileName: uploadedZip.fileName,
      auditDir,
      signal,
    });
    targetSource = {
      kind: 'uploaded-zip',
      owner: repoMeta.owner,
      name: repoMeta.name,
      fullName: repoMeta.fullName,
      url: repoMeta.url,
      verifiedBy: 'user-provided',
    };
  } else {
    if (repoUrlOverride?.trim()) {
      const parsed = parseCodeSourceUrl(repoUrlOverride);
      if (!parsed) {
        throw new Error('Provide a public GitHub, GitLab, Zenodo, Figshare, project page, or .zip URL.');
      }
      targetSource = { ...parsed, verifiedBy: 'user-provided' };
    } else if (discovered.length) {
      targetSource = discovered[0];
    }

    // If the source is a companion project page (e.g., Google Sites / github.io), safely follow 1 hop to find code links
    if (targetSource?.kind === 'project-page') {
      const pageLinks = await resolveProjectPageLinks(targetSource.url, signal, paper.title);
      for (const link of pageLinks) discoveredUrls.add(link.url);
      if (pageLinks.length) {
        targetSource = { ...pageLinks[0], verifiedBy: targetSource.verifiedBy };
      }
    }

    if (!targetSource || targetSource.kind === 'project-page') {
      return {
        ok: false,
        paperId: paper.id,
        paperTitle: paper.title,
        repo: null,
        mode: 'static-only',
        paperSource: validPages.length ? 'pdf' : 'abstract',
        pdfPages: validPages.length,
        summary: { matched: 0, differs: 0, unwired: 0, notFound: 0, unverifiable: 0 },
        overview: 'No directly fetchable code repository was found in this paper’s metadata or PDF. Paste a GitHub, GitLab, Zenodo, or .zip link above, or upload a code .zip archive.',
        claims: [],
        stubs: [],
        configFiles: [],
        entryPoints: [],
        discoveredRepos: [...discoveredUrls].slice(0, 10),
        limitations: STATIC_LIMITATIONS,
        auditedAt: new Date().toISOString(),
      };
    }

    const auditHash = createHash('sha256')
      .update(`${paper.id}:${targetSource.kind}:${targetSource.fullName.toLowerCase()}`)
      .digest('hex')
      .slice(0, 12);
    auditDir = resolve(join(workspaceDir, 'audits', auditHash));
    const resultCachePath = join(auditDir, 'audit-result.json');
    await mkdir(auditDir, { recursive: true });

    if (!refresh) {
      try {
        const cached = PaperAuditResponseSchema.safeParse(JSON.parse(await readFile(resultCachePath, 'utf8')));
        if (cached.success && (cached.data.mode === 'llm-verified' || llm.config.backend === 'none')) {
          return cached.data;
        }
      } catch {
        // Build fresh
      }
    }

    // 3. Fetch bounded read-only snapshot from GitHub, GitLab, Zenodo, or .zip URL
    try {
      repoMeta = await fetchCodeSourceSnapshot({
        source: targetSource,
        auditDir,
        refresh,
        signal,
      });
    } catch (fetchErr) {
      return {
        ok: false,
        paperId: paper.id,
        paperTitle: paper.title,
        repo: null,
        mode: 'static-only',
        paperSource: validPages.length ? 'pdf' : 'abstract',
        pdfPages: validPages.length,
        summary: { matched: 0, differs: 0, unwired: 0, notFound: 0, unverifiable: 0 },
        overview: fetchErr instanceof Error ? fetchErr.message : 'Could not fetch code artifact automatically.',
        claims: [],
        stubs: [],
        configFiles: [],
        entryPoints: [],
        discoveredRepos: [...discoveredUrls].slice(0, 10),
        limitations: STATIC_LIMITATIONS,
        auditedAt: new Date().toISOString(),
      };
    }
  }

  const resultCachePath = join(auditDir, 'audit-result.json');
  const repoDir = resolve(join(auditDir, 'repo'));

  // 4. Run local tree-sitter AST code graph analysis ($0)
  const ast = await runAstAnalysis(auditDir, signal);
  const validFiles = new Set(repoMeta.downloadedFiles);

  // 5. Run Claim-by-Claim verification with active LLM (or static fallback)
  let mode: 'llm-verified' | 'static-only' = 'static-only';
  let usedModel: string | undefined;
  let warning: string | undefined;
  let overview = '';
  let claims: PaperAuditClaim[] = [];

  if (llm.config.backend !== 'none') {
    try {
      // Prepare compact paper context: pages 1-2 + top method/hyperparam/experiment pages
      const keyPages = validPages.length
        ? [
            ...validPages.slice(0, 2),
            ...searchPages(validPages.slice(2), 'architecture method algorithm loss hyperparameter learning rate batch size benchmark dataset evaluation', 5),
          ]
        : [];
      const uniquePages = [...new Map(keyPages.map(p => [p.page, p])).values()].sort((a, b) => a.page - b.page);

      const paperContext = uniquePages.length
        ? uniquePages.map(p => `[Paper Page ${p.page}]\n${p.text.slice(0, 2200)}`).join('\n\n')
        : `Title: ${paper.title}\nAbstract: ${paper.abstract}`;

      // Preload README + first config file for immediate grounding
      const readmeFile = repoMeta.downloadedFiles.find(f => /^readme/i.test(f));
      const readmeSlice = readmeFile ? (await readSafeRepoSlice(repoDir, readmeFile, 1, 90)).content ?? '' : '';
      const configSlices = await Promise.all(
        ast.configFiles.slice(0, 2).map(async f => ({
          file: f,
          text: (await readSafeRepoSlice(repoDir, f, 1, 70)).content ?? '',
        })),
      );
      const entrySlices = llm.config.backend === 'claude-cli'
        ? await Promise.all(
            ast.entryPoints.slice(0, 3).map(async f => ({
              file: f,
              text: (await readSafeRepoSlice(repoDir, f, 1, 100)).content ?? '',
            })),
          )
        : [];

      const codeIndexContext = [
        `Repository: ${repoMeta.fullName} (branch: ${repoMeta.defaultBranch}, ${repoMeta.filesInspected}/${repoMeta.totalRepoFiles} files inspected)`,
        `Languages: ${ast.languages.join(', ') || 'Unknown'}`,
        `Inspected files:\n${repoMeta.downloadedFiles.join('\n')}`,
        `Entry points: ${ast.entryPoints.join(', ') || 'None detected'}`,
        `Config files: ${ast.configFiles.join(', ') || 'None detected'}`,
        ast.stubs.length ? `Detected TODO/NotImplemented stubs:\n${ast.stubs.slice(0, 10).map(s => `- ${s.file}:${s.line}: ${s.text}`).join('\n')}` : '',
        ast.unwiredSymbols?.length ? `Defined symbols with 0 callers in AST call graph (possible unwired components):\n${ast.unwiredSymbols.slice(0, 15).map(s => `- ${s.label} (${s.file}${s.line ? `:${s.line}` : ''})`).join('\n')}` : '',
        `Top mapped code symbols (file:line, callers/callees):\n${ast.symbols.slice(0, 55).map(s => `- ${s.label} (${s.file}${s.line ? `:${s.line}` : ''}) [callers:${s.callerCount}, callees:${s.calleeCount}]`).join('\n')}`,
        readmeSlice ? `README excerpt (${readmeFile}):\n${readmeSlice.slice(0, 2600)}` : '',
        ...configSlices.filter(c => c.text).map(c => `Config (${c.file}):\n${c.text.slice(0, 1800)}`),
        ...entrySlices.filter(c => c.text).map(c => `Source (${c.file}):\n${c.text.slice(0, 2400)}`),
      ].filter(Boolean).join('\n\n');

      const systemPrompt = [
        'You are a rigorous scientific software auditor comparing a research paper against its public code repository.',
        'Extract 6 to 10 concrete, testable claims from the paper spanning architecture, algorithm/loss, hyperparameters, benchmarks/evaluation, and data/pretrained weights.',
        'Use the code inspection tools (`read_repo_file`, `search_repo`, `inspect_symbol`, `read_paper_page`) to verify each claim against actual lines of code before writing your verdict.',
        'Rules:',
        '- NEVER invent a file path, symbol name, or line number. Only cite files from the inspected list and lines you actually read.',
        '- Classify every claim honestly using ONLY one of: "matched", "differs", "unwired", "not_found", "unverifiable".',
        '- Use "differs" only when code explicitly contradicts a concrete paper claim (e.g. lr=3e-4 vs lr=1e-4, missing loss term, different benchmark split).',
        '- Use "unwired" when a module/function exists in code but has 0 callers in the pipeline or contains NotImplementedError/TODO.',
        '- Use "not_found" when a claimed component/benchmark is absent from the inspected files (note neutrally that it may be omitted or in another repo/branch).',
        '- Use "unverifiable" for runtime accuracy/speedup numbers that require executing training/eval.',
        '- Return ONLY valid JSON matching: { "overview": string, "claims": [{ "category": "architecture"|"algorithm"|"hyperparameters"|"benchmarks"|"data_weights", "claim": string, "paperPage": number|null, "paperQuote": string, "verdict": "matched"|"differs"|"unwired"|"not_found"|"unverifiable", "explanation": string, "evidence": [{ "file": string, "line"?: number, "symbol"?: string, "snippet"?: string, "calledInPipeline"?: boolean }] }] }.',
      ].join('\n');

      const messages: LlmMessage[] = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: `PAPER CONTENT:\n${paperContext}\n\nREPOSITORY STRUCTURE & CODE GRAPH:\n${codeIndexContext}\n\nInspect key files as needed, then output the strict JSON audit.` },
      ];

      let rawText = '';
      const useTools = llm.config.backend !== 'claude-cli';
      const maxTurns = useTools ? 6 : 1;

      for (let turn = 0; turn < maxTurns; turn++) {
        signal.throwIfAborted();
        const isLast = turn === maxTurns - 1;
        const completion = await llm.chat({
          messages,
          tools: useTools && !isLast ? AUDIT_TOOLS : undefined,
          temperature: 0.1,
          maxTokens: 2400,
          signal,
        });
        usedModel = completion.model;

        if (!completion.toolCalls.length) {
          rawText = completion.content;
          break;
        }

        messages.push({ role: 'assistant', content: completion.content || null, tool_calls: completion.toolCalls });

        for (const call of completion.toolCalls) {
          signal.throwIfAborted();
          let args: Record<string, unknown> = {};
          try { args = JSON.parse(call.function.arguments || '{}') as Record<string, unknown>; } catch { args = {}; }
          let out: unknown;
          if (call.function.name === 'read_repo_file') {
            out = await readSafeRepoSlice(
              repoDir,
              String(args.file ?? ''),
              typeof args.startLine === 'number' ? args.startLine : 1,
              typeof args.endLine === 'number' ? args.endLine : 95,
            );
          } else if (call.function.name === 'search_repo') {
            out = await searchRepoText(repoDir, repoMeta.downloadedFiles, String(args.query ?? ''));
          } else if (call.function.name === 'inspect_symbol') {
            const q = String(args.name ?? '').toLowerCase();
            out = ast.symbols.filter(s => s.label.toLowerCase().includes(q)).slice(0, 12);
          } else if (call.function.name === 'read_paper_page') {
            const pg = typeof args.page === 'number' ? args.page : 1;
            const found = validPages.find(p => p.page === pg);
            out = found ? { page: found.page, text: found.text.slice(0, 3200) } : { error: `Page ${pg} unavailable.` };
          } else {
            out = { error: 'Unknown tool' };
          }
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            name: call.function.name,
            content: JSON.stringify(out).slice(0, 10_000),
          });
        }
      }

      if (!rawText) {
        const finalTurn = await llm.chat({
          messages: [...messages, { role: 'user', content: 'Output the final strict JSON audit now.' }],
          temperature: 0.1,
          maxTokens: 2400,
          signal,
        });
        rawText = finalTurn.content;
      }

      const parsed = RawLlmAuditSchema.parse(extractJsonObject(rawText));
      overview = parsed.overview;
      claims = attachGitHubUrls(
        parsed.claims.map((c, i) => ({ ...c, id: `claim-${i + 1}` })),
        repoMeta,
        validFiles,
      );
      mode = 'llm-verified';
    } catch (err) {
      if (signal.aborted) throw err;
      warning = err instanceof LlmError
        ? `${err.message} Showing static code checks instead.`
        : 'Model verification could not be completed. Showing static code checks instead.';
    }
  } else {
    warning = 'Add an API key under Models for full claim-by-claim verification. Showing static code checks.';
  }

  if (mode === 'static-only') {
    const fallback = await buildStaticFallbackAudit({
      paper,
      repo: repoMeta,
      repoDir,
      ast,
      pages: validPages,
    });
    overview = fallback.overview;
    claims = fallback.claims;
  }

  const response: PaperAuditResponse = PaperAuditResponseSchema.parse({
    ok: true,
    paperId: paper.id,
    paperTitle: paper.title,
    repo: {
      owner: repoMeta.owner,
      name: repoMeta.name,
      fullName: repoMeta.fullName,
      url: repoMeta.url,
      defaultBranch: repoMeta.defaultBranch,
      verifiedBy: targetSource.verifiedBy,
      filesInspected: repoMeta.filesInspected,
      totalRepoFiles: repoMeta.totalRepoFiles,
      symbolsMapped: ast.symbolsCount,
      codeEdges: ast.edgesCount,
      languages: ast.languages,
    },
    mode,
    ...(usedModel ? { model: usedModel } : {}),
    paperSource: validPages.length ? 'pdf' : 'abstract',
    pdfPages: validPages.length,
    summary: summarizeVerdicts(claims),
    overview,
    claims,
    stubs: ast.stubs,
    configFiles: ast.configFiles,
    entryPoints: ast.entryPoints,
    discoveredRepos: [...discoveredUrls].slice(0, 10),
    ...(warning ? { warning } : {}),
    limitations: STATIC_LIMITATIONS,
    auditedAt: new Date().toISOString(),
  });

  if (!ephemeralAuditDir) {
    await writeFile(resultCachePath, JSON.stringify(response, null, 2), 'utf8');
  }
  return response;
  } finally {
    if (ephemeralAuditDir) {
      await rm(ephemeralAuditDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
