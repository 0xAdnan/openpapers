import { z } from 'zod';
import type { Paper } from '../../shared/types.ts';
import type { PaperAuditResponse, ResearchTopicGraph } from '../../shared/research.ts';
import type { LlmClient, LlmMessage, LlmToolDefinition } from './llm.ts';
import { LlmError } from './llm.ts';
import type { PaperService } from '../service.ts';
import type { ResearchService } from './service.ts';

export const ResearchChatRequestSchema = z.object({
  message: z.string().trim().min(1).max(1600),
  history: z.array(z.object({
    role: z.enum(['user', 'assistant']),
    content: z.string().max(4000),
  })).max(12).optional(),
  reasoning: z.enum(['quick', 'balanced', 'deep']).optional(),
  activeTopicId: z.string().regex(/^[a-z0-9-]{4,80}$/).optional(),
}).strict();
export type ResearchChatRequest = z.infer<typeof ResearchChatRequestSchema>;

export interface ResearchChatStep {
  step: number;
  tool: string;
  summary: string;
}

export interface ResearchChatResponse {
  message: string;
  reply: string;
  model?: string;
  steps: ResearchChatStep[];
  papers: Paper[];
  topicGraph?: ResearchTopicGraph;
  audit?: PaperAuditResponse;
  quota?: { used: number; limit: number; remaining: number };
  createdAt: string;
}

const CHAT_TOOLS: LlmToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'search_papers',
      description: 'Search academic papers by title, topic, author, DOI, or arXiv ID. Use when the user asks to find papers, look up a specific work, or check what papers exist on a subject.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Clean academic search query (paper title, keywords, or DOI).' },
          limit: { type: 'integer', minimum: 2, maximum: 10 },
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'build_topic_map',
      description: 'Build an interactive connected literature map of papers, themes, and concepts for a research topic. Use when the user asks to map, survey, explore, or compare a research area.',
      parameters: {
        type: 'object',
        properties: {
          topic: { type: 'string', description: 'Concise research topic name (e.g. "speculative decoding", "automated program repair").' },
          paperLimit: { type: 'integer', minimum: 8, maximum: 20 },
        },
        required: ['topic'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'query_active_map',
      description: 'Query the currently open topic map for detailed evidence, themes, and paper-cited answers when activeTopicId is present.',
      parameters: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'Focused question about the open topic map.' },
        },
        required: ['question'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'audit_paper_code',
      description: 'Verify a specific paper’s claims against its public code repository (GitHub, GitLab, Zenodo, or companion site). Find the paper ID first with search_papers if you do not have it.',
      parameters: {
        type: 'object',
        properties: {
          paperId: { type: 'string', description: 'Paper ID from search_papers (e.g. W4417512495).' },
          repoUrl: { type: 'string', description: 'Optional repository or artifact URL if specified by the user.' },
        },
        required: ['paperId'],
        additionalProperties: false,
      },
    },
  },
];

const SYSTEM_PROMPT = [
  'You are Open Papers, a direct and accurate scientific research assistant.',
  'Behavior:',
  '- For casual conversation or general conceptual questions, reply directly and concisely without forcing paper searches.',
  '- When the user asks to find papers, look up a paper, compare research, or check literature, call `search_papers`.',
  '- When the user asks to explore, survey, or build a map of a research topic, call `build_topic_map` so the interactive literature map opens alongside the conversation.',
  '- When a topic map is already active and the user asks about papers or themes in it, call `query_active_map`.',
  '- When the user asks to verify whether a paper’s code matches its claims, find the paper with `search_papers` (if needed) and call `audit_paper_code`.',
  '- Keep replies crisp, factual, and grounded. Cite paper titles and years naturally when referencing retrieved papers; never fabricate papers or claims.',
].join('\n');

export async function runResearchChat(input: {
  request: ResearchChatRequest;
  llm: LlmClient;
  paperService: PaperService;
  researchService: ResearchService;
  signal: AbortSignal;
  onStep?: (step: ResearchChatStep) => void;
  onPapers?: (papers: Paper[]) => void;
  onTopicGraph?: (graph: ResearchTopicGraph) => void;
  onAudit?: (audit: PaperAuditResponse) => void;
}): Promise<ResearchChatResponse> {
  const { request, llm, paperService, researchService, signal, onStep, onPapers, onTopicGraph, onAudit } = input;
  const reasoning = request.reasoning ?? 'balanced';
  const maxTurns = reasoning === 'quick' ? 2 : reasoning === 'deep' ? 6 : 4;
  const maxTokens = reasoning === 'quick' ? 900 : reasoning === 'deep' ? 2200 : 1400;

  const steps: ResearchChatStep[] = [];
  const collectedPapers = new Map<string, Paper>();
  let builtGraph: ResearchTopicGraph | undefined;
  let completedAudit: PaperAuditResponse | undefined;
  let stepNum = 0;

  const tools = request.activeTopicId
    ? CHAT_TOOLS
    : CHAT_TOOLS.filter(t => t.function.name !== 'query_active_map');

  // Local Claude CLI does not support OpenAI-style tool calls; pass lightweight context directly
  if (llm.config.backend === 'claude-cli') {
    const res = await llm.chat({
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        ...(request.history ?? []).slice(-8),
        { role: 'user', content: request.message },
      ],
      signal,
    });
    return {
      message: request.message,
      reply: res.content || 'No response generated.',
      model: res.model,
      steps,
      papers: [],
      createdAt: new Date().toISOString(),
    };
  }

  const messages: LlmMessage[] = [
    {
      role: 'system',
      content: request.activeTopicId
        ? `${SYSTEM_PROMPT}\nActive topic map ID: ${request.activeTopicId}.`
        : SYSTEM_PROMPT,
    },
    ...(request.history ?? []).slice(-8),
    { role: 'user', content: request.message },
  ];

  let finalReply = '';
  let usedModel = llm.config.model;

  for (let turn = 0; turn < maxTurns; turn++) {
    signal.throwIfAborted();
    const isLast = turn === maxTurns - 1;
    const completion = await llm.chat({
      messages,
      tools: isLast ? undefined : tools,
      temperature: 0.25,
      maxTokens,
      signal,
    });
    usedModel = completion.model;

    if (!completion.toolCalls.length) {
      finalReply = completion.content;
      break;
    }

    messages.push({
      role: 'assistant',
      content: completion.content || null,
      tool_calls: completion.toolCalls,
    });

    for (const call of completion.toolCalls) {
      signal.throwIfAborted();
      stepNum++;
      let args: Record<string, unknown> = {};
      try { args = JSON.parse(call.function.arguments || '{}') as Record<string, unknown>; } catch { args = {}; }

      let toolResult: unknown;
      let summary = '';

      if (call.function.name === 'search_papers') {
        const q = typeof args.query === 'string' && args.query.trim() ? args.query.trim() : request.message;
        const limit = typeof args.limit === 'number' ? Math.max(2, Math.min(10, Math.round(args.limit))) : 6;
        const found = await paperService.search(q, 1, signal);
        const top = found.results.slice(0, limit);
        for (const p of top) collectedPapers.set(p.id, p);
        onPapers?.([...collectedPapers.values()]);
        toolResult = {
          query: q,
          papers: top.map(p => ({
            id: p.id,
            title: p.title,
            authors: p.authors.slice(0, 4),
            year: p.year,
            venue: p.venue,
            citations: p.citations,
            pdfAvailable: Boolean(p.pdfUrl),
            abstract: p.abstract.slice(0, 420),
          })),
        };
        summary = `Found ${top.length} papers for "${q.slice(0, 60)}".`;
      } else if (call.function.name === 'build_topic_map') {
        const topic = typeof args.topic === 'string' && args.topic.trim() ? args.topic.trim() : request.message;
        const paperLimit = typeof args.paperLimit === 'number'
          ? Math.max(8, Math.min(20, Math.round(args.paperLimit)))
          : reasoning === 'quick' ? 10 : reasoning === 'deep' ? 18 : 14;
        const graph = await researchService.buildTopic(
          { topic, paperLimit, mode: reasoning === 'quick' ? 'structural' : 'auto' },
          signal,
          undefined,
          llm,
        );
        builtGraph = graph;
        for (const p of graph.papers.slice(0, 8)) collectedPapers.set(p.id, p);
        onTopicGraph?.(graph);
        toolResult = {
          topicId: graph.meta.topicId,
          topic: graph.meta.topic,
          paperCount: graph.meta.paperCount,
          themeCount: graph.meta.communityCount,
          themes: graph.communities.slice(0, 6).map(c => ({ label: c.label, summary: c.summary })),
          topPapers: graph.papers.slice(0, 8).map(p => ({ id: p.id, title: p.title, year: p.year, citations: p.citations })),
        };
        summary = `Built map for "${topic}" (${graph.meta.paperCount} papers, ${graph.meta.communityCount} themes).`;
      } else if (call.function.name === 'query_active_map' && request.activeTopicId) {
        const q = typeof args.question === 'string' && args.question.trim() ? args.question.trim() : request.message;
        const ans = await researchService.ask(
          request.activeTopicId,
          { question: q, reasoning, allowPdfDeepening: reasoning !== 'quick' },
          signal,
          undefined,
          llm,
        );
        toolResult = {
          answer: ans.answer,
          citations: ans.citations.map(c => ({ paperId: c.paperId, title: c.title, year: c.year, pages: c.pages })),
        };
        summary = `Queried active topic map (${ans.citations.length} cited papers).`;
      } else if (call.function.name === 'audit_paper_code') {
        const pid = typeof args.paperId === 'string' ? args.paperId.trim() : '';
        const repoUrl = typeof args.repoUrl === 'string' ? args.repoUrl.trim() : undefined;
        if (!pid) {
          toolResult = { error: 'Missing paperId.' };
          summary = 'Skipped code audit (missing paper ID).';
        } else {
          const audit = await researchService.auditStandalonePaper(pid, { repoUrl }, signal, llm);
          completedAudit = audit;
          onAudit?.(audit);
          toolResult = {
            ok: audit.ok,
            repo: audit.repo?.fullName ?? null,
            summary: audit.summary,
            overview: audit.overview,
            claims: audit.claims.slice(0, 8).map(c => ({ category: c.category, claim: c.claim, verdict: c.verdict, explanation: c.explanation })),
          };
          summary = audit.ok && audit.repo
            ? `Audited ${audit.repo.fullName} (${audit.summary.matched} matched, ${audit.summary.differs} differs).`
            : `Checked code links for ${pid}.`;
        }
      } else {
        toolResult = { error: `Unknown tool: ${call.function.name}` };
        summary = `Skipped ${call.function.name}.`;
      }

      const stepObj: ResearchChatStep = { step: stepNum, tool: call.function.name, summary };
      steps.push(stepObj);
      onStep?.(stepObj);

      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        name: call.function.name,
        content: JSON.stringify(toolResult).slice(0, 12_000),
      });
    }
  }

  if (!finalReply) {
    try {
      const wrapup = await llm.chat({
        messages: [...messages, { role: 'user', content: 'Provide your concise, grounded final reply now.' }],
        temperature: 0.2,
        maxTokens,
        signal,
      });
      finalReply = wrapup.content;
    } catch (err) {
      if (err instanceof LlmError) throw err;
      finalReply = 'Could not generate a final reply.';
    }
  }

  return {
    message: request.message,
    reply: finalReply,
    model: usedModel,
    steps,
    papers: [...collectedPapers.values()].slice(0, 10),
    ...(builtGraph ? { topicGraph: builtGraph } : {}),
    ...(completedAudit ? { audit: completedAudit } : {}),
    createdAt: new Date().toISOString(),
  };
}
