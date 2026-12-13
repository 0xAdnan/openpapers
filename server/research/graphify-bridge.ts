import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  ResearchPathResultSchema,
  ResearchTopicGraphSchema,
  type ResearchPathResult,
  type ResearchTopicGraph,
} from '../../shared/research.ts';
import type { LlmConfig } from './llm.ts';
import { pythonSubprocessSemaphore, type SubprocessSemaphore } from './semaphore.ts';

const execFileAsync = promisify(execFile);

const QueryResultSchema = z.object({
  ok: z.literal(true),
  question: z.string(),
  seedIds: z.array(z.string()),
  nodes: z.array(z.object({
    id: z.string(),
    label: z.string(),
    kind: z.string(),
    community: z.number().int(),
    degree: z.number().int(),
    hop: z.number().int(),
    paperIds: z.array(z.string()),
  })),
  edges: z.array(z.object({
    source: z.string(),
    sourceLabel: z.string(),
    target: z.string(),
    targetLabel: z.string(),
    relation: z.string(),
    confidence: z.string(),
    confidenceScore: z.number(),
    layer: z.string(),
    paperId: z.string().nullable().optional(),
  })),
  paperIds: z.array(z.string()),
});
export type GraphifyQueryResult = z.infer<typeof QueryResultSchema>;

const ExplainResultSchema = z.object({
  ok: z.literal(true),
  found: z.boolean(),
  query: z.string().optional(),
  node: z.object({
    id: z.string(),
    label: z.string(),
    kind: z.string(),
    community: z.number().int(),
    degree: z.number().int(),
    paperIds: z.array(z.string()),
    summary: z.string().optional(),
  }).optional(),
  neighbors: z.array(z.object({
    id: z.string(),
    label: z.string(),
    kind: z.string(),
    relation: z.string(),
    confidence: z.string(),
    confidenceScore: z.number(),
    paperId: z.string().nullable().optional(),
  })).optional(),
});
export type GraphifyExplainResult = z.infer<typeof ExplainResultSchema>;

export interface GraphifyBridgeOptions {
  pythonPath?: string;
  runnerPath?: string;
  semaphore?: SubprocessSemaphore;
}

export class GraphifyBridge {
  private readonly pythonPath: string;
  private readonly runnerPath: string;
  private readonly semaphore: SubprocessSemaphore;
  private cachedVersion: string | null | undefined;

  constructor(options: GraphifyBridgeOptions = {}) {
    const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
    const localVenv = `${repoRoot}.venv/bin/python`;
    this.pythonPath = options.pythonPath
      ?? process.env.GRAPHIFY_PYTHON
      ?? (existsSync(localVenv) ? localVenv : 'python3');
    this.runnerPath = options.runnerPath
      ?? fileURLToPath(new URL('./graphify_runner.py', import.meta.url));
    this.semaphore = options.semaphore ?? pythonSubprocessSemaphore;
  }

  private async run(args: string[], options: { timeoutMs?: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {}): Promise<unknown> {
    return this.semaphore.run(async () => {
      const { stdout } = await execFileAsync(this.pythonPath, [this.runnerPath, ...args], {
        timeout: options.timeoutMs ?? 120_000,
        maxBuffer: 24 * 1024 * 1024,
        signal: options.signal,
        env: { ...process.env, ...options.env },
      });
      const trimmed = stdout.trim();
      const lastLine = trimmed.split('\n').at(-1) ?? trimmed;
      return JSON.parse(lastLine);
    }, options.signal);
  }

  async version(): Promise<string | null> {
    if (this.cachedVersion !== undefined) return this.cachedVersion;
    try {
      const data = await this.run(['version'], { timeoutMs: 8_000 }) as { ok?: boolean; version?: string };
      this.cachedVersion = data?.ok && typeof data.version === 'string' ? data.version : null;
    } catch {
      this.cachedVersion = null;
    }
    return this.cachedVersion;
  }

  async build(input: {
    workspaceDir: string;
    mode: 'auto' | 'llm' | 'structural';
    llm: LlmConfig;
    signal?: AbortSignal;
  }): Promise<ResearchTopicGraph> {
    const env: NodeJS.ProcessEnv = {};
    let graphifyBackend: string = input.llm.backend;

    if (input.llm.backend === 'gemini' && input.llm.apiKey) env.GEMINI_API_KEY = input.llm.apiKey;
    if (input.llm.backend === 'claude' && input.llm.apiKey) {
      env.ANTHROPIC_API_KEY = input.llm.apiKey;
      if (input.llm.baseUrl && input.llm.baseUrl !== 'https://api.anthropic.com') env.ANTHROPIC_BASE_URL = input.llm.baseUrl;
    }
    if (input.llm.backend === 'deepseek' && input.llm.apiKey) env.DEEPSEEK_API_KEY = input.llm.apiKey;
    if (input.llm.backend === 'openai' && input.llm.apiKey) {
      env.OPENAI_API_KEY = input.llm.apiKey;
      if (input.llm.baseUrl) env.OPENAI_BASE_URL = input.llm.baseUrl;
    }
    if (input.llm.backend === 'ollama' && input.llm.baseUrl) {
      env.OLLAMA_BASE_URL = input.llm.baseUrl.replace(/\/v1$/, '');
    }
    if (input.llm.backend === 'claude-cli') {
      const binDir = input.llm.claudeAuth?.executable ? input.llm.claudeAuth.executable.split('/').slice(0, -1).join('/') : '';
      if (binDir) env.PATH = `${binDir}:${process.env.PATH ?? ''}`;
      if (input.llm.model) env.GRAPHIFY_CLAUDE_CLI_MODEL = input.llm.model;
    }
    if (input.llm.backend === 'chatgpt') {
      // ChatGPT plan tokens use the Responses API; use Graphify's fast structural graph build
      // and run full ChatGPT Responses API agentic synthesis for Q&A.
      graphifyBackend = 'none';
    }

    const args = [
      'build',
      '--workspace', input.workspaceDir,
      '--mode', graphifyBackend === 'none' && input.llm.backend === 'chatgpt' ? 'structural' : input.mode,
      '--backend', graphifyBackend,
      '--timeout', '120',
    ];
    if (input.llm.model && graphifyBackend !== 'none') {
      args.push('--model', input.llm.model);
    }

    const raw = await this.run(args, { timeoutMs: 140_000, signal: input.signal, env }) as {
      ok?: boolean;
      error?: string;
      graph?: unknown;
    };
    if (!raw?.ok || !raw.graph) {
      throw new Error(raw?.error || 'Graphify build failed.');
    }
    return ResearchTopicGraphSchema.parse(raw.graph);
  }

  async query(input: {
    graphPath: string;
    question: string;
    depth?: number;
    maxNodes?: number;
    seeds?: string[];
    signal?: AbortSignal;
  }): Promise<GraphifyQueryResult> {
    const args = [
      'query',
      '--graph', input.graphPath,
      '--question', input.question,
      '--depth', String(input.depth ?? 2),
      '--max-nodes', String(input.maxNodes ?? 26),
    ];
    for (const seed of input.seeds ?? []) {
      args.push('--seed', seed);
    }
    const raw = await this.run(args, { timeoutMs: 15_000, signal: input.signal });
    return QueryResultSchema.parse(raw);
  }

  async path(input: {
    graphPath: string;
    from: string;
    to: string;
    signal?: AbortSignal;
  }): Promise<ResearchPathResult> {
    const raw = await this.run(
      ['path', '--graph', input.graphPath, '--from', input.from, '--to', input.to],
      { timeoutMs: 15_000, signal: input.signal },
    ) as { ok?: boolean; path?: unknown; error?: string };
    if (!raw?.ok || !raw.path) throw new Error(raw?.error || 'Path query failed.');
    return ResearchPathResultSchema.parse(raw.path);
  }

  async explain(input: {
    graphPath: string;
    node: string;
    signal?: AbortSignal;
  }): Promise<GraphifyExplainResult> {
    const raw = await this.run(
      ['explain', '--graph', input.graphPath, '--node', input.node],
      { timeoutMs: 15_000, signal: input.signal },
    );
    return ExplainResultSchema.parse(raw);
  }
}
