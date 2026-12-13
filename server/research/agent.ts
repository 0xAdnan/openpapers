import type {
  ResearchAgentStep,
  ResearchAnswer,
  ResearchCitation,
  ResearchPaper,
  ResearchTopicGraph,
} from '../../shared/research.ts';
import { deepenPaperPdf, loadPaperPages, searchPages } from './corpus.ts';
import { discoverPaperCodeSources, resolveProjectPageLinks } from './audit-repo.ts';
import { runPaperCodeAudit } from './audit.ts';
import type { GraphifyBridge } from './graphify-bridge.ts';
import { LlmError, type LlmClient, type LlmMessage, type LlmToolDefinition } from './llm.ts';

const AGENT_TOOLS: LlmToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'get_topic_overview',
      description: 'Get the high-level structure of the topic knowledge graph: detected Leiden themes/communities, most-connected hub concepts (god nodes), and cross-theme bridges.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'query_graph',
      description: 'Run a Graphify BFS traversal over the knowledge graph for a focused question or concept to retrieve relevant nodes, confidence-tagged edges (EXTRACTED/INFERRED), and linked paper IDs.',
      parameters: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'Focused query or key terms to match in the graph.' },
          depth: { type: 'integer', minimum: 1, maximum: 3, description: 'Traversal hop depth (default 2).' },
          seeds: { type: 'array', items: { type: 'string' }, description: 'Optional specific node IDs or labels to start from.' },
        },
        required: ['question'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'find_path',
      description: 'Find the shortest path connecting two concepts, methods, benchmarks, or papers in the knowledge graph.',
      parameters: {
        type: 'object',
        properties: {
          from: { type: 'string', description: 'Source node label or ID.' },
          to: { type: 'string', description: 'Target node label or ID.' },
        },
        required: ['from', 'to'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'explain_node',
      description: 'Inspect a specific concept, method, benchmark, or paper node and list its direct connections and provenance.',
      parameters: {
        type: 'object',
        properties: {
          node: { type: 'string', description: 'Node label or ID.' },
        },
        required: ['node'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_paper',
      description: 'Read a paper’s metadata, abstract, benchmarks, and—if its PDF has been indexed—the most relevant full-text pages with page numbers.',
      parameters: {
        type: 'object',
        properties: {
          paperId: { type: 'string', description: 'Exact paper ID from the corpus (e.g. W123456).' },
          query: { type: 'string', description: 'Optional question to rank the most relevant PDF pages.' },
        },
        required: ['paperId'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'synthesize_communities',
      description: 'Global GraphRAG map-reduce step: evaluates the question against every Leiden graph community summary and its representative paper abstracts to produce per-community findings before synthesizing a global answer. Use this for broad, topic-wide overview, taxonomy, comparison, or trend questions.',
      parameters: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'The broad topic question to evaluate across all graph communities.' },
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
      description: 'Check if a paper has a public code repository (GitHub, GitLab, Zenodo, or project site) and verify whether the code matches the paper’s claims. Only call this when the user explicitly asks about a paper’s code, implementation, or reproducibility.',
      parameters: {
        type: 'object',
        properties: {
          paperId: { type: 'string', description: 'Exact paper ID from the corpus.' },
          repoUrl: { type: 'string', description: 'Optional repository URL if provided by the user.' },
        },
        required: ['paperId'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'deepen_paper_pdf',
      description: 'Download and extract page-numbered full text from a paper’s open-access PDF when the abstract does not contain enough methodological or empirical detail.',
      parameters: {
        type: 'object',
        properties: {
          paperId: { type: 'string', description: 'Exact paper ID from the corpus.' },
          query: { type: 'string', description: 'What specific details to look for in the extracted PDF pages.' },
        },
        required: ['paperId'],
        additionalProperties: false,
      },
    },
  },
];

function firstAuthorSurname(paper: ResearchPaper): string {
  const first = paper.authors[0]?.trim();
  if (!first) return 'Paper';
  return first.includes(',') ? first.split(',')[0].trim() : (first.split(/\s+/).at(-1) ?? first);
}

function buildSystemPrompt(graph: ResearchTopicGraph): string {
  const paperIndex = graph.papers
    .map(p => `- ${p.id}: "${p.title}" (${firstAuthorSurname(p)}, ${p.year ?? 'n.d.'}, ${p.citations} citations${p.pdfIndexed ? `, PDF indexed: ${p.pdfPages}p` : p.pdfUrl ? ', open-access PDF available' : ''})`)
    .join('\n');

  return [
    `You are a careful scientific literature synthesis assistant operating over a Graphify knowledge graph for the topic: "${graph.meta.topic}".`,
    '',
    'Rules:',
    '1. For broad, topic-wide questions (e.g., main approaches, paradigms, trends, trade-offs, open gaps), call `synthesize_communities` (Global GraphRAG map-reduce across Leiden community summaries) first. For specific paper/method/comparison questions, call `query_graph`, `find_path`, `explain_node`, and `read_paper`.',
    '2. If a question asks for exact experimental details, hyperparameters, ablations, or metrics not in an abstract, call `deepen_paper_pdf` on the 1-2 most relevant papers that have an open-access PDF.',
    '3. Ground every factual statement in the retrieved graph edges and paper text. Never invent numbers, benchmarks, or claims.',
    '4. Cite papers inline using their exact bracketed ID: `[PAPER_ID]` (or `[PAPER_ID, p. N]` when citing a specific PDF page). Write natural scholarly prose like "Li et al. (2024) [W12345] report...".',
    '5. When relying on a graph edge marked INFERRED rather than EXTRACTED, note clearly that the link is inferred rather than explicitly stated.',
    '6. Keep the answer clear, structured, direct, and concise. Avoid hype or filler.',
    '',
    `Papers currently in this topic corpus (${graph.papers.length}):`,
    paperIndex,
  ].join('\n');
}

function collectCitations(
  answerText: string,
  referencedPaperIds: Set<string>,
  papersById: Map<string, ResearchPaper>,
  citedPages: Map<string, Set<number>>,
): ResearchCitation[] {
  const idsInText = [...answerText.matchAll(/\[([A-Za-z0-9:_-]{2,60})(?:,\s*p\.?\s*(\d{1,4}))?\]/g)];
  const orderedIds: string[] = [];
  for (const match of idsInText) {
    const pid = match[1];
    if (papersById.has(pid)) {
      if (!orderedIds.includes(pid)) orderedIds.push(pid);
      if (match[2]) {
        const set = citedPages.get(pid) ?? new Set<number>();
        set.add(Number(match[2]));
        citedPages.set(pid, set);
      }
    }
  }
  for (const pid of referencedPaperIds) {
    if (papersById.has(pid) && !orderedIds.includes(pid)) orderedIds.push(pid);
  }
  return orderedIds.slice(0, 14).map(pid => {
    const p = papersById.get(pid)!;
    const pages = [...(citedPages.get(pid) ?? [])].sort((a, b) => a - b);
    return {
      paperId: p.id,
      title: p.title,
      authors: p.authors,
      year: p.year,
      url: p.url,
      pdfUrl: p.pdfUrl,
      ...(pages.length ? { pages } : {}),
      ...(p.abstract ? { excerpt: p.abstract.slice(0, 260) } : {}),
    };
  });
}

async function buildGraphEvidenceFallback(input: {
  question: string;
  graph: ResearchTopicGraph;
  graphPath: string;
  workspaceDir: string;
  bridge: GraphifyBridge;
  warning: string;
  signal: AbortSignal;
  onStep?: (step: ResearchAgentStep) => void;
}): Promise<ResearchAnswer> {
  const { question, graph, graphPath, workspaceDir, bridge, warning, signal, onStep } = input;
  const papersById = new Map(graph.papers.map(p => [p.id, p]));
  const steps: ResearchAgentStep[] = [];
  const highlightedNodeIds = new Set<string>();
  const referencedPapers = new Set<string>();
  const citedPages = new Map<string, Set<number>>();

  const queryRes = await bridge.query({ graphPath, question, depth: 2, maxNodes: 24, signal });
  for (const node of queryRes.nodes) highlightedNodeIds.add(node.id);
  for (const pid of queryRes.paperIds) referencedPapers.add(pid);

  const step1: ResearchAgentStep = {
    step: 1,
    tool: 'query_graph',
    summary: `Found ${queryRes.nodes.length} related items and ${queryRes.edges.length} links across ${queryRes.paperIds.length} papers.`,
    nodeIds: queryRes.nodes.map(n => n.id).slice(0, 30),
    paperIds: queryRes.paperIds.slice(0, 15),
  };
  steps.push(step1);
  onStep?.(step1);

  const matchedPapers = queryRes.paperIds
    .map(pid => papersById.get(pid))
    .filter((p): p is ResearchPaper => Boolean(p))
    .sort((a, b) => b.citations - a.citations)
    .slice(0, 6);

  const pageSnippets = new Map<string, { page: number; text: string }[]>();
  for (const paper of matchedPapers) {
    const pages = await loadPaperPages(workspaceDir, paper.id);
    if (pages?.length) {
      const relevant = searchPages(pages, question, 2);
      pageSnippets.set(paper.id, relevant);
      const set = citedPages.get(paper.id) ?? new Set<number>();
      for (const r of relevant) set.add(r.page);
      citedPages.set(paper.id, set);
    }
  }

  const step2: ResearchAgentStep = {
    step: 2,
    tool: 'read_paper',
    summary: `Collected evidence from ${matchedPapers.length} matched papers${pageSnippets.size ? ` (${pageSnippets.size} with indexed PDF pages)` : ''}.`,
    paperIds: matchedPapers.map(p => p.id),
  };
  steps.push(step2);
  onStep?.(step2);

  const conceptLabels = queryRes.nodes
    .filter(n => n.kind !== 'paper')
    .slice(0, 8)
    .map(n => n.label);
  const topEdges = queryRes.edges
    .filter(e => e.sourceLabel !== e.targetLabel)
    .slice(0, 8);

  const lines: string[] = [];
  if (conceptLabels.length) {
    lines.push(`**Matched graph concepts:** ${conceptLabels.join(', ')}.`);
  }
  if (topEdges.length) {
    lines.push('', '**Key graph relationships:**');
    for (const e of topEdges) {
      lines.push(`- ${e.sourceLabel} — *${e.relation.replace(/_/g, ' ')}* → ${e.targetLabel} (${e.confidence})`);
    }
  }
  if (matchedPapers.length) {
    lines.push('', '**Relevant paper evidence:**');
    for (const paper of matchedPapers) {
      const snippets = pageSnippets.get(paper.id);
      const body = snippets?.length
        ? `Page ${snippets[0].page}: ${snippets[0].text.slice(0, 320)}...`
        : (paper.abstract ? `${paper.abstract.slice(0, 320)}${paper.abstract.length > 320 ? '...' : ''}` : 'Abstract unavailable in metadata.');
      lines.push(`- **${firstAuthorSurname(paper)} (${paper.year ?? 'n.d.'})** [${paper.id}] — *${paper.title}*: ${body}`);
    }
  } else {
    lines.push('No directly matching papers were found for this query in the current topic graph. Try broadening the question or rebuilding the topic graph with more papers.');
  }

  const answer = lines.join('\n');
  return {
    question,
    answer,
    mode: 'graph-evidence',
    warning,
    steps,
    citations: collectCitations(answer, referencedPapers, papersById, citedPages),
    highlightedNodeIds: [...highlightedNodeIds].slice(0, 80),
    graphUpdated: false,
    createdAt: new Date().toISOString(),
  };
}

const CHAT_GREETING_RE = /^(?:hi+|hey+|hello+|yo+|hola|sup|good\s+(?:morning|afternoon|evening)|how\s+are\s+you|what'?s\s+up)[!.?\s]*$/i;
const CHAT_THANKS_RE = /^(?:thanks?|thank\s+you|thx|ty|ok(?:ay)?|got\s+it|cool|great|nice|bye|goodbye)[!.?\s]*$/i;

export async function runTopicAgent(input: {
  question: string;
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  allowPdfDeepening?: boolean;
  reasoning?: 'quick' | 'balanced' | 'deep';
  graph: ResearchTopicGraph;
  graphPath: string;
  workspaceDir: string;
  bridge: GraphifyBridge;
  llm: LlmClient;
  signal: AbortSignal;
  onStep?: (step: ResearchAgentStep) => void;
  onPaperDeepened?: (paper: ResearchPaper) => Promise<void>;
}): Promise<ResearchAnswer> {
  const {
    question,
    history = [],
    reasoning = 'balanced',
    allowPdfDeepening = reasoning !== 'quick',
    graph,
    graphPath,
    workspaceDir,
    bridge,
    llm,
    signal,
    onStep,
    onPaperDeepened,
  } = input;

  // Handle simple conversational greetings/acknowledgements immediately without wasting graph traversal or LLM calls
  const trimmedQ = question.replace(/\[Focus [^\]]+\]/g, '').trim();
  if (CHAT_GREETING_RE.test(trimmedQ)) {
    return {
      question,
      answer: `Ready when you are. Ask anything about the ${graph.papers.length} papers in **${graph.meta.topic}**, compare specific works with \`@\`, or click any node on the map to inspect its connections.`,
      mode: 'graph-evidence',
      steps: [],
      citations: [],
      highlightedNodeIds: [],
      graphUpdated: false,
      createdAt: new Date().toISOString(),
    };
  }
  if (CHAT_THANKS_RE.test(trimmedQ)) {
    return {
      question,
      answer: 'Happy to help. Ask a follow-up question anytime, or click any citation pill to inspect the passage in the paper PDF.',
      mode: 'graph-evidence',
      steps: [],
      citations: [],
      highlightedNodeIds: [],
      graphUpdated: false,
      createdAt: new Date().toISOString(),
    };
  }

  if (llm.config.backend === 'none') {
    return buildGraphEvidenceFallback({
      question,
      graph,
      graphPath,
      workspaceDir,
      bridge,
      warning: 'Connect an account or add an API key to generate synthesized answers. Showing matching evidence from the papers.',
      signal,
      onStep,
    });
  }

  // Local Claude CLI path: run Graphify retrieval deterministically first, then synthesize with Claude subscription
  if (llm.config.backend === 'claude-cli') {
    try {
      const papersById = new Map(graph.papers.map(p => [p.id, p]));
      const steps: ResearchAgentStep[] = [];
      const highlightedNodeIds = new Set<string>();
      const referencedPapers = new Set<string>();
      const citedPages = new Map<string, Set<number>>();

      const queryRes = await bridge.query({ graphPath, question, depth: 2, maxNodes: 26, signal });
      for (const n of queryRes.nodes) highlightedNodeIds.add(n.id);
      for (const pid of queryRes.paperIds) referencedPapers.add(pid);
      const s1: ResearchAgentStep = {
        step: 1,
        tool: 'query_graph',
        summary: `Found ${queryRes.nodes.length} related items and ${queryRes.edges.length} links across ${queryRes.paperIds.length} papers.`,
        nodeIds: queryRes.nodes.map(n => n.id).slice(0, 30),
        paperIds: queryRes.paperIds.slice(0, 15),
      };
      steps.push(s1);
      onStep?.(s1);

      const matchedPapers = queryRes.paperIds
        .map(pid => papersById.get(pid))
        .filter((p): p is ResearchPaper => Boolean(p))
        .sort((a, b) => b.citations - a.citations)
        .slice(0, 8);

      const evidenceBlocks: string[] = [];
      for (const p of matchedPapers) {
        const pages = await loadPaperPages(workspaceDir, p.id);
        const relPages = pages?.length ? searchPages(pages, question, 2) : [];
        if (relPages.length) {
          const set = citedPages.get(p.id) ?? new Set<number>();
          for (const pg of relPages) set.add(pg.page);
          citedPages.set(p.id, set);
        }
        evidenceBlocks.push([
          `[${p.id}] ${p.title} (${firstAuthorSurname(p)}, ${p.year ?? 'n.d.'}, ${p.citations} citations)`,
          `Abstract: ${p.abstract.slice(0, 700)}`,
          ...relPages.map(pg => `PDF Page ${pg.page}: ${pg.text.slice(0, 1200)}`),
        ].join('\n'));
      }

      const s2: ResearchAgentStep = {
        step: 2,
        tool: 'read_paper',
        summary: `Reviewed ${graph.communities.length} research themes and ${matchedPapers.length} matched papers.`,
        paperIds: matchedPapers.map(p => p.id),
      };
      steps.push(s2);
      onStep?.(s2);

      const contextText = [
        'Research themes:',
        ...graph.communities.slice(0, 6).map(c => `- ${c.label}: ${c.summary}`),
        '',
        'Key relationships in matched subgraph:',
        ...queryRes.edges.slice(0, 16).map(e => `- ${e.sourceLabel} --${e.relation} (${e.confidence})--> ${e.targetLabel}`),
        '',
        'Matched papers:',
        ...evidenceBlocks,
      ].join('\n');

      const res = await llm.chat({
        messages: [
          {
            role: 'system',
            content: 'You are a careful scientific literature synthesis assistant. Answer strictly from the provided research themes, graph relationships, and paper excerpts. Cite papers inline as [PAPER_ID] (or [PAPER_ID, p. N] when referencing a PDF page). Be clear, direct, and avoid filler.',
          },
          ...history.slice(-4).map(t => ({ role: t.role, content: t.content })),
          { role: 'user', content: `Question: ${question}\n\nEvidence:\n${contextText}` },
        ],
        signal,
      });

      return {
        question,
        answer: res.content || 'No synthesis was generated.',
        mode: 'agentic-llm',
        model: res.model,
        steps,
        citations: collectCitations(res.content, referencedPapers, papersById, citedPages),
        highlightedNodeIds: [...highlightedNodeIds].slice(0, 80),
        graphUpdated: false,
        createdAt: new Date().toISOString(),
      };
    } catch (err) {
      if (signal.aborted) throw err;
      const warning = err instanceof LlmError ? err.message : 'Claude synthesis failed. Showing direct evidence from matching papers.';
      return buildGraphEvidenceFallback({ question, graph, graphPath, workspaceDir, bridge, warning, signal, onStep });
    }
  }

  const papersById = new Map(graph.papers.map(p => [p.id, p]));
  const steps: ResearchAgentStep[] = [];
  const highlightedNodeIds = new Set<string>();
  const referencedPapers = new Set<string>();
  const citedPages = new Map<string, Set<number>>();
  let graphUpdated = false;
  let stepCounter = 0;

  const messages: LlmMessage[] = [
    { role: 'system', content: buildSystemPrompt(graph) },
    ...history.slice(-6).map(turn => ({ role: turn.role, content: turn.content })),
    { role: 'user', content: question },
  ];

  const tools = allowPdfDeepening
    ? AGENT_TOOLS
    : AGENT_TOOLS.filter(t => t.function.name !== 'deepen_paper_pdf');

  let finalAnswer = '';
  let usedModel = llm.config.model;

  try {
    const MAX_TURNS = reasoning === 'quick' ? 3 : reasoning === 'deep' ? 8 : 5;
    const maxTokens = reasoning === 'quick' ? 900 : reasoning === 'deep' ? 2400 : 1600;
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      signal.throwIfAborted();
      const isLastTurn = turn === MAX_TURNS - 1;
      const result = await llm.chat({
        messages,
        tools: isLastTurn ? undefined : tools,
        temperature: 0.2,
        maxTokens,
        signal,
      });
      usedModel = result.model;

      if (!result.toolCalls.length) {
        finalAnswer = result.content;
        break;
      }

      messages.push({
        role: 'assistant',
        content: result.content || null,
        tool_calls: result.toolCalls,
      });

      for (const call of result.toolCalls) {
        signal.throwIfAborted();
        stepCounter++;
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(call.function.arguments || '{}') as Record<string, unknown>;
        } catch {
          args = {};
        }

        let toolOutput: unknown;
        let summary = '';
        let stepNodeIds: string[] = [];
        let stepPaperIds: string[] = [];

        if (call.function.name === 'get_topic_overview') {
          toolOutput = {
            topic: graph.meta.topic,
            extractionMode: graph.meta.extractionMode,
            communities: graph.communities.slice(0, 10).map(c => ({
              id: c.id,
              label: c.label,
              summary: c.summary,
              cohesion: c.cohesion,
              size: c.size,
              topLabels: c.topLabels,
              paperIds: c.paperIds,
            })),
            godNodes: graph.godNodes.slice(0, 10),
            bridges: graph.bridges.slice(0, 6),
          };
          summary = `Inspected topic overview (${graph.communities.length} themes, ${graph.godNodes.length} hubs).`;
          stepNodeIds = graph.godNodes.slice(0, 8).map(g => g.id);
        } else if (call.function.name === 'synthesize_communities') {
          const q = typeof args.question === 'string' && args.question.trim() ? args.question.trim() : question;
          const targetCommunities = graph.communities.filter(c => c.paperIds.length > 0).slice(0, 6);
          const communityAnswers = await Promise.all(targetCommunities.map(async comm => {
            const commPapers = comm.paperIds
              .map(pid => papersById.get(pid))
              .filter((p): p is ResearchPaper => Boolean(p))
              .sort((a, b) => b.citations - a.citations)
              .slice(0, 5);
            for (const p of commPapers) referencedPapers.add(p.id);
            for (const nid of comm.nodeIds.slice(0, 6)) highlightedNodeIds.add(nid);
            const context = [
              `Community: ${comm.label} (cohesion ${comm.cohesion}, ${comm.size} nodes)`,
              `Summary: ${comm.summary}`,
              `Key concepts: ${comm.topLabels.join(', ')}`,
              'Papers in this community:',
              ...commPapers.map(p => `- [${p.id}] ${p.title} (${firstAuthorSurname(p)}, ${p.year ?? 'n.d.'}, ${p.citations} citations): ${p.abstract.slice(0, 500)}`),
            ].join('\n');
            const mapped = await llm.chat({
              messages: [
                {
                  role: 'system',
                  content: 'Produce a concise query-focused community answer (3-5 sentences max) grounded strictly in this community context. Cite papers inline as [PAPER_ID]. If this community does not address the question, say "Not directly relevant."',
                },
                { role: 'user', content: `Question: ${q}\n\n${context}` },
              ],
              temperature: 0.1,
              maxTokens: 320,
              signal,
            });
            return {
              communityId: comm.id,
              label: comm.label,
              paperIds: commPapers.map(p => p.id),
              communityAnswer: mapped.content,
            };
          }));
          toolOutput = { question: q, communityAnswers };
          stepNodeIds = targetCommunities.flatMap(c => c.nodeIds.slice(0, 4));
          stepPaperIds = [...new Set(communityAnswers.flatMap(c => c.paperIds))];
          summary = `Reviewed ${communityAnswers.length} research themes across the corpus.`;
        } else if (call.function.name === 'query_graph') {
          const q = typeof args.question === 'string' && args.question.trim() ? args.question.trim() : question;
          const depth = typeof args.depth === 'number' ? Math.max(1, Math.min(3, Math.round(args.depth))) : 2;
          const seeds = Array.isArray(args.seeds) ? args.seeds.filter((s): s is string => typeof s === 'string').slice(0, 4) : [];
          const res = await bridge.query({ graphPath, question: q, depth, maxNodes: 24, seeds, signal });
          toolOutput = res;
          stepNodeIds = res.nodes.map(n => n.id);
          stepPaperIds = res.paperIds;
          for (const nid of stepNodeIds) highlightedNodeIds.add(nid);
          for (const pid of stepPaperIds) referencedPapers.add(pid);
          summary = `Queried graph for "${q.slice(0, 60)}" → ${res.nodes.length} nodes, ${res.edges.length} edges.`;
        } else if (call.function.name === 'find_path') {
          const from = typeof args.from === 'string' ? args.from.trim() : '';
          const to = typeof args.to === 'string' ? args.to.trim() : '';
          const res = await bridge.path({ graphPath, from, to, signal });
          toolOutput = res;
          stepNodeIds = res.nodeIds;
          for (const nid of stepNodeIds) highlightedNodeIds.add(nid);
          summary = res.found
            ? `Traced ${res.hops}-hop path between "${res.fromLabel}" and "${res.toLabel}" (${res.weakestConfidence}).`
            : `No direct graph path found between "${from}" and "${to}".`;
        } else if (call.function.name === 'explain_node') {
          const node = typeof args.node === 'string' ? args.node.trim() : '';
          const res = await bridge.explain({ graphPath, node, signal });
          toolOutput = res;
          if (res.found && res.node) {
            stepNodeIds = [res.node.id, ...(res.neighbors ?? []).slice(0, 10).map(n => n.id)];
            stepPaperIds = res.node.paperIds;
            for (const nid of stepNodeIds) highlightedNodeIds.add(nid);
            for (const pid of stepPaperIds) referencedPapers.add(pid);
            summary = `Explained "${res.node.label}" (${res.neighbors?.length ?? 0} connections).`;
          } else {
            summary = `Node "${node}" not found in graph.`;
          }
        } else if (call.function.name === 'read_paper') {
          const paperId = typeof args.paperId === 'string' ? args.paperId.trim() : '';
          const p = papersById.get(paperId);
          if (!p) {
            toolOutput = { found: false, error: `Paper ${paperId} is not in this topic corpus.` };
            summary = `Paper ${paperId} not found in corpus.`;
          } else {
            referencedPapers.add(p.id);
            highlightedNodeIds.add(`paper:${p.id}`);
            stepNodeIds = [`paper:${p.id}`];
            stepPaperIds = [p.id];
            const pages = await loadPaperPages(workspaceDir, p.id);
            const relevantPages = pages?.length
              ? searchPages(pages, typeof args.query === 'string' ? args.query : question, 3)
              : [];
            if (relevantPages.length) {
              const set = citedPages.get(p.id) ?? new Set<number>();
              for (const pg of relevantPages) set.add(pg.page);
              citedPages.set(p.id, set);
            }
            toolOutput = {
              found: true,
              paper: {
                id: p.id,
                title: p.title,
                authors: p.authors.slice(0, 6),
                year: p.year,
                venue: p.venue,
                citations: p.citations,
                benchmarks: p.benchmarks,
                abstract: p.abstract,
                pdfAvailable: Boolean(p.pdfUrl),
                pdfIndexed: Boolean(pages?.length),
              },
              relevantPages: relevantPages.map(pg => ({ page: pg.page, text: pg.text.slice(0, 2200) })),
            };
            summary = relevantPages.length
              ? `Read ${firstAuthorSurname(p)} (${p.year ?? 'n.d.'}) + ${relevantPages.length} PDF pages.`
              : `Read abstract & metadata for ${firstAuthorSurname(p)} (${p.year ?? 'n.d.'}).`;
          }
        } else if (call.function.name === 'audit_paper_code') {
          const paperId = typeof args.paperId === 'string' ? args.paperId.trim() : '';
          const repoUrl = typeof args.repoUrl === 'string' ? args.repoUrl.trim() : undefined;
          const p = papersById.get(paperId);
          if (!p) {
            toolOutput = { ok: false, error: `Paper ${paperId} is not in this topic corpus.` };
            summary = `Paper ${paperId} not found in corpus.`;
          } else {
            referencedPapers.add(p.id);
            highlightedNodeIds.add(`paper:${p.id}`);
            stepNodeIds = [`paper:${p.id}`];
            stepPaperIds = [p.id];
            const existingPages = await loadPaperPages(workspaceDir, p.id);
            const sources = discoverPaperCodeSources(p, existingPages ?? []);
            // If only a project page was found, check 1 hop for links
            if (sources[0]?.kind === 'project-page') {
              await resolveProjectPageLinks(sources[0].url, signal).catch(() => []);
            }
            const auditRes = await runPaperCodeAudit({
              workspaceDir,
              paper: p,
              corpusById: papersById,
              repoUrlOverride: repoUrl,
              llm,
              signal,
            }).catch(err => ({
              ok: false,
              overview: err instanceof Error ? err.message : 'Code check could not be completed.',
              repo: null,
              summary: null,
              claims: [],
              discoveredRepos: sources.map(s => s.url),
            }));
            toolOutput = {
              ok: auditRes.ok,
              repo: auditRes.repo ? { fullName: auditRes.repo.fullName, url: auditRes.repo.url, filesInspected: auditRes.repo.filesInspected, symbolsMapped: auditRes.repo.symbolsMapped } : null,
              summary: auditRes.summary,
              overview: auditRes.overview,
              claims: (auditRes.claims ?? []).slice(0, 8).map(c => ({
                category: c.category,
                claim: c.claim,
                verdict: c.verdict,
                explanation: c.explanation,
                files: c.evidence.map(e => `${e.file}${e.line ? `:${e.line}` : ''}`),
              })),
              discoveredLinks: auditRes.discoveredRepos,
            };
            summary = auditRes.ok && auditRes.repo
              ? `Checked ${auditRes.repo.fullName} (${auditRes.summary?.matched ?? 0} matched, ${auditRes.summary?.differs ?? 0} differs).`
              : `Checked code links for ${firstAuthorSurname(p)} (${p.year ?? 'n.d.'}).`;
          }
        } else if (call.function.name === 'deepen_paper_pdf') {
          const paperId = typeof args.paperId === 'string' ? args.paperId.trim() : '';
          const p = papersById.get(paperId);
          if (!p) {
            toolOutput = { ok: false, error: `Paper ${paperId} is not in this topic corpus.` };
            summary = `Paper ${paperId} not found in corpus.`;
          } else {
            const res = await deepenPaperPdf({ workspaceDir, paper: p, corpusById: papersById, signal });
            if (res.ok) {
              graphUpdated = true;
              await onPaperDeepened?.(p);
              const pages = await loadPaperPages(workspaceDir, p.id);
              const relevantPages = pages?.length
                ? searchPages(pages, typeof args.query === 'string' ? args.query : question, 4)
                : [];
              const set = citedPages.get(p.id) ?? new Set<number>();
              for (const pg of relevantPages) set.add(pg.page);
              citedPages.set(p.id, set);
              referencedPapers.add(p.id);
              highlightedNodeIds.add(`paper:${p.id}`);
              stepNodeIds = [`paper:${p.id}`];
              stepPaperIds = [p.id];
              toolOutput = {
                ok: true,
                totalPages: res.pages,
                relevantPages: relevantPages.map(pg => ({ page: pg.page, text: pg.text.slice(0, 2200) })),
              };
              summary = `Downloaded & indexed ${res.pages}-page PDF for ${firstAuthorSurname(p)} (${p.year ?? 'n.d.'}).`;
            } else {
              toolOutput = res;
              summary = `Could not deepen PDF for ${firstAuthorSurname(p)}: ${res.reason ?? 'unavailable'}.`;
            }
          }
        } else {
          toolOutput = { error: `Unknown tool: ${call.function.name}` };
          summary = `Skipped unknown tool ${call.function.name}.`;
        }

        const stepObj: ResearchAgentStep = {
          step: stepCounter,
          tool: call.function.name,
          summary,
          ...(stepNodeIds.length ? { nodeIds: stepNodeIds.slice(0, 40) } : {}),
          ...(stepPaperIds.length ? { paperIds: stepPaperIds.slice(0, 20) } : {}),
        };
        steps.push(stepObj);
        onStep?.(stepObj);

        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          name: call.function.name,
          content: JSON.stringify(toolOutput).slice(0, 14_000),
        });
      }
    }

    if (!finalAnswer) {
      const fallbackMsg = await llm.chat({
        messages: [...messages, { role: 'user', content: 'Synthesize your final grounded answer now with inline [PAPER_ID] citations.' }],
        temperature: 0.2,
        maxTokens: 1600,
        signal,
      });
      finalAnswer = fallbackMsg.content;
    }

    return {
      question,
      answer: finalAnswer || 'No synthesis was generated.',
      mode: 'agentic-llm',
      model: usedModel,
      steps,
      citations: collectCitations(finalAnswer, referencedPapers, papersById, citedPages),
      highlightedNodeIds: [...highlightedNodeIds].slice(0, 80),
      graphUpdated,
      createdAt: new Date().toISOString(),
    };
  } catch (err) {
    if (signal.aborted) throw err;
    const warning = err instanceof LlmError
      ? err.code === 'insufficient_balance'
        ? 'Your API key has insufficient balance or quota. Update it under API key for full synthesis; showing direct evidence from matching papers.'
        : err.code === 'auth_error'
          ? 'API key authentication failed. Check your key under API key; showing direct evidence from matching papers.'
          : 'Answer synthesis is temporarily unavailable. Showing direct evidence from matching papers.'
      : 'Answer synthesis could not be completed. Showing direct evidence from matching papers.';
    return buildGraphEvidenceFallback({
      question,
      graph,
      graphPath,
      workspaceDir,
      bridge,
      warning,
      signal,
      onStep,
    });
  }
}
