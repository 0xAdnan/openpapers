import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { ProviderId } from '../../shared/providers.ts';
import {
  ResearchTopicGraphSchema,
  type BuildTopicRequest,
  type LocatePassageResponse,
  type PaperAuditResponse,
  type ResearchAgentStep,
  type ResearchAnswer,
  type ResearchConfig,
  type ResearchPaper,
  type ResearchPathResult,
  type ResearchTopicGraph,
  type ResearchTopicSummary,
} from '../../shared/research.ts';
import type { PaperService } from '../service.ts';
import { ApiError } from '../service.ts';
import type { SemanticService } from '../semantic-service.ts';
import { runTopicAgent } from './agent.ts';
import { runPaperCodeAudit } from './audit.ts';
import {
  deepenPaperPdf,
  gatherTopicPapers,
  getPaperPdfBytes,
  loadPaperPages,
  locateEvidenceInPages,
  readTopicManifest,
  topicSlug,
  writeTopicWorkspace,
  type TopicManifest,
} from './corpus.ts';
import { GraphifyBridge, type GraphifyExplainResult } from './graphify-bridge.ts';
import { ResearchAuthManager } from './auth.ts';
import { createLlmClient, resolveLlmConfig, type LlmClient } from './llm.ts';
import { isInside } from '../paths.ts';

const TOPIC_ID_RE = /^[a-z0-9-]{4,80}$/;

async function measureDirectory(dir: string): Promise<{ bytes: number; newestMs: number }> {
  let bytes = 0;
  let newestMs = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          const info = await stat(full);
          bytes += info.size;
          if (info.mtimeMs > newestMs) newestMs = info.mtimeMs;
        } catch {
          // File disappeared concurrently
        }
      }
    }
  }
  if (newestMs === 0) {
    try {
      newestMs = (await stat(dir)).mtimeMs;
    } catch {
      newestMs = Date.now();
    }
  }
  return { bytes, newestMs };
}

export async function pruneResearchCache(options: {
  rootDir: string;
  maxBytes?: number;
  maxAgeMs?: number;
  activeIds?: Set<string>;
  nowMs?: number;
}): Promise<{ removed: string[]; retainedBytes: number }> {
  const maxBytes = options.maxBytes ?? Math.max(64, Number(process.env.RESEARCH_CACHE_MAX_MB ?? 1024) || 1024) * 1024 * 1024;
  const maxAgeMs = options.maxAgeMs ?? Math.max(1, Number(process.env.RESEARCH_CACHE_MAX_AGE_DAYS ?? 14) || 14) * 24 * 60 * 60 * 1000;
  const active = options.activeIds ?? new Set<string>();
  const nowMs = options.nowMs ?? Date.now();

  let topEntries;
  try {
    topEntries = await readdir(options.rootDir, { withFileTypes: true });
  } catch {
    return { removed: [], retainedBytes: 0 };
  }

  const workspaces: Array<{ id: string; dir: string; bytes: number; newestMs: number; protected: boolean }> = [];
  for (const entry of topEntries) {
    if (!entry.isDirectory()) continue;
    const full = join(options.rootDir, entry.name);
    if (entry.name === '_standalone-audits') {
      // Prune individual audit folders inside _standalone-audits/audits/*
      const auditsParent = join(full, 'audits');
      const sub = await readdir(auditsParent, { withFileTypes: true }).catch(() => []);
      for (const auditEntry of sub) {
        if (!auditEntry.isDirectory()) continue;
        const auditPath = join(auditsParent, auditEntry.name);
        const m = await measureDirectory(auditPath);
        workspaces.push({
          id: `_standalone-audits/audits/${auditEntry.name}`,
          dir: auditPath,
          bytes: m.bytes,
          newestMs: m.newestMs,
          protected: active.has(auditEntry.name) || active.has('_standalone-audits'),
        });
      }
      continue;
    }
    const m = await measureDirectory(full);
    workspaces.push({
      id: entry.name,
      dir: full,
      bytes: m.bytes,
      newestMs: m.newestMs,
      protected: active.has(entry.name),
    });
  }

  const removed: string[] = [];
  const kept: typeof workspaces = [];

  // Pass 1: Evict expired inactive workspaces
  for (const ws of workspaces) {
    if (!ws.protected && nowMs - ws.newestMs > maxAgeMs) {
      await rm(ws.dir, { recursive: true, force: true }).catch(() => {});
      removed.push(ws.id);
    } else {
      kept.push(ws);
    }
  }

  // Pass 2: Enforce total byte budget, evicting oldest inactive workspaces first
  kept.sort((a, b) => a.newestMs - b.newestMs || a.id.localeCompare(b.id));
  let totalBytes = kept.reduce((sum, w) => sum + w.bytes, 0);
  for (const ws of kept) {
    if (totalBytes <= maxBytes) break;
    if (ws.protected) continue;
    await rm(ws.dir, { recursive: true, force: true }).catch(() => {});
    removed.push(ws.id);
    totalBytes = Math.max(0, totalBytes - ws.bytes);
  }

  return { removed, retainedBytes: totalBytes };
}

export interface ResearchServiceOptions {
  cacheDirectory: string;
  service: PaperService;
  semanticService: SemanticService;
  defaultProvider: ProviderId;
  semanticEnabled: boolean;
  bridge?: GraphifyBridge;
  llm?: LlmClient;
}

export class ResearchService {
  private readonly rootDir: string;
  private readonly bridge: GraphifyBridge;
  private readonly llmOverride?: LlmClient;
  private readonly inflightBuilds = new Map<string, Promise<ResearchTopicGraph>>();
  private readonly activeAudits = new Set<string>();
  private pruning = false;
  readonly auth: ResearchAuthManager;

  constructor(private readonly options: ResearchServiceOptions) {
    this.rootDir = resolve(join(options.cacheDirectory, 'research'));
    this.bridge = options.bridge ?? new GraphifyBridge();
    this.llmOverride = options.llm;
    this.auth = new ResearchAuthManager(options.cacheDirectory);
  }

  private schedulePrune() {
    if (this.pruning) return;
    this.pruning = true;
    const activeIds = new Set<string>([...this.inflightBuilds.keys(), ...this.activeAudits]);
    void pruneResearchCache({ rootDir: this.rootDir, activeIds })
      .catch(() => {})
      .finally(() => { this.pruning = false; });
  }

  private llm(override?: LlmClient): LlmClient {
    return override ?? this.llmOverride ?? createLlmClient(resolveLlmConfig());
  }

  private workspaceDir(topicId: string): string {
    if (!TOPIC_ID_RE.test(topicId)) throw new ApiError(400, 'Invalid topic ID');
    const dir = resolve(join(this.rootDir, topicId));
    if (!isInside(this.rootDir, dir) && dir !== this.rootDir) {
      throw new ApiError(400, 'Invalid topic ID');
    }
    return dir;
  }

  private graphJsonPath(workspaceDir: string): string {
    return join(workspaceDir, 'graphify-out', 'graph.json');
  }

  private topicPayloadPath(workspaceDir: string): string {
    return join(workspaceDir, 'topic-graph.json');
  }

  async config(): Promise<ResearchConfig> {
    const version = await this.bridge.version();
    const llmConfig = this.llm().config;
    return {
      available: version !== null,
      graphifyVersion: version,
      llmConfigured: llmConfig.backend !== 'none',
      llmBackend: llmConfig.backend === 'none' ? null : llmConfig.backend,
      llmModel: llmConfig.model ?? null,
      defaultPaperLimit: 14,
    };
  }

  async listTopics(): Promise<ResearchTopicSummary[]> {
    try {
      const entries = await readdir(this.rootDir, { withFileTypes: true });
      const results: ResearchTopicSummary[] = [];
      for (const entry of entries) {
        if (!entry.isDirectory() || !TOPIC_ID_RE.test(entry.name)) continue;
        const graph = await this.getTopic(entry.name).catch(() => null);
        if (!graph) continue;
        results.push({
          topicId: graph.meta.topicId,
          topic: graph.meta.topic,
          paperCount: graph.meta.paperCount,
          nodeCount: graph.meta.nodeCount,
          edgeCount: graph.meta.edgeCount,
          communityCount: graph.meta.communityCount,
          extractionMode: graph.meta.extractionMode,
          updatedAt: graph.meta.updatedAt,
        });
      }
      return results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 24);
    } catch {
      return [];
    }
  }

  async getTopic(topicId: string): Promise<ResearchTopicGraph | null> {
    const dir = this.workspaceDir(topicId);
    try {
      const raw = await readFile(this.topicPayloadPath(dir), 'utf8');
      const parsed = ResearchTopicGraphSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  async buildTopic(
    request: BuildTopicRequest,
    signal: AbortSignal,
    onProgress?: (stage: string, detail: string) => void,
    llmOverride?: LlmClient,
  ): Promise<ResearchTopicGraph> {
    const version = await this.bridge.version();
    if (!version) {
      throw new ApiError(503, 'Graphify Python runtime is not installed. Create .venv and install graphifyy.');
    }

    const provider = request.provider ?? this.options.defaultProvider;
    if (provider === 'semantic-scholar' && !this.options.semanticEnabled) {
      throw new ApiError(503, 'Semantic Scholar is disabled until S2_API_KEY is configured.');
    }

    const paperLimit = request.paperLimit ?? 14;
    const mode = request.mode ?? 'auto';
    const seedPaperIds = request.seedPaperIds ?? [];
    const topicId = topicSlug(request.topic, provider, seedPaperIds);
    const dir = this.workspaceDir(topicId);

    if (!request.refresh) {
      const existing = await this.getTopic(topicId);
      if (existing && existing.meta.paperCount >= Math.min(4, paperLimit) && (mode !== 'llm' || existing.meta.extractionMode === 'graphify-llm')) {
        onProgress?.('cached', `Loaded cached knowledge graph for "${existing.meta.topic}".`);
        return existing;
      }
    }

    const inflight = this.inflightBuilds.get(topicId);
    if (inflight) return inflight;

    const run = (async () => {
      await mkdir(dir, { recursive: true });
      onProgress?.('search', `Finding relevant papers for "${request.topic}"...`);

      const papers = await gatherTopicPapers({
        topic: request.topic,
        provider,
        paperLimit,
        seedPaperIds,
        service: this.options.service,
        semanticService: this.options.semanticService,
        signal,
      });

      if (!papers.length) {
        throw new ApiError(404, `No papers were found for "${request.topic}". Try a broader or more standard research term.`);
      }

      onProgress?.('corpus', `Prepared ${papers.length} papers with citations and benchmarks. Building topic map...`);

      const manifest: TopicManifest = {
        topicId,
        topic: request.topic,
        provider,
        builtAt: new Date().toISOString(),
        papers,
      };
      await writeTopicWorkspace(dir, manifest);

      const llmConfig = this.llm(llmOverride).config;
      onProgress?.('graphify', 'Mapping concepts and research themes...');

      const graph = await this.bridge.build({
        workspaceDir: dir,
        mode,
        llm: llmConfig,
        signal,
      });

      await writeFile(this.topicPayloadPath(dir), JSON.stringify(graph, null, 2), 'utf8');
      onProgress?.('done', `Graph ready: ${graph.meta.nodeCount} nodes, ${graph.meta.edgeCount} edges, ${graph.meta.communityCount} themes.`);
      return graph;
    })();

    this.inflightBuilds.set(topicId, run);
    try {
      return await run;
    } finally {
      this.inflightBuilds.delete(topicId);
      this.schedulePrune();
    }
  }

  async deepenPapers(
    topicId: string,
    paperIds: string[],
    signal: AbortSignal,
    llmOverride?: LlmClient,
  ): Promise<{ graph: ResearchTopicGraph; results: Array<{ paperId: string; ok: boolean; pages: number; reason?: string }> }> {
    const dir = this.workspaceDir(topicId);
    const manifest = await readTopicManifest(dir);
    if (!manifest) throw new ApiError(404, 'Topic workspace not found.');

    const byId = new Map(manifest.papers.map(p => [p.id, p]));
    const results: Array<{ paperId: string; ok: boolean; pages: number; reason?: string }> = [];
    let anyDeepened = false;

    for (const pid of paperIds.slice(0, 5)) {
      const paper = byId.get(pid);
      if (!paper) {
        results.push({ paperId: pid, ok: false, pages: 0, reason: 'Paper is not in this topic workspace.' });
        continue;
      }
      const res = await deepenPaperPdf({ workspaceDir: dir, paper, corpusById: byId, signal });
      if (res.ok) anyDeepened = true;
      results.push({ paperId: pid, ...res });
    }

    await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

    const current = await this.getTopic(topicId);
    if (!anyDeepened && current) {
      return { graph: current, results };
    }

    const graph = await this.bridge.build({
      workspaceDir: dir,
      mode: current?.meta.extractionMode === 'graphify-llm' ? 'auto' : 'auto',
      llm: this.llm(llmOverride).config,
      signal,
    });
    await writeFile(this.topicPayloadPath(dir), JSON.stringify(graph, null, 2), 'utf8');
    return { graph, results };
  }

  async tracePath(topicId: string, from: string, to: string, signal: AbortSignal): Promise<ResearchPathResult> {
    const dir = this.workspaceDir(topicId);
    const graph = await this.getTopic(topicId);
    if (!graph) throw new ApiError(404, 'Topic workspace not found.');
    return this.bridge.path({ graphPath: this.graphJsonPath(dir), from, to, signal });
  }

  async explainNode(topicId: string, node: string, signal: AbortSignal): Promise<GraphifyExplainResult> {
    const dir = this.workspaceDir(topicId);
    const graph = await this.getTopic(topicId);
    if (!graph) throw new ApiError(404, 'Topic workspace not found.');
    return this.bridge.explain({ graphPath: this.graphJsonPath(dir), node, signal });
  }

  async getPaperPdf(topicId: string, paperId: string, signal: AbortSignal): Promise<{ bytes: Uint8Array; filename: string }> {
    const dir = this.workspaceDir(topicId);
    const manifest = await readTopicManifest(dir);
    if (!manifest) throw new ApiError(404, 'Topic workspace not found.');
    const paper = manifest.papers.find(p => p.id === paperId);
    if (!paper) throw new ApiError(404, 'Paper not found in this topic.');
    if (!paper.pdfUrl) throw new ApiError(404, 'No open-access PDF URL is available for this paper.');
    try {
      const bytes = await getPaperPdfBytes({ workspaceDir: dir, paper, signal });
      return { bytes, filename: `${paper.id.replace(/[^A-Za-z0-9_-]/g, '_')}.pdf` };
    } catch (error) {
      throw new ApiError(502, error instanceof Error ? error.message : 'Could not fetch paper PDF.');
    }
  }

  async locatePaperPassage(
    topicId: string,
    paperId: string,
    query: string,
    preferredPages: number[] = [],
    signal: AbortSignal,
  ): Promise<LocatePassageResponse> {
    const dir = this.workspaceDir(topicId);
    const manifest = await readTopicManifest(dir);
    if (!manifest) throw new ApiError(404, 'Topic workspace not found.');
    const byId = new Map(manifest.papers.map(p => [p.id, p]));
    const paper = byId.get(paperId);
    if (!paper) throw new ApiError(404, 'Paper not found in this topic.');

    const pdfApiUrl = `/api/research/topics/${encodeURIComponent(topicId)}/papers/${encodeURIComponent(paper.id)}/pdf`;
    if (!paper.pdfUrl) {
      return {
        ok: false,
        paperId: paper.id,
        title: paper.title,
        totalPages: 0,
        page: 1,
        quote: '',
        terms: [],
        matches: [],
        pdfApiUrl,
        externalPdfUrl: null,
        reason: 'No open-access PDF is linked for this paper.',
      };
    }

    let pages = await loadPaperPages(dir, paper.id);
    let reason: string | undefined;
    if (!pages?.length) {
      const deepened = await deepenPaperPdf({ workspaceDir: dir, paper, corpusById: byId, signal });
      if (deepened.ok) {
        await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
        pages = await loadPaperPages(dir, paper.id);
      } else {
        // Still try to verify PDF bytes exist so the embedded viewer can open the PDF even if text extraction failed.
        try {
          await getPaperPdfBytes({ workspaceDir: dir, paper, signal });
          reason = deepened.reason;
        } catch {
          return {
            ok: false,
            paperId: paper.id,
            title: paper.title,
            totalPages: 0,
            page: 1,
            quote: '',
            terms: [],
            matches: [],
            pdfApiUrl,
            externalPdfUrl: paper.pdfUrl,
            reason: deepened.reason || 'Could not download or read this paper PDF.',
          };
        }
      }
    }

    const validPages = pages ?? [];
    const matches = validPages.length ? locateEvidenceInPages(validPages, query, preferredPages) : [];
    const best = matches[0];
    return {
      ok: true,
      paperId: paper.id,
      title: paper.title,
      totalPages: validPages.length,
      page: best?.page ?? preferredPages[0] ?? 1,
      quote: best?.quote ?? paper.abstract.slice(0, 360),
      terms: best?.terms ?? query.toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length >= 4).slice(0, 12),
      matches,
      pdfApiUrl,
      externalPdfUrl: paper.pdfUrl,
      ...(reason ? { reason } : {}),
    };
  }

  async auditPaperCode(
    topicId: string,
    paperId: string,
    options: { repoUrl?: string; uploadedZip?: { bytes: Uint8Array; fileName: string }; refresh?: boolean },
    signal: AbortSignal,
    llmOverride?: LlmClient,
  ): Promise<PaperAuditResponse> {
    const dir = this.workspaceDir(topicId);
    const manifest = await readTopicManifest(dir);
    if (!manifest) throw new ApiError(404, 'Topic workspace not found.');
    const byId = new Map(manifest.papers.map(p => [p.id, p]));
    const paper = byId.get(paperId);
    if (!paper) throw new ApiError(404, 'Paper not found in this topic.');
    try {
      return await runPaperCodeAudit({
        workspaceDir: dir,
        paper,
        corpusById: byId,
        repoUrlOverride: options.repoUrl,
        uploadedZip: options.uploadedZip,
        refresh: options.refresh,
        llm: this.llm(llmOverride),
        signal,
      });
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(400, err instanceof Error ? err.message : 'Code audit could not be completed.');
    }
  }

  /** Standalone paper-vs-code audit directly from a paper ID (without requiring a topic graph first). */
  async auditStandalonePaper(
    paperId: string,
    options: { repoUrl?: string; uploadedZip?: { bytes: Uint8Array; fileName: string }; refresh?: boolean },
    signal: AbortSignal,
    llmOverride?: LlmClient,
  ): Promise<PaperAuditResponse> {
    const useS2 = paperId.startsWith('S2:');
    if (useS2 && !this.options.semanticEnabled) {
      throw new ApiError(503, 'Semantic Scholar is disabled until S2_API_KEY is configured.');
    }
    const fetched = await (useS2 ? this.options.semanticService : this.options.service).paper(paperId, signal);
    const paper: ResearchPaper = {
      ...fetched.paper,
      role: 'anchor',
      pdfIndexed: false,
      pdfPages: 0,
      benchmarks: [],
    };
    const standaloneDir = resolve(join(this.rootDir, '_standalone-audits'));
    await mkdir(standaloneDir, { recursive: true });
    this.activeAudits.add('_standalone-audits');
    try {
      return await runPaperCodeAudit({
        workspaceDir: standaloneDir,
        paper,
        corpusById: new Map([[paper.id, paper]]),
        repoUrlOverride: options.repoUrl,
        uploadedZip: options.uploadedZip,
        refresh: options.refresh,
        llm: this.llm(llmOverride),
        signal,
      });
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(400, err instanceof Error ? err.message : 'Code audit could not be completed.');
    } finally {
      this.activeAudits.delete('_standalone-audits');
      this.schedulePrune();
    }
  }

  async ask(
    topicId: string,
    input: { question: string; history?: Array<{ role: 'user' | 'assistant'; content: string }>; allowPdfDeepening?: boolean; reasoning?: 'quick' | 'balanced' | 'deep' },
    signal: AbortSignal,
    onStep?: (step: ResearchAgentStep) => void,
    llmOverride?: LlmClient,
  ): Promise<ResearchAnswer> {
    const dir = this.workspaceDir(topicId);
    const graph = await this.getTopic(topicId);
    if (!graph) throw new ApiError(404, 'Topic workspace not found.');

    const activeLlm = this.llm(llmOverride);
    const manifest = await readTopicManifest(dir);
    return runTopicAgent({
      question: input.question,
      history: input.history,
      allowPdfDeepening: input.allowPdfDeepening,
      reasoning: input.reasoning,
      graph,
      graphPath: this.graphJsonPath(dir),
      workspaceDir: dir,
      bridge: this.bridge,
      llm: activeLlm,
      signal,
      onStep,
      onPaperDeepened: async paper => {
        if (!manifest) return;
        const idx = manifest.papers.findIndex(p => p.id === paper.id);
        if (idx >= 0) {
          manifest.papers[idx] = paper;
          await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
        }
        const updated = await this.bridge.build({
          workspaceDir: dir,
          mode: 'auto',
          llm: activeLlm.config,
          signal,
        }).catch(() => null);
        if (updated) {
          await writeFile(this.topicPayloadPath(dir), JSON.stringify(updated, null, 2), 'utf8');
        }
      },
    });
  }
}
