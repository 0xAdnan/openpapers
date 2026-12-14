import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ChevronRight,
  Code2,
  Compass,
  ExternalLink,
  FileText,
  FlaskConical,
  GitBranch,
  Info,
  KeyRound,
  Library,
  Loader2,
  LogOut,
  Network,
  PanelLeft,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  User,
  Wrench,
  X,
} from 'lucide-react';
import type { Paper } from '../../shared/types.ts';
import {
  LocatePassageResponseSchema,
  PaperAuditResponseSchema,
  ResearchAnswerSchema,
  ResearchConfigSchema,
  ResearchPathResultSchema,
  ResearchTopicGraphSchema,
  ResearchTopicSummarySchema,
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
import ResearchCanvas, { communityColor } from './ResearchCanvas';
import PaperPdfViewer from './PaperPdfViewer';
import PaperAuditModal from './PaperAuditModal';
import SignInModal from './SignInModal';
import GraphPreview, { type FeaturedPreview } from './GraphPreview';
import featuredPreviews from '../featured-previews.json';
import ResearchComposer, { type ComposerAttachment } from './ResearchComposer';
import ModelSettingsModal, {
  activeModelBadge,
  buildModelHeaders,
  loadModelPrefs,
  saveModelPrefs,
  type StoredModelPrefs,
} from './ModelSettingsModal';
import {
  AUTH_STORAGE_KEY,
  clearGuestSessions,
  fetchAuthConfig,
  getValidAccessToken,
  listUserSessions,
  loadStoredAuth,
  loadUserSession,
  persistUserSession,
  purgeLegacyLocalSessions,
  removeUserSession,
  signOutGoTrue,
  startGoogleSignIn,
  type AuthPublicConfig,
  type GoTrueSession,
  type SavedSessionSummary,
} from '../lib/auth';
import './research.css';

const STARTER_TOPICS = [
  'Speculative decoding for language models',
  'Automated program repair with LLMs',
  'Graph retrieval augmented generation',
  'Test-time compute scaling',
];

const FEATURED_EXAMPLES = featuredPreviews as FeaturedPreview[];

const CONVERSATIONAL_GREETING_RE = /^(?:hi+|hey+|hello+|yo+|hola|sup|greetings|good\s+(?:morning|afternoon|evening)|how\s+are\s+you|what'?s\s+up|thanks?|thank\s+you|thx|ty|ok(?:ay)?|cool|nice|great|bye|goodbye|test|testing|help|who\s+are\s+you|what\s+can\s+you\s+do|how\s+does\s+this\s+work)[!.?\s]*$/i;

function isConversationalOnly(raw: string): boolean {
  const s = raw.trim();
  if (!s) return true;
  if (CONVERSATIONAL_GREETING_RE.test(s)) return true;
  // Single tiny lowercase filler word that isn't a real research acronym (acronyms like RAG, APR, CAD, LLM are uppercase or known)
  if (/^[a-z]{1,3}[!.?]*$/.test(s) && !/^(?:rag|apr|cad|llm|nlp|rl|ai|ml|cv|gnn|moe|cot|sft|dpo|ppo|gpu|cpu|cnn|rnn|gan|vae|ner|ocr|asr|tts|sql|ast|cpg|iot|vlm|vla)$/i.test(s.replace(/[!.?]+$/, ''))) {
    return true;
  }
  return false;
}

function extractCleanTopicFromQuery(raw: string): { topic: string; originalQuestion?: string } {
  const trimmed = raw.trim();
  const stripped = trimmed
    .replace(/^(?:please\s+)?(?:can\s+you\s+|could\s+you\s+|i\s+want\s+to\s+|help\s+me\s+)?(?:tell\s+me\s+about|explain|summarize|find\s+(?:me\s+)?papers\s+(?:on|about)|search\s+(?:for\s+)?(?:papers\s+)?(?:on|about)|research\s+(?:on|about)|show\s+me\s+(?:papers\s+)?(?:on|about)|what\s+(?:is|are)(?:\s+the)?(?:\s+(?:latest|best|main|recent))?(?:\s+papers\s+(?:on|about))?|papers\s+(?:on|about))\s+/i, '')
    .replace(/[?!.]+$/, '')
    .trim();
  if (stripped.length >= 2 && stripped.toLowerCase() !== trimmed.toLowerCase()) {
    return { topic: stripped, originalQuestion: trimmed.endsWith('?') ? trimmed : undefined };
  }
  return { topic: trimmed };
}

function looksLikeDirectPaperInput(raw: string): boolean {
  const s = raw.trim();
  return (
    /^10\.\d{4,9}\/\S+$/i.test(s) ||
    /^https?:\/\/(?:www\.)?(?:doi\.org|arxiv\.org|pubmed\.ncbi\.nlm\.nih\.gov|semanticscholar\.org|openalex\.org)\//i.test(s) ||
    /^W[1-9]\d{4,14}$/.test(s) ||
    /^\d{4}\.\d{4,5}(?:v\d+)?$/.test(s)
  );
}

const compactNumber = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

const TOOL_LABELS: Record<string, string> = {
  get_topic_overview: 'Overview',
  synthesize_communities: 'Themes',
  query_graph: 'Graph',
  find_path: 'Path',
  explain_node: 'Concept',
  read_paper: 'Paper',
  deepen_paper_pdf: 'PDF',
  search_papers: 'Papers',
  build_topic_map: 'Map',
  query_active_map: 'Map',
  audit_paper_code: 'Code audit',
};

interface HomeChatTurn {
  message: string;
  reply: string;
  steps: Array<{ step: number; tool: string; summary: string }>;
  papers: Paper[];
  topicGraph?: ResearchTopicGraph;
  audit?: PaperAuditResponse;
}

function toolLabel(name: string): string {
  return TOOL_LABELS[name] ?? 'Lookup';
}

function firstAuthor(paper: ResearchPaper): string {
  const raw = paper.authors[0]?.trim();
  if (!raw) return 'Unknown';
  return raw.includes(',') ? raw.split(',')[0].trim() : (raw.split(/\s+/).at(-1) ?? raw);
}

function createTopicSessionId(topicId: string): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  const rand = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return `sess_${topicId.slice(0, 48)}_${rand}`;
}

function safeHref(value: string | null | undefined): string | undefined {
  try {
    const url = new URL(value ?? '');
    return /^https?:$/.test(url.protocol) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

async function consumeSse(
  response: Response,
  onEvent: (event: string, data: unknown) => void,
): Promise<void> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let boundary = buffer.indexOf('\n\n');
    while (boundary !== -1) {
      const chunk = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      let event = 'message';
      const dataLines: string[] = [];
      for (const line of chunk.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
      }
      if (dataLines.length) {
        try {
          onEvent(event, JSON.parse(dataLines.join('\n')));
        } catch {
          // Ignore malformed event chunk
        }
      }
      boundary = buffer.indexOf('\n\n');
    }
  }
}

function renderInlineText(
  text: string,
  papersById: Map<string, ResearchPaper>,
  onCiteClick: (paperId: string, surroundingText: string, page?: number) => void,
): ReactNode[] {
  const parts: ReactNode[] = [];
  const tokenRe = /(\*\*[^*]+\*\*|\*[^*]+\*|\[[A-Za-z0-9:_-]{2,60}(?:,\s*p\.?\s*\d{1,4})?\])/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      parts.push(<strong key={key++}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith('*') && token.endsWith('*')) {
      parts.push(<em key={key++}>{token.slice(1, -1)}</em>);
    } else if (token.startsWith('[') && token.endsWith(']')) {
      const inner = token.slice(1, -1);
      const citeMatch = /^([A-Za-z0-9:_-]{2,60})(?:,\s*p\.?\s*(\d{1,4}))?$/.exec(inner);
      const paper = citeMatch ? papersById.get(citeMatch[1]) : undefined;
      if (paper && citeMatch) {
        const pageNum = citeMatch[2] ? Number(citeMatch[2]) : undefined;
        const pageSuffix = pageNum ? `, p. ${pageNum}` : '';
        const sentenceContext = text
          .slice(Math.max(0, match.index - 240), Math.min(text.length, match.index + 200))
          .replace(/\[[^\]]+\]/g, '')
          .trim();
        parts.push(
          <button
            key={key++}
            type="button"
            className="research-cite-btn"
            title={paper.pdfUrl ? `Show in paper: ${paper.title}` : paper.title}
            onClick={() => onCiteClick(paper.id, sentenceContext, pageNum)}
          >
            {firstAuthor(paper)}, {paper.year ?? 'n.d.'}{pageSuffix}
          </button>,
        );
      } else {
        parts.push(token);
      }
    }
    lastIndex = tokenRe.lastIndex;
  }
  if (lastIndex < text.length) parts.push(text.slice(lastIndex));
  return parts;
}

function AnswerProse({
  text,
  papersById,
  onCiteClick,
}: {
  text: string;
  papersById: Map<string, ResearchPaper>;
  onCiteClick: (paperId: string, surroundingText: string, page?: number) => void;
}) {
  const blocks = text.split(/\n\n+/);
  return (
    <div className="research-answer-prose">
      {blocks.map((block, idx) => {
        const lines = block.split('\n').map(l => l.trim()).filter(Boolean);
        if (!lines.length) return null;
        const isList = lines.every(l => /^[-*•]\s+/.test(l));
        if (isList) {
          return (
            <ul key={idx}>
              {lines.map((line, li) => (
                <li key={li}>{renderInlineText(line.replace(/^[-*•]\s+/, ''), papersById, onCiteClick)}</li>
              ))}
            </ul>
          );
        }
        return <p key={idx}>{renderInlineText(lines.join(' '), papersById, onCiteClick)}</p>;
      })}
    </div>
  );
}

function toolIcon(tool: string): ReactNode {
  const t = tool.toLowerCase();
  if (t.includes('search')) return <Search size={14} />;
  if (t.includes('map') || t.includes('graph') || t.includes('topic')) return <Network size={14} />;
  if (t.includes('audit') || t.includes('code') || t.includes('repo')) return <Code2 size={14} />;
  if (t.includes('benchmark')) return <FlaskConical size={14} />;
  if (t.includes('pdf') || t.includes('passage') || t.includes('paper')) return <FileText size={14} />;
  if (t.includes('path') || t.includes('explain') || t.includes('query')) return <Compass size={14} />;
  return <Wrench size={14} />;
}

interface TraceStepItem {
  step: number;
  tool: string;
  summary: string;
  detail?: string;
}

/** AgentShot-style single tool card: compact row, tool icon or spinner, animated beam while running, expandable detail. */
function ToolStepCard({
  step,
  running = false,
}: {
  step: TraceStepItem;
  running?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const expandable = Boolean(step.detail?.trim() || step.summary.length > 78);
  return (
    <div className={`op-tool-card${running ? ' op-beam is-running' : ''}`}>
      <button
        type="button"
        className="op-tool-row"
        onClick={() => expandable && setOpen(v => !v)}
        style={{ cursor: expandable ? 'pointer' : 'default' }}
      >
        <span className={`op-tool-icon${running ? ' is-running' : ''}`} aria-hidden="true">
          {running ? <Loader2 size={14} className="op-spin" /> : toolIcon(step.tool)}
        </span>
        <span className="op-tool-label">{step.summary || toolLabel(step.tool)}</span>
        <span className="op-tool-tag">{toolLabel(step.tool)}</span>
        {expandable && (
          <ChevronRight size={13} className={`op-tool-chevron${open ? ' open' : ''}`} aria-hidden="true" />
        )}
      </button>
      {open && (
        <div className="op-tool-detail">
          <div className="op-tool-detail-text">{step.summary}</div>
          {step.detail && <pre className="op-tool-detail-pre">{step.detail}</pre>}
        </div>
      )}
    </div>
  );
}

/** AgentShot-style tool trace: 1–2 steps render as individual cards; 3+ steps fold into a single expandable StepGroup row. */
function AgentToolTrace({
  steps,
  running = false,
  defaultTitle = 'Thinking…',
}: {
  steps: TraceStepItem[];
  running?: boolean;
  defaultTitle?: string;
}) {
  const [open, setOpen] = useState(false);
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    if (!running) {
      setElapsed(0);
      return;
    }
    setElapsed(0);
    const started = Date.now();
    const timer = setInterval(() => {
      setElapsed(Math.floor((Date.now() - started) / 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, [running]);

  if (steps.length === 0) {
    if (!running) return null;
    return (
      <div className="op-tool-card op-beam is-running" role="status" aria-live="polite">
        <div className="op-tool-row">
          <span className="op-tool-icon is-running" aria-hidden="true">
            <Loader2 size={14} className="op-spin" />
          </span>
          <span className="op-tool-label">{defaultTitle}</span>
          {elapsed > 0 && <span className="op-tool-meta">{elapsed}s</span>}
        </div>
      </div>
    );
  }

  if (steps.length < 3) {
    return (
      <div className="op-tool-stack" role={running ? 'status' : undefined} aria-live={running ? 'polite' : undefined}>
        {steps.map((s, idx) => (
          <ToolStepCard key={`${s.step}-${idx}`} step={s} running={running && idx === steps.length - 1} />
        ))}
      </div>
    );
  }

  const last = steps[steps.length - 1];
  return (
    <div className={`op-tool-card op-step-group${running ? ' op-beam is-running' : ''}`} role={running ? 'status' : undefined} aria-live={running ? 'polite' : undefined}>
      <button type="button" className="op-tool-row" onClick={() => setOpen(v => !v)}>
        <span className={`op-tool-icon${running ? ' is-running' : ''}`} aria-hidden="true">
          {running ? <Loader2 size={14} className="op-spin" /> : toolIcon(last.tool)}
        </span>
        <span className="op-tool-label">
          {running ? (last.summary || toolLabel(last.tool)) : `${steps.length} steps · ${last.summary || toolLabel(last.tool)}`}
        </span>
        <span className="op-tool-meta">
          {running ? `step ${steps.length}${elapsed > 0 ? ` · ${elapsed}s` : ''}` : `${steps.length} steps`}
        </span>
        <ChevronRight size={13} className={`op-tool-chevron${open ? ' open' : ''}`} aria-hidden="true" />
      </button>
      {open && (
        <div className="op-step-group-body">
          {steps.map((s, idx) => (
            <ToolStepCard key={`${s.step}-${idx}`} step={s} running={running && idx === steps.length - 1} />
          ))}
        </div>
      )}
    </div>
  );
}

export default function ResearchPage() {
  const { topicId, sessionId: routeSessionId } = useParams<{ topicId?: string; sessionId?: string }>();
  const { pathname } = useLocation();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();

  const [config, setConfig] = useState<ResearchConfig | null>(null);
  const [recentTopics, setRecentTopics] = useState<ResearchTopicSummary[]>([]);
  const [authConfig, setAuthConfig] = useState<AuthPublicConfig>({ enabled: false, supabaseUrl: null, publishableKey: null });
  const [authReady, setAuthReady] = useState(false);
  const [userSession, setUserSession] = useState<GoTrueSession | null>(loadStoredAuth);
  const [savedSessions, setSavedSessions] = useState<SavedSessionSummary[]>([]);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [homeView, setHomeView] = useState<'prompt' | 'explore'>(pathname === '/explore' ? 'explore' : 'prompt');
  const [authError, setAuthError] = useState('');
  const [signInModal, setSignInModal] = useState<{ open: boolean; reason?: string }>({ open: false });
  const [quota, setQuota] = useState<{ used: number; limit: number; remaining: number } | null>(null);

  const [homeChatTurns, setHomeChatTurns] = useState<HomeChatTurn[]>([]);
  const [homePendingBySession, setHomePendingBySession] = useState<
    Record<string, { prompt: string; steps: Array<{ step: number; tool: string; summary: string }> }>
  >({});
  const [homeActiveTopicId, setHomeActiveTopicId] = useState<string | undefined>(undefined);
  const [homeActiveMapSummary, setHomeActiveMapSummary] = useState<{ topicId: string; title: string; paperCount: number; themeCount: number } | null>(null);
  const [homeSessionId, setHomeSessionId] = useState<string | undefined>(routeSessionId);
  const homeSessionIdRef = useRef<string | undefined>(routeSessionId);
  homeSessionIdRef.current = homeSessionId;
  const loadedRouteSessionRef = useRef<string | undefined>(undefined);
  const homeChatScrollRef = useRef<HTMLDivElement>(null);

  const currentHomePending = homeSessionId ? homePendingBySession[homeSessionId] : undefined;
  const homeChatBusy = Boolean(currentHomePending);
  const homePendingPrompt = currentHomePending?.prompt ?? '';
  const homeChatSteps = currentHomePending?.steps ?? [];

  const [topicInput, setTopicInput] = useState(searchParams.get('topic') ?? '');
  const [topicInputFocused, setTopicInputFocused] = useState(false);
  const [topicSuggestions, setTopicSuggestions] = useState<Paper[]>([]);
  const [topicSearching, setTopicSearching] = useState(false);
  const [landingMode, setLandingMode] = useState<'chat' | 'topic' | 'paper' | 'audit'>('chat');
  const [auditPaperQuery, setAuditPaperQuery] = useState('');
  const [auditPaperResults, setAuditPaperResults] = useState<Paper[]>([]);
  const [auditSearching, setAuditSearching] = useState(false);
  const [pickedAuditPaper, setPickedAuditPaper] = useState<Paper | null>(null);
  const [directRepoUrl, setDirectRepoUrl] = useState('');
  const directZipRef = useRef<HTMLInputElement>(null);
  const [reasoning, setReasoning] = useState<'quick' | 'balanced' | 'deep'>('balanced');
  const [building, setBuilding] = useState(false);
  const [buildStatus, setBuildStatus] = useState('');
  const [buildError, setBuildError] = useState('');
  const [homeGuideNote, setHomeGuideNote] = useState('');

  // Live paper suggestions inside the unified Explore bar (lets users jump directly to a paper's citation graph)
  useEffect(() => {
    const q = topicInput.trim();
    if (topicId || (landingMode !== 'topic' && landingMode !== 'paper') || !topicInputFocused || q.length < 3 || building || isConversationalOnly(q)) {
      setTopicSuggestions([]);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      setTopicSearching(true);
      fetch(`/api/search?q=${encodeURIComponent(q)}&page=1`, { signal: controller.signal })
        .then(r => r.json())
        .then(body => {
          if (!controller.signal.aborted && Array.isArray(body?.results)) {
            setTopicSuggestions(body.results.slice(0, 4));
          }
        })
        .catch(() => {})
        .finally(() => {
          if (!controller.signal.aborted) setTopicSearching(false);
        });
    }, 320);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [topicInput, topicId, landingMode, topicInputFocused, building]);

  // Live paper lookup for the front-screen "Verify paper & code" tab
  useEffect(() => {
    const q = auditPaperQuery.trim();
    if (landingMode !== 'audit' || q.length < 3 || pickedAuditPaper) {
      setAuditPaperResults([]);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      setAuditSearching(true);
      fetch(`/api/search?q=${encodeURIComponent(q)}&page=1`, { signal: controller.signal })
        .then(r => r.json())
        .then(body => {
          if (!controller.signal.aborted && Array.isArray(body?.results)) {
            setAuditPaperResults(body.results.slice(0, 6));
          }
        })
        .catch(() => {})
        .finally(() => {
          if (!controller.signal.aborted) setAuditSearching(false);
        });
    }, 320);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [auditPaperQuery, landingMode, pickedAuditPaper]);
  const [modelPrefs, setModelPrefs] = useState<StoredModelPrefs>(loadModelPrefs);
  const [modelModalOpen, setModelModalOpen] = useState(false);

  function updateModelPrefs(next: StoredModelPrefs) {
    setModelPrefs(next);
    saveModelPrefs(next);
  }

  const [graph, setGraph] = useState<ResearchTopicGraph | null>(null);
  const [loadingTopic, setLoadingTopic] = useState(false);

  // Workspace UI state
  const [railTab, setRailTab] = useState<'themes' | 'papers'>('themes');
  const [mobilePane, setMobilePane] = useState<'themes' | 'graph' | 'qa'>('graph');
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [activeCommunity, setActiveCommunity] = useState<number | null>(null);
  const [highlightedIds, setHighlightedIds] = useState<string[]>([]);
  const [nodeFilter, setNodeFilter] = useState<'all' | 'paper' | 'concept'>('all');
  const [edgeFilter, setEdgeFilter] = useState<'all' | 'citation' | 'semantic'>('all');

  // Path tracer
  const [pathOpen, setPathOpen] = useState(false);
  const [pathFrom, setPathFrom] = useState('');
  const [pathTo, setPathTo] = useState('');
  const [pathBusy, setPathBusy] = useState(false);
  const [pathResult, setPathResult] = useState<ResearchPathResult | null>(null);

  // Deepen PDF state
  const [deepeningId, setDeepeningId] = useState<string | null>(null);
  const [deepenNote, setDeepenNote] = useState('');

  // Embedded PDF viewer with yellow passage highlight
  const [pdfModal, setPdfModal] = useState<{
    open: boolean;
    loading: boolean;
    error: string;
    title: string;
    externalUrl: string | null;
    data: LocatePassageResponse | null;
  }>({ open: false, loading: false, error: '', title: '', externalUrl: null, data: null });

  // Paper <-> Code Claim Audit modal
  const [auditModal, setAuditModal] = useState<{
    open: boolean;
    loading: boolean;
    error: string;
    paperId: string;
    title: string;
    hasPdf: boolean;
    data: PaperAuditResponse | null;
  }>({ open: false, loading: false, error: '', paperId: '', title: '', hasPdf: false, data: null });

  // Q&A state
  const [questionInput, setQuestionInput] = useState('');
  const [asking, setAsking] = useState(false);
  const [pendingQuestion, setPendingQuestion] = useState('');
  const [liveSteps, setLiveSteps] = useState<ResearchAgentStep[]>([]);
  const [answers, setAnswers] = useState<ResearchAnswer[]>([]);
  const [qaError, setQaError] = useState('');

  const qaScrollRef = useRef<HTMLDivElement>(null);
  const askAbortRef = useRef<AbortController | null>(null);
  const autoBuildRef = useRef(false);

  // Keep home chat scrolled to the latest prompt, live step, or answer
  useEffect(() => {
    const el = homeChatScrollRef.current;
    if (!el) return;
    const frame = requestAnimationFrame(() => {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    });
    return () => cancelAnimationFrame(frame);
  }, [homeChatTurns.length, homeChatBusy, homePendingPrompt, homeChatSteps.length]);

  // Keep workspace/map Q&A scrolled to the latest question, live step, or answer
  useEffect(() => {
    const el = qaScrollRef.current;
    if (!el) return;
    const frame = requestAnimationFrame(() => {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    });
    return () => cancelAnimationFrame(frame);
  }, [answers.length, asking, pendingQuestion, liveSteps.length]);

  // Sync /c/:sessionId URL parameter (supports direct reload, bookmarking, and Back/Forward navigation)
  useEffect(() => {
    if (topicId) return;
    if (!routeSessionId) {
      loadedRouteSessionRef.current = undefined;
      if (homeSessionIdRef.current) {
        setHomeSessionId(undefined);
        homeSessionIdRef.current = undefined;
        setHomeChatTurns([]);
        setHomeActiveTopicId(undefined);
        setHomeActiveMapSummary(null);
      }
      return;
    }
    if (!authReady) return;
    if (loadedRouteSessionRef.current === routeSessionId) return;
    loadedRouteSessionRef.current = routeSessionId;

    const knownSummary = savedSessions.find(s => s.sessionId === routeSessionId);
    void openSavedChatSession(
      knownSummary ?? {
        sessionId: routeSessionId,
        topicId: 'chat-general',
        title: 'Research chat',
        paperCount: 0,
        themeCount: 0,
        answerCount: 0,
        updatedAt: new Date().toISOString(),
      },
      { skipNavigate: true },
    );
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routeSessionId, authReady, topicId]);

  useEffect(() => {
    setHomeView(pathname === '/explore' ? 'explore' : 'prompt');
  }, [pathname]);

  const clearAllSessionUiState = (redirectToHome = false) => {
    setSavedSessions([]);
    setRecentTopics([]);
    setQuota(null);
    setHomeChatTurns([]);
    setHomePendingBySession({});
    setHomeActiveTopicId(undefined);
    setHomeActiveMapSummary(null);
    setHomeSessionId(undefined);
    homeSessionIdRef.current = undefined;
    loadedRouteSessionRef.current = undefined;
    setAnswers([]);
    setTopicInput('');
    setBuildError('');
    setQaError('');
    if (redirectToHome && (pathname.startsWith('/c/') || (pathname.startsWith('/research/') && searchParams.has('session')))) {
      navigate('/', { replace: true });
    }
  };

  // Sync auth state across tabs (if user signs out or switches accounts in another tab, clear immediately)
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== AUTH_STORAGE_KEY) return;
      const next = loadStoredAuth();
      setUserSession(next);
      clearAllSessionUiState(true);
      if (next && authReady) {
        void listUserSessions(authConfig).then(setSavedSessions);
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authConfig, authReady, pathname, searchParams]);

  useEffect(() => {
    let active = true;
    purgeLegacyLocalSessions();
    void fetchAuthConfig().then(async cfg => {
      if (!active) return;
      setAuthConfig(cfg);
      const token = await getValidAccessToken(cfg);
      if (!active) return;
      if (!token) {
        setUserSession(null);
        setQuota(null);
        setRecentTopics([]);
      } else {
        setUserSession(loadStoredAuth());
      }
      setAuthReady(true);
      const list = await listUserSessions(cfg);
      if (!active) return;
      if (token && !loadStoredAuth()) {
        // Token was rejected (401) by /api/sessions
        setUserSession(null);
        setQuota(null);
        setRecentTopics([]);
        setSavedSessions([]);
        return;
      }
      setSavedSessions(list);
      if (token) {
        fetch('/api/quota', { headers: { Authorization: `Bearer ${token}` } })
          .then(r => r.json())
          .then(body => {
            if (active && body?.signedIn) {
              setQuota({ used: Number(body.used ?? 0), limit: Number(body.limit ?? 50), remaining: Number(body.remaining ?? 0) });
            }
          })
          .catch(() => {});

        fetch('/api/research/topics', { headers: { Authorization: `Bearer ${token}` } })
          .then(r => r.json())
          .then(body => {
            if (active && Array.isArray(body?.topics)) {
              const valid = body.topics
                .map((t: unknown) => ResearchTopicSummarySchema.safeParse(t))
                .filter((r: { success: boolean }) => r.success)
                .map((r: { data: ResearchTopicSummary }) => r.data);
              setRecentTopics(valid);
            }
          })
          .catch(() => {});
      }
    });
    fetch('/api/research/config')
      .then(r => r.json())
      .then(body => {
        const parsed = ResearchConfigSchema.safeParse(body);
        if (parsed.success) setConfig(parsed.data);
      })
      .catch(() => {});

    return () => {
      active = false;
    };
  }, [topicId]);

  const activeTopicSessionRef = useRef<string | null>(null);

  useEffect(() => {
    if (!topicId) {
      setGraph(null);
      activeTopicSessionRef.current = null;
      return;
    }
    let cancelled = false;
    setLoadingTopic(true);
    setBuildError('');
    setSelectedNodeId(null);
    setActiveCommunity(null);
    setHighlightedIds([]);
    setPathResult(null);
    setAnswers([]);
    setQaError('');
    activeTopicSessionRef.current = searchParams.get('session');

    fetch(`/api/research/topics/${encodeURIComponent(topicId)}`)
      .then(async res => {
        const body = await res.json();
        if (!res.ok) throw new Error(body.error || 'Could not load topic graph.');
        const parsed = ResearchTopicGraphSchema.safeParse(body);
        if (!parsed.success) throw new Error('Received malformed topic graph data.');
        return parsed.data;
      })
      .then(data => {
        if (!cancelled) {
          setGraph(data);
        }
      })
      .catch(err => {
        if (!cancelled) setBuildError(err instanceof Error ? err.message : 'Could not load topic graph.');
      })
      .finally(() => {
        if (!cancelled) setLoadingTopic(false);
      });

    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [topicId]);

  // Restore saved Q&A conversation only after auth is ready and only for an explicitly attached session ID
  useEffect(() => {
    if (!topicId || !graph || !authReady) return;
    const sid = searchParams.get('session');
    if (!sid) {
      setAnswers([]);
      return;
    }
    let cancelled = false;
    void loadUserSession(authConfig, sid).then(saved => {
      if (!cancelled) {
        setAnswers(saved?.answers ?? []);
      }
    });
    return () => { cancelled = true; };
  }, [topicId, graph, authReady, authConfig, searchParams]);

  // Allow opening directly from a Paper Graph via /research?topic=...&seeds=W1,W2
  useEffect(() => {
    const initialTopic = searchParams.get('topic')?.trim();
    const initialSeeds = searchParams.get('seeds')?.split(',').map(s => s.trim()).filter(Boolean) ?? [];
    if (!topicId && initialTopic && !autoBuildRef.current) {
      autoBuildRef.current = true;
      setTopicInput(initialTopic);
      void startBuild(initialTopic, { seedPaperIds: initialSeeds });
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [topicId, searchParams]);

  const papersById = useMemo(
    () => new Map((graph?.papers ?? []).map(p => [p.id, p])),
    [graph],
  );
  const nodesById = useMemo(
    () => new Map((graph?.nodes ?? []).map(n => [n.id, n])),
    [graph],
  );
  const communitiesById = useMemo(
    () => new Map((graph?.communities ?? []).map(c => [c.id, c])),
    [graph],
  );
  const highlightedSet = useMemo(() => new Set(highlightedIds), [highlightedIds]);

  const selectedNode = selectedNodeId ? nodesById.get(selectedNodeId) ?? null : null;
  const selectedPaper = selectedNode?.paperId ? papersById.get(selectedNode.paperId) ?? null : null;
  const selectedNeighbors = useMemo(() => {
    if (!selectedNode || !graph) return [];
    const list: Array<{ id: string; label: string; relation: string; confidence: string }> = [];
    for (const edge of graph.edges) {
      if (edge.source === selectedNode.id) {
        const nb = nodesById.get(edge.target);
        if (nb) list.push({ id: nb.id, label: nb.label, relation: edge.relation, confidence: edge.confidence });
      } else if (edge.target === selectedNode.id) {
        const nb = nodesById.get(edge.source);
        if (nb) list.push({ id: nb.id, label: nb.label, relation: edge.relation, confidence: edge.confidence });
      }
    }
    return list.slice(0, 14);
  }, [selectedNode, graph, nodesById]);

  async function startBuild(
    topicText: string,
    opts: { refresh?: boolean; seedPaperIds?: string[]; modeOverride?: 'auto' | 'structural' } = {},
  ) {
    const clean = topicText.trim();
    if (clean.length < 2 || building) return;
    setBuilding(true);
    setBuildError('');
    setBuildStatus('Starting topic search...');

    try {
      const effectivePaperLimit = reasoning === 'quick' ? 10 : reasoning === 'deep' ? 20 : 14;
      const effectiveMode = opts.modeOverride ?? (reasoning === 'quick' ? 'structural' : 'auto');
      const response = await fetch('/api/research/topics?stream=1', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', ...buildModelHeaders(modelPrefs) },
        body: JSON.stringify({
          topic: clean,
          paperLimit: effectivePaperLimit,
          mode: effectiveMode,
          ...(opts.refresh ? { refresh: true } : {}),
          ...(opts.seedPaperIds?.length ? { seedPaperIds: opts.seedPaperIds } : {}),
        }),
      });

      if (!response.ok && !response.headers.get('content-type')?.includes('text/event-stream')) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.error || 'Failed to build topic graph.');
      }

      let built: ResearchTopicGraph | null = null;
      let streamError = '';
      await consumeSse(response, (event, data) => {
        if (event === 'progress' && data && typeof data === 'object' && 'detail' in data) {
          setBuildStatus(String((data as { detail: unknown }).detail));
        } else if (event === 'result') {
          const parsed = ResearchTopicGraphSchema.safeParse(data);
          if (parsed.success) built = parsed.data;
        } else if (event === 'error' && data && typeof data === 'object' && 'error' in data) {
          streamError = String((data as { error: unknown }).error);
        }
      });

      if (streamError) throw new Error(streamError);
      if (!built) throw new Error('The server did not return a topic graph.');
      const resolved = built as ResearchTopicGraph;
      setGraph(resolved);
      const sid = createTopicSessionId(resolved.meta.topicId);
      activeTopicSessionRef.current = sid;
      const nowIso = new Date().toISOString();
      await persistUserSession(authConfig, {
        sessionId: sid,
        topicId: resolved.meta.topicId,
        title: resolved.meta.topic,
        paperCount: resolved.meta.paperCount,
        themeCount: resolved.meta.communityCount,
        answers: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      setSavedSessions(await listUserSessions(authConfig));
      navigate(`/research/${resolved.meta.topicId}?session=${encodeURIComponent(sid)}`);
    } catch (err) {
      setBuildError(err instanceof Error ? err.message : 'Could not build topic graph.');
    } finally {
      setBuilding(false);
      setBuildStatus('');
    }
  }

  function toStoredResearchAnswers(turns: HomeChatTurn[]): ResearchAnswer[] {
    const nowIso = new Date().toISOString();
    return turns.map(turn => ({
      question: turn.message,
      answer: turn.reply,
      mode: 'agentic-llm' as const,
      steps: turn.steps.map((s, idx) => ({
        step: Math.max(1, Number(s.step) || idx + 1),
        tool: s.tool.slice(0, 80),
        summary: s.summary.slice(0, 400),
      })),
      citations: turn.papers.slice(0, 12).map(p => ({
        paperId: p.id,
        title: p.title,
        authors: p.authors,
        year: p.year,
        url: p.url || '',
        pdfUrl: p.pdfUrl ?? null,
      })),
      highlightedNodeIds: [],
      graphUpdated: Boolean(turn.topicGraph),
      createdAt: nowIso,
    }));
  }

  async function openSavedChatSession(item: SavedSessionSummary, opts?: { skipNavigate?: boolean }) {
    setHomeView('prompt');
    setBuildError('');
    setHomeSessionId(item.sessionId);
    homeSessionIdRef.current = item.sessionId;
    loadedRouteSessionRef.current = item.sessionId;
    setHomeChatTurns([]);
    const hasMapInitially = Boolean(item.topicId && item.topicId !== 'chat-general' && (item.paperCount > 0 || item.themeCount > 0));
    setHomeActiveTopicId(hasMapInitially ? item.topicId : undefined);
    setHomeActiveMapSummary(
      hasMapInitially
        ? { topicId: item.topicId, title: item.title, paperCount: item.paperCount, themeCount: item.themeCount }
        : null,
    );
    const targetPath = `/c/${encodeURIComponent(item.sessionId)}`;
    if (!opts?.skipNavigate && pathname !== targetPath) {
      navigate(targetPath);
    }

    const loaded = await loadUserSession(authConfig, item.sessionId);
    if (homeSessionIdRef.current !== item.sessionId) return;
    if (!loaded) {
      loadedRouteSessionRef.current = undefined;
      setHomeSessionId(undefined);
      homeSessionIdRef.current = undefined;
      setHomeChatTurns([]);
      setHomeActiveTopicId(undefined);
      setHomeActiveMapSummary(null);
      if (pathname !== '/') navigate('/', { replace: true });
      return;
    }

    const effectiveTopicId = loaded.topicId || item.topicId;
    const effectivePaperCount = loaded.paperCount ?? item.paperCount;
    const effectiveThemeCount = loaded.themeCount ?? item.themeCount;
    const effectiveTitle = loaded.title || item.title;
    const hasMap = Boolean(effectiveTopicId && effectiveTopicId !== 'chat-general' && (effectivePaperCount > 0 || effectiveThemeCount > 0));
    if (hasMap) {
      setHomeActiveTopicId(effectiveTopicId);
      setHomeActiveMapSummary({
        topicId: effectiveTopicId,
        title: effectiveTitle,
        paperCount: effectivePaperCount,
        themeCount: effectiveThemeCount,
      });
    }

    let restoredGraph: ResearchTopicGraph | undefined;
    if (hasMap) {
      try {
        const res = await fetch(`/api/research/topics/${encodeURIComponent(effectiveTopicId)}`);
        if (res.ok && homeSessionIdRef.current === item.sessionId) {
          const parsed = ResearchTopicGraphSchema.safeParse(await res.json());
          if (parsed.success) {
            restoredGraph = parsed.data;
            setHomeActiveMapSummary({
              topicId: parsed.data.meta.topicId,
              title: parsed.data.meta.topic,
              paperCount: parsed.data.meta.paperCount,
              themeCount: parsed.data.meta.communityCount,
            });
          }
        }
      } catch {
        // Keep lightweight artifact summary if map cache was pruned
      }
    }

    if (homeSessionIdRef.current !== item.sessionId) return;
    const savedAnswers = loaded?.answers ?? [];
    const turns: HomeChatTurn[] = savedAnswers.map((ans, idx) => ({
      message: ans.question,
      reply: ans.answer,
      steps: ans.steps.map(s => ({ step: s.step, tool: s.tool, summary: s.summary })),
      papers: ans.citations.map(c => ({
        id: c.paperId,
        title: c.title,
        authors: c.authors,
        year: c.year,
        citations: 0,
        venue: '',
        abstract: '',
        url: c.url,
        pdfUrl: c.pdfUrl,
        doi: null,
        openAccess: Boolean(c.pdfUrl),
        references: [],
        topics: [],
      })),
      topicGraph: (ans.graphUpdated || idx === savedAnswers.length - 1) ? restoredGraph : undefined,
    }));
    setHomeChatTurns(turns);
  }

  async function sendHomeChat(rawText: string) {
    const clean = rawText.trim();
    if (!clean || homeChatBusy) return;

    const originSessionId = homeSessionId
      || `chat_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const originTurns = [...homeChatTurns];
    const originTopicId = homeActiveTopicId;
    const originMapSummary = homeActiveMapSummary;

    if (!homeSessionId) {
      setHomeSessionId(originSessionId);
      homeSessionIdRef.current = originSessionId;
      loadedRouteSessionRef.current = originSessionId;
      navigate(`/c/${encodeURIComponent(originSessionId)}`, { replace: true });
    }

    setHomePendingBySession(prev => ({
      ...prev,
      [originSessionId]: { prompt: clean, steps: [] },
    }));
    setBuildError('');
    setTopicInput('');

    const modelHeaders = buildModelHeaders(modelPrefs);
    const hasOwnModel = Object.keys(modelHeaders).length > 0;
    const accessToken = hasOwnModel ? null : await getValidAccessToken(authConfig);

    // If neither signed in nor using own model/key, open the clean Sign-In / Add-Key modal
    if (!hasOwnModel && !accessToken) {
      setHomePendingBySession(prev => {
        const next = { ...prev };
        delete next[originSessionId];
        return next;
      });
      if (homeSessionIdRef.current === originSessionId) {
        setTopicInput(clean);
        setSignInModal({ open: true, reason: 'Sign in with Google for free daily messages, or connect your own API key.' });
      }
      return;
    }

    const history = originTurns.slice(-5).flatMap(t => [
      { role: 'user' as const, content: t.message },
      { role: 'assistant' as const, content: t.reply.slice(0, 1400) },
    ]);

    try {
      const response = await fetch('/api/research/chat?stream=1', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          ...modelHeaders,
          ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        },
        body: JSON.stringify({
          message: clean,
          history,
          reasoning,
          ...(originTopicId ? { activeTopicId: originTopicId } : {}),
        }),
      });

      if (!response.ok && !response.headers.get('content-type')?.includes('text/event-stream')) {
        const body = (await response.json().catch(() => ({}))) as { code?: string; error?: string; quota?: { used: number; limit: number; remaining: number } };
        if (body.quota) setQuota(body.quota);
        if (body.code === 'auth_or_key_required') {
          if (homeSessionIdRef.current === originSessionId) {
            setTopicInput(clean);
            setSignInModal({ open: true, reason: body.error });
          }
          return;
        }
        if (body.code === 'quota_exceeded' || body.code === 'server_llm_unconfigured') {
          if (homeSessionIdRef.current === originSessionId) {
            setBuildError(body.error || 'Add your own API key to continue.');
          }
          return;
        }
        throw new Error(body.error || 'Chat request failed.');
      }

      let finalTurn: HomeChatTurn | null = null;
      let streamErr = '';
      await consumeSse(response, (event, data) => {
        if (event === 'step' && data && typeof data === 'object') {
          const stepItem = data as { step: number; tool: string; summary: string };
          setHomePendingBySession(prev => {
            const cur = prev[originSessionId];
            if (!cur) return prev;
            return { ...prev, [originSessionId]: { ...cur, steps: [...cur.steps, stepItem] } };
          });
        } else if (event === 'result' && data && typeof data === 'object') {
          const r = data as {
            message: string;
            reply: string;
            steps?: Array<{ step: number; tool: string; summary: string }>;
            papers?: Paper[];
            topicGraph?: ResearchTopicGraph;
            audit?: PaperAuditResponse;
            quota?: { used: number; limit: number; remaining: number };
          };
          if (r.quota) setQuota(r.quota);
          if (r.topicGraph?.meta.topicId && homeSessionIdRef.current === originSessionId) {
            setHomeActiveTopicId(r.topicGraph.meta.topicId);
            setHomeActiveMapSummary({
              topicId: r.topicGraph.meta.topicId,
              title: r.topicGraph.meta.topic,
              paperCount: r.topicGraph.meta.paperCount,
              themeCount: r.topicGraph.meta.communityCount,
            });
          }
          finalTurn = {
            message: r.message || clean,
            reply: r.reply || '',
            steps: r.steps ?? [],
            papers: r.papers ?? [],
            topicGraph: r.topicGraph,
            audit: r.audit,
          };
        } else if (event === 'error' && data && typeof data === 'object' && 'error' in data) {
          streamErr = String((data as { error: unknown }).error);
        }
      });

      if (streamErr) throw new Error(streamErr);
      if (finalTurn) {
        const resolvedTurn = finalTurn as HomeChatTurn;
        const nextTurns = [...originTurns, resolvedTurn];
        if (homeSessionIdRef.current === originSessionId) {
          setHomeChatTurns(nextTurns);
        }
        const nowIso = new Date().toISOString();
        const activeTopic = resolvedTurn.topicGraph?.meta.topicId || originTopicId || 'chat-general';
        const sessionTitle =
          resolvedTurn.topicGraph?.meta.topic
          || originMapSummary?.title
          || nextTurns[0]?.message.slice(0, 80)
          || clean.slice(0, 80);
        void persistUserSession(authConfig, {
          sessionId: originSessionId,
          topicId: activeTopic,
          title: sessionTitle,
          paperCount: resolvedTurn.topicGraph?.meta.paperCount ?? originMapSummary?.paperCount ?? resolvedTurn.papers.length,
          themeCount: resolvedTurn.topicGraph?.meta.communityCount ?? originMapSummary?.themeCount ?? 0,
          answers: toStoredResearchAnswers(nextTurns),
          createdAt: nowIso,
          updatedAt: nowIso,
        }).then(() => listUserSessions(authConfig).then(setSavedSessions)).catch(() => {});
      }
    } catch (err) {
      if (homeSessionIdRef.current === originSessionId) {
        setBuildError(err instanceof Error ? err.message : 'Chat request failed.');
      }
    } finally {
      setHomePendingBySession(prev => {
        const next = { ...prev };
        delete next[originSessionId];
        return next;
      });
    }
  }

  function handleBuildSubmit(event: FormEvent) {
    event.preventDefault();
    const clean = topicInput.trim();
    if (!clean) return;
    setTopicInputFocused(false);
    setBuildError('');
    setHomeGuideNote('');

    if (landingMode === 'paper' || looksLikeDirectPaperInput(clean)) {
      if (/^W[1-9]\d{4,14}$/.test(clean)) {
        navigate(`/graph/${encodeURIComponent(clean)}`);
      } else {
        navigate(`/search?q=${encodeURIComponent(clean)}`);
      }
      return;
    }

    if (landingMode === 'chat') {
      void sendHomeChat(clean);
      return;
    }

    if (isConversationalOnly(clean)) {
      setHomeGuideNote('Enter a research topic to map, or switch off Topic map to chat.');
      return;
    }

    const { topic } = extractCleanTopicFromQuery(clean);
    void startBuild(topic);
  }

  async function handleGoogleLogin() {
    setAuthError('');
    try {
      await startGoogleSignIn(authConfig);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Could not start Google sign-in.');
    }
  }

  async function handleGoogleLogout() {
    await signOutGoTrue(authConfig);
    clearGuestSessions();
    setUserSession(null);
    clearAllSessionUiState(true);
  }

  async function handleDeleteSession(sessionId: string) {
    await removeUserSession(authConfig, sessionId);
    if (homeSessionIdRef.current === sessionId) {
      loadedRouteSessionRef.current = undefined;
      setHomeSessionId(undefined);
      homeSessionIdRef.current = undefined;
      setHomeChatTurns([]);
      setHomeActiveTopicId(undefined);
      setHomeActiveMapSummary(null);
      if (pathname !== '/') navigate('/', { replace: true });
    }
    setSavedSessions(await listUserSessions(authConfig));
  }

  async function handleTracePath(event: FormEvent) {
    event.preventDefault();
    if (!graph || !pathFrom.trim() || !pathTo.trim() || pathBusy) return;
    setPathBusy(true);
    try {
      const params = new URLSearchParams({ from: pathFrom.trim(), to: pathTo.trim() });
      const res = await fetch(`/api/research/topics/${encodeURIComponent(graph.meta.topicId)}/path?${params}`);
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || 'Path lookup failed.');
      const parsed = ResearchPathResultSchema.safeParse(body);
      if (parsed.success) {
        setPathResult(parsed.data);
        setHighlightedIds(parsed.data.nodeIds);
        setActiveCommunity(null);
      }
    } catch {
      setPathResult(null);
    } finally {
      setPathBusy(false);
    }
  }

  async function handleDeepenPaper(paperId: string) {
    if (!graph || deepeningId) return;
    setDeepeningId(paperId);
    setDeepenNote('');
    try {
      const res = await fetch(`/api/research/topics/${encodeURIComponent(graph.meta.topicId)}/deepen`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...buildModelHeaders(modelPrefs) },
        body: JSON.stringify({ paperIds: [paperId] }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || 'PDF indexing failed.');
      const parsed = ResearchTopicGraphSchema.safeParse(body.graph);
      if (parsed.success) setGraph(parsed.data);
      const outcome = Array.isArray(body.results) ? body.results[0] : null;
      if (outcome?.ok) {
        setDeepenNote(`Indexed ${outcome.pages} PDF pages and updated the graph.`);
      } else if (outcome?.reason) {
        setDeepenNote(String(outcome.reason));
      }
    } catch (err) {
      setDeepenNote(err instanceof Error ? err.message : 'PDF indexing failed.');
    } finally {
      setDeepeningId(null);
    }
  }

  function stopQuestion() {
    askAbortRef.current?.abort();
    askAbortRef.current = null;
    setAsking(false);
    setLiveSteps([]);
  }

  async function submitQuestion(text: string, attachments: ComposerAttachment[] = []) {
    const clean = text.trim();
    if (!graph || clean.length < 2 || asking) return;
    const contextTags = attachments
      .map(a => (a.kind === 'paper' ? `[Focus paper: ${a.label} (${a.id})]` : `[Focus theme: ${a.label}]`))
      .join(' ');
    const payloadQuestion = contextTags ? `${clean}\n${contextTags}`.slice(0, 800) : clean;

    const controller = new AbortController();
    askAbortRef.current = controller;
    setAsking(true);
    setPendingQuestion(clean);
    setQaError('');
    setLiveSteps([]);
    setQuestionInput('');

    const history = answers.slice(-3).flatMap(item => [
      { role: 'user' as const, content: item.question },
      { role: 'assistant' as const, content: item.answer.slice(0, 1400) },
    ]);

    try {
      const response = await fetch(`/api/research/topics/${encodeURIComponent(graph.meta.topicId)}/ask?stream=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', ...buildModelHeaders(modelPrefs) },
        body: JSON.stringify({
          question: payloadQuestion,
          history,
          reasoning,
          allowPdfDeepening: reasoning !== 'quick',
        }),
        signal: controller.signal,
      });
      if (!response.ok && !response.headers.get('content-type')?.includes('text/event-stream')) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.error || 'Question failed.');
      }

      let finalAnswer: ResearchAnswer | null = null;
      let streamErr = '';
      await consumeSse(response, (event, data) => {
        if (event === 'step' && data && typeof data === 'object') {
          const step = data as ResearchAgentStep;
          setLiveSteps(prev => [...prev, step]);
          if (step.nodeIds?.length) setHighlightedIds(step.nodeIds);
        } else if (event === 'result') {
          const parsed = ResearchAnswerSchema.safeParse(data);
          if (parsed.success) finalAnswer = parsed.data;
        } else if (event === 'error' && data && typeof data === 'object' && 'error' in data) {
          streamErr = String((data as { error: unknown }).error);
        }
      });

      if (streamErr) throw new Error(streamErr);
      if (finalAnswer) {
        const resolved: ResearchAnswer = { ...(finalAnswer as ResearchAnswer), question: clean };
        const nextAnswers = [...answers, resolved];
        setAnswers(nextAnswers);
        let sid = searchParams.get('session') || activeTopicSessionRef.current;
        if (!sid) {
          sid = createTopicSessionId(graph.meta.topicId);
          activeTopicSessionRef.current = sid;
        }
        const nowIso = new Date().toISOString();
        void persistUserSession(authConfig, {
          sessionId: sid,
          topicId: graph.meta.topicId,
          title: graph.meta.topic,
          paperCount: graph.meta.paperCount,
          themeCount: graph.meta.communityCount,
          answers: nextAnswers,
          createdAt: nowIso,
          updatedAt: nowIso,
        }).then(() => listUserSessions(authConfig).then(setSavedSessions));
        if (resolved.highlightedNodeIds.length) {
          setHighlightedIds(resolved.highlightedNodeIds);
          setActiveCommunity(null);
        }
        if (resolved.graphUpdated) {
          fetch(`/api/research/topics/${encodeURIComponent(graph.meta.topicId)}`)
            .then(r => r.json())
            .then(body => {
              const updated = ResearchTopicGraphSchema.safeParse(body);
              if (updated.success) setGraph(updated.data);
            })
            .catch(() => {});
        }
        setTimeout(() => {
          qaScrollRef.current?.scrollTo({ top: qaScrollRef.current.scrollHeight, behavior: 'smooth' });
        }, 40);
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        setQaError(err instanceof Error ? err.message : 'Question could not be answered.');
      }
    } finally {
      if (askAbortRef.current === controller) askAbortRef.current = null;
      setAsking(false);
      setPendingQuestion('');
      setLiveSteps([]);
    }
  }

  function focusPaper(paperId: string) {
    const nodeId = `paper:${paperId}`;
    setSelectedNodeId(nodeId);
    setHighlightedIds([nodeId]);
    setActiveCommunity(null);
    setMobilePane('graph');
  }

  function extractClaimForPaper(answer: string, paperId: string, fallbackQuestion: string): string {
    const escaped = paperId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`[^.!?\n]*\\[${escaped}(?:,\\s*p\\.?\\s*\\d+)?\\][^.!?\n]*[.!?]?`, 'gi');
    const matches = answer.match(re)?.map(s => s.replace(/\[[^\]]+\]/g, '').trim()).filter(Boolean) ?? [];
    if (matches.length) {
      return `${matches.slice(0, 2).join(' ')} ${fallbackQuestion}`.slice(0, 900);
    }
    return `${fallbackQuestion} ${answer.slice(0, 450)}`.slice(0, 900);
  }

  async function openInPaper(paperId: string, queryText: string, preferredPages: number[] = []) {
    if (!graph) return;
    const paper = papersById.get(paperId);
    if (!paper) return;
    setPdfModal({
      open: true,
      loading: true,
      error: '',
      title: paper.title,
      externalUrl: safeHref(paper.pdfUrl) ?? safeHref(paper.url) ?? null,
      data: null,
    });
    try {
      const res = await fetch(
        `/api/research/topics/${encodeURIComponent(graph.meta.topicId)}/papers/${encodeURIComponent(paperId)}/locate`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            query: queryText.trim() || graph.meta.topic,
            ...(preferredPages.length ? { preferredPages } : {}),
          }),
        },
      );
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || 'Could not locate passage in PDF.');
      const parsed = LocatePassageResponseSchema.safeParse(body);
      if (!parsed.success) throw new Error('Invalid PDF passage response.');
      setPdfModal(prev => ({ ...prev, loading: false, data: parsed.data }));
    } catch (err) {
      setPdfModal(prev => ({
        ...prev,
        loading: false,
        error: err instanceof Error ? err.message : 'Could not open this paper PDF.',
      }));
    }
  }

  async function openCodeAudit(paperId: string, opts: { repoUrl?: string; refresh?: boolean } = {}) {
    if (!graph) return;
    const paper = papersById.get(paperId);
    if (!paper) return;
    setAuditModal(prev => ({
      open: true,
      loading: true,
      error: '',
      paperId: paper.id,
      title: paper.title,
      hasPdf: Boolean(paper.pdfUrl),
      data: prev.paperId === paper.id ? prev.data : null,
    }));
    try {
      const res = await fetch(
        `/api/research/topics/${encodeURIComponent(graph.meta.topicId)}/papers/${encodeURIComponent(paperId)}/audit`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...buildModelHeaders(modelPrefs) },
          body: JSON.stringify({
            ...(opts.repoUrl ? { repoUrl: opts.repoUrl } : {}),
            ...(opts.refresh ? { refresh: true } : {}),
          }),
        },
      );
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || 'Code audit could not be completed.');
      const parsed = PaperAuditResponseSchema.safeParse(body);
      if (!parsed.success) throw new Error('Invalid code audit response.');
      setAuditModal(prev => ({ ...prev, loading: false, data: parsed.data }));
    } catch (err) {
      setAuditModal(prev => ({
        ...prev,
        loading: false,
        error: err instanceof Error ? err.message : 'Code audit could not be completed.',
      }));
    }
  }

  async function uploadAuditZip(paperId: string, file: File) {
    if (!graph) return;
    setAuditModal(prev => ({ ...prev, loading: true, error: '' }));
    try {
      const buf = await file.arrayBuffer();
      const res = await fetch(
        `/api/research/topics/${encodeURIComponent(graph.meta.topicId)}/papers/${encodeURIComponent(paperId)}/audit-zip?filename=${encodeURIComponent(file.name)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/zip', ...buildModelHeaders(modelPrefs) },
          body: buf,
        },
      );
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || 'Archive audit failed.');
      const parsed = PaperAuditResponseSchema.safeParse(body);
      if (!parsed.success) throw new Error('Invalid code audit response.');
      setAuditModal(prev => ({ ...prev, loading: false, data: parsed.data }));
    } catch (err) {
      setAuditModal(prev => ({
        ...prev,
        loading: false,
        error: err instanceof Error ? err.message : 'Archive audit failed.',
      }));
    }
  }

  async function openStandaloneAudit(paper: Paper, opts: { repoUrl?: string; refresh?: boolean } = {}) {
    setAuditModal({
      open: true,
      loading: true,
      error: '',
      paperId: paper.id,
      title: paper.title,
      hasPdf: false,
      data: null,
    });
    try {
      const res = await fetch('/api/research/audit-paper', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...buildModelHeaders(modelPrefs) },
        body: JSON.stringify({
          paperId: paper.id,
          ...(opts.repoUrl?.trim() ? { repoUrl: opts.repoUrl.trim() } : {}),
          ...(opts.refresh ? { refresh: true } : {}),
        }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || 'Code audit could not be completed.');
      const parsed = PaperAuditResponseSchema.safeParse(body);
      if (!parsed.success) throw new Error('Invalid code audit response.');
      setAuditModal(prev => ({ ...prev, loading: false, data: parsed.data }));
    } catch (err) {
      setAuditModal(prev => ({
        ...prev,
        loading: false,
        error: err instanceof Error ? err.message : 'Code audit could not be completed.',
      }));
    }
  }

  async function uploadStandaloneAuditZip(paper: Paper, file: File) {
    setAuditModal({
      open: true,
      loading: true,
      error: '',
      paperId: paper.id,
      title: paper.title,
      hasPdf: false,
      data: null,
    });
    try {
      const buf = await file.arrayBuffer();
      const res = await fetch(
        `/api/research/audit-paper-zip?paperId=${encodeURIComponent(paper.id)}&filename=${encodeURIComponent(file.name)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/zip', ...buildModelHeaders(modelPrefs) },
          body: buf,
        },
      );
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || 'Archive audit failed.');
      const parsed = PaperAuditResponseSchema.safeParse(body);
      if (!parsed.success) throw new Error('Invalid code audit response.');
      setAuditModal(prev => ({ ...prev, loading: false, data: parsed.data }));
    } catch (err) {
      setAuditModal(prev => ({
        ...prev,
        loading: false,
        error: err instanceof Error ? err.message : 'Archive audit failed.',
      }));
    }
  }

  const badge = activeModelBadge(modelPrefs);

  function handleInlineCiteClick(paperId: string, surroundingText: string, page?: number, fallbackQuestion = '') {
    focusPaper(paperId);
    const paper = papersById.get(paperId);
    if (paper?.pdfUrl) {
      void openInPaper(paperId, `${surroundingText} ${fallbackQuestion}`.trim(), page ? [page] : []);
    }
  }

  const modelModalNode = modelModalOpen ? (
    <ModelSettingsModal
      prefs={modelPrefs}
      onChangePrefs={updateModelPrefs}
      onClose={() => setModelModalOpen(false)}
    />
  ) : null;

  const signInModalNode = signInModal.open ? (
    <SignInModal
      googleEnabled={authConfig.googleEnabled ?? authConfig.enabled}
      googleDisabledReason={authConfig.googleDisabledReason}
      error={authError}
      reason={signInModal.reason}
      freeDailyLimit={authConfig.freeDailyLimit ?? 0}
      onGoogleSignIn={() => {
        void handleGoogleLogin();
      }}
      onUseApiKey={() => {
        setAuthError('');
        setSignInModal({ open: false });
        setModelModalOpen(true);
      }}
      onClose={() => {
        setAuthError('');
        setSignInModal({ open: false });
      }}
    />
  ) : null;

  if (!topicId || (!graph && !loadingTopic)) {
    const userDisplay = userSession?.user.name || userSession?.user.email || 'Account';
    const userInitial = (userDisplay[0] || 'U').toUpperCase();

    return (
      <div className="op-home-shell">
        <aside className={`op-home-sidebar${sidebarOpen ? '' : ' collapsed'}`} aria-label="Navigation and sessions">
          <div className="op-home-sidebar-top">
            <Link
              to="/"
              className="op-home-brand"
              onClick={() => setHomeView('prompt')}
            >
              <svg viewBox="0 0 36 38" aria-hidden="true">
                <path d="M7 29L22 8L29 25L7 29" fill="none" stroke="currentColor" strokeWidth="1.6" />
                <circle cx="7" cy="29" r="5.5" fill="#339b9e" />
                <circle cx="22" cy="8" r="4.5" fill="#73babc" />
                <circle cx="29" cy="25" r="4" fill="#267f83" />
              </svg>
              <span>OPEN PAPERS</span>
            </Link>
            <button
              type="button"
              className="op-home-icon-btn"
              aria-label="Collapse sidebar"
              onClick={() => setSidebarOpen(false)}
            >
              <PanelLeft size={16} />
            </button>
          </div>

          <nav className="op-home-nav" aria-label="Primary">
            <button
              type="button"
              className={`op-home-nav-item${homeView === 'prompt' ? ' active' : ''}`}
              onClick={() => {
                setHomeView('prompt');
                setHomeChatTurns([]);
                setHomeActiveTopicId(undefined);
                setHomeActiveMapSummary(null);
                setHomeSessionId(undefined);
                homeSessionIdRef.current = undefined;
                loadedRouteSessionRef.current = undefined;
                setLandingMode('chat');
                setBuildError('');
                if (pathname !== '/') navigate('/');
              }}
            >
              <Plus size={16} />
              <span>New research</span>
            </button>
            <button
              type="button"
              className={`op-home-nav-item${homeView === 'explore' ? ' active' : ''}`}
              onClick={() => {
                setHomeView('explore');
                if (pathname !== '/explore') navigate('/explore');
              }}
            >
              <Compass size={16} />
              <span>Explore</span>
            </button>
            <Link to="/benchmarks" className="op-home-nav-item">
              <FlaskConical size={16} />
              <span>Benchmarks</span>
            </Link>
            <Link to="/library" className="op-home-nav-item">
              <Library size={16} />
              <span>Library</span>
            </Link>
          </nav>

          <div className="op-home-sessions-section">
            <div className="op-home-sessions-label">
              {userSession ? 'Synced sessions' : 'Sessions'}
            </div>
            <div className="op-home-sessions-list">
              {savedSessions.map(item => (
                <div key={item.sessionId} className={`op-home-session-row${homeSessionId === item.sessionId ? ' active' : ''}`}>
                  <button
                    type="button"
                    className="op-home-session-link op-home-session-btn"
                    title={`${item.title}${item.paperCount ? ` (${item.paperCount} papers)` : ''}${item.answerCount ? ` · ${item.answerCount} messages` : ''}`}
                    onClick={() => void openSavedChatSession(item)}
                  >
                    {item.title}
                  </button>
                  <button
                    type="button"
                    className="op-home-session-del"
                    aria-label={`Delete session ${item.title}`}
                    onClick={() => void handleDeleteSession(item.sessionId)}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              ))}
              {!userSession && savedSessions.length === 0 && (
                <button
                  type="button"
                  className="op-home-sync-hint"
                  style={{ textAlign: 'left' }}
                  onClick={() => setSignInModal({ open: true })}
                >
                  Sign in to sync history
                </button>
              )}
              {userSession && savedSessions.length === 0 && (
                <div className="op-home-sync-hint" style={{ cursor: 'default' }}>
                  No sessions yet
                </div>
              )}
            </div>
          </div>

          <div className="op-home-sidebar-foot">
            {userSession ? (
              <>
                <div className="op-home-user-btn" title={userSession.user.email || userDisplay}>
                  <span className="op-home-avatar">
                    {userSession.user.avatarUrl ? <img src={userSession.user.avatarUrl} alt="" /> : userInitial}
                  </span>
                  <span className="op-home-user-label">{userDisplay}</span>
                </div>
                <button
                  type="button"
                  className="op-home-icon-btn"
                  aria-label="Sign out"
                  title="Sign out"
                  onClick={() => void handleGoogleLogout()}
                >
                  <LogOut size={15} />
                </button>
              </>
            ) : (
              <button
                type="button"
                className="op-home-user-btn"
                onClick={() => setSignInModal({ open: true })}
              >
                <span className="op-home-avatar"><User size={13} /></span>
                <span className="op-home-user-label">Sign in</span>
              </button>
            )}
          </div>
        </aside>

        <main id="main" className="op-home-main">
          <div className="op-home-topbar">
            <div className="op-home-topbar-left">
              {!sidebarOpen && (
                <>
                  <button
                    type="button"
                    className="op-home-icon-btn"
                    aria-label="Open sidebar"
                    onClick={() => setSidebarOpen(true)}
                  >
                    <PanelLeft size={16} />
                  </button>
                  <Link to="/" className="op-home-brand" onClick={() => setHomeView('prompt')}>
                    <span>OPEN PAPERS</span>
                  </Link>
                </>
              )}
            </div>

            <div className="op-home-topbar-right">
              {userSession && quota && quota.limit > 0 && !badge.connected && (
                <span className="home-quota-tag" title="Free daily messages remaining">
                  {quota.remaining}/{quota.limit} left
                </span>
              )}
              <button
                type="button"
                className="research-pill-secondary"
                onClick={() => setModelModalOpen(true)}
              >
                {badge.connected ? <span className="model-dot" aria-hidden="true" /> : <KeyRound size={13} />}
                {badge.label}
              </button>
              {userSession ? (
                <button
                  type="button"
                  className="research-pill-secondary"
                  onClick={() => void handleGoogleLogout()}
                  title={`Signed in as ${userSession.user.email || userDisplay}`}
                >
                  <span className="op-home-avatar" style={{ width: '18px', height: '18px', fontSize: '10px' }}>
                    {userSession.user.avatarUrl ? <img src={userSession.user.avatarUrl} alt="" /> : userInitial}
                  </span>
                  <span>Sign out</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="op-home-login-pill"
                  onClick={() => setSignInModal({ open: true })}
                >
                  Sign in
                </button>
              )}
            </div>
          </div>

          {authError && (
            <div style={{ maxWidth: '680px', margin: '0 auto', padding: '0 24px', width: '100%' }}>
              <div className="research-error-bar" role="alert">{authError}</div>
            </div>
          )}

          {homeView === 'prompt' ? (
            homeChatTurns.length > 0 || homeChatBusy || homeActiveMapSummary ? (
              <div className="home-chat-stage">
                <div className="home-chat-scroll" ref={homeChatScrollRef}>
                  {homeActiveMapSummary && !homeChatTurns.some(t => t.topicGraph?.meta.topicId === homeActiveMapSummary.topicId) && (
                    <div className="home-chat-artifact-bar">
                      <div>
                        <strong>{homeActiveMapSummary.title}</strong>
                        <span>
                          {homeActiveMapSummary.paperCount} papers
                          {homeActiveMapSummary.themeCount > 0 ? ` · ${homeActiveMapSummary.themeCount} themes` : ''}
                          {' · Attached map artifact'}
                        </span>
                      </div>
                      <Link
                        to={homeSessionId
                          ? `/research/${encodeURIComponent(homeActiveMapSummary.topicId)}?session=${encodeURIComponent(homeSessionId)}`
                          : `/research/${encodeURIComponent(homeActiveMapSummary.topicId)}`}
                        className="research-pill-primary"
                        style={{ minHeight: '34px', padding: '0 14px', fontSize: '12.5px' }}
                      >
                        Open map <ArrowRight size={14} />
                      </Link>
                    </div>
                  )}
                  {homeChatTurns.map((turn, idx) => (
                    <article key={idx} className="home-chat-turn">
                      <div className="research-user-bubble">{turn.message}</div>
                      {turn.steps.length > 0 && <AgentToolTrace steps={turn.steps} />}
                      {turn.reply && (
                        <AnswerProse text={turn.reply} papersById={new Map()} onCiteClick={() => {}} />
                      )}
                      {turn.topicGraph && (
                        <div className="home-chat-artifact-bar">
                          <div>
                            <strong>{turn.topicGraph.meta.topic}</strong>
                            <span>{turn.topicGraph.meta.paperCount} papers · {turn.topicGraph.meta.communityCount} themes</span>
                          </div>
                          <Link
                            to={homeSessionId
                              ? `/research/${encodeURIComponent(turn.topicGraph.meta.topicId)}?session=${encodeURIComponent(homeSessionId)}`
                              : `/research/${encodeURIComponent(turn.topicGraph.meta.topicId)}`}
                            className="research-pill-primary"
                            style={{ minHeight: '34px', padding: '0 14px', fontSize: '12.5px' }}
                          >
                            Open map <ArrowRight size={14} />
                          </Link>
                        </div>
                      )}
                      {turn.audit && (
                        <div className="home-chat-artifact-bar">
                          <div>
                            <strong>{turn.audit.paperTitle}</strong>
                            <span>
                              {turn.audit.repo
                                ? `${turn.audit.repo.fullName} · ${turn.audit.summary.matched} matched · ${turn.audit.summary.differs} differs`
                                : turn.audit.overview.slice(0, 90)}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="research-pill-primary"
                            style={{ minHeight: '34px', padding: '0 14px', fontSize: '12.5px' }}
                            onClick={() =>
                              setAuditModal({
                                open: true,
                                loading: false,
                                error: '',
                                paperId: turn.audit!.paperId,
                                title: turn.audit!.paperTitle,
                                hasPdf: false,
                                data: turn.audit!,
                              })
                            }
                          >
                            Open audit
                          </button>
                        </div>
                      )}
                      {turn.papers.length > 0 && (
                        <div className="home-chat-papers">
                          {turn.papers.slice(0, 6).map(p => (
                            <div key={p.id} className="home-chat-paper-card">
                              <strong>{p.title}</strong>
                              <span>{p.authors[0] || 'Unknown'} · {p.year ?? 'n.d.'} · {compactNumber.format(p.citations)} citations</span>
                              <div className="home-chat-paper-actions">
                                <Link to={`/graph/${encodeURIComponent(p.id)}`} className="research-inline-btn">
                                  <GitBranch size={11} /> Graph
                                </Link>
                                <button
                                  type="button"
                                  className="research-inline-btn"
                                  onClick={() => {
                                    setPickedAuditPaper(p);
                                    void openStandaloneAudit(p);
                                  }}
                                >
                                  <Code2 size={11} /> Audit code
                                </button>
                                {safeHref(p.url) && (
                                  <a href={safeHref(p.url)} target="_blank" rel="noreferrer" className="research-inline-btn">
                                    <ExternalLink size={11} /> Record
                                  </a>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </article>
                  ))}

                  {homeChatBusy && (
                    <article className="home-chat-turn">
                      {homePendingPrompt && (
                        <div className="research-user-bubble">{homePendingPrompt}</div>
                      )}
                      <AgentToolTrace steps={homeChatSteps} running defaultTitle="Thinking…" />
                    </article>
                  )}

                  {buildError && <div className="research-error-bar" role="alert">{buildError}</div>}
                </div>

                <form onSubmit={handleBuildSubmit}>
                  <div className="op-home-composer-box">
                    <input
                      type="text"
                      className="op-home-composer-input"
                      value={topicInput}
                      onChange={e => setTopicInput(e.target.value)}
                      placeholder="Ask a follow-up, search papers, or request a topic map..."
                      aria-label="Message Open Papers"
                      disabled={homeChatBusy}
                      maxLength={1600}
                    />
                    <div className="op-home-composer-bar">
                      <div className="op-home-composer-left">
                        <label className="op-home-subtle-select">
                          <select
                            aria-label="Reasoning level"
                            value={reasoning}
                            onChange={e => setReasoning(e.target.value as 'quick' | 'balanced' | 'deep')}
                            disabled={homeChatBusy}
                          >
                            <option value="quick">Quick</option>
                            <option value="balanced">Balanced</option>
                            <option value="deep">Deep</option>
                          </select>
                        </label>
                      </div>
                      <div className="op-home-composer-right">
                        <button
                          type="button"
                          className="composer-model-btn"
                          onClick={() => setModelModalOpen(true)}
                        >
                          {badge.connected && <span className="model-dot" aria-hidden="true" />}
                          <span>{badge.label}</span>
                        </button>
                        <button
                          type="submit"
                          className="op-home-submit-circle"
                          aria-label="Send"
                          disabled={homeChatBusy || !topicInput.trim()}
                        >
                          <ArrowUp size={16} />
                        </button>
                      </div>
                    </div>
                  </div>
                </form>
              </div>
            ) : (
            <>
              <div className="op-home-center-stage">
                <div className="op-home-wordmark-lockup">
                  <svg viewBox="0 0 36 38" className="op-home-wordmark-logo" aria-hidden="true">
                    <path d="M7 29L22 8L29 25L7 29" fill="none" stroke="#005082" strokeWidth="1.6" />
                    <circle cx="7" cy="29" r="5.5" fill="#339b9e" />
                    <circle cx="22" cy="8" r="4.5" fill="#73babc" />
                    <circle cx="29" cy="25" r="4" fill="#267f83" />
                  </svg>
                  <h1 className="op-home-wordmark">OPEN PAPERS</h1>
                </div>

                <div className="op-home-composer-stack">
                  {landingMode !== 'audit' ? (
                    <form
                      onSubmit={handleBuildSubmit}
                      onBlur={e => {
                        if (!e.currentTarget.contains(e.relatedTarget)) setTopicInputFocused(false);
                      }}
                    >
                      <div className="op-home-composer-box">
                        <input
                          type="text"
                          className="op-home-composer-input"
                          value={topicInput}
                          onFocus={() => setTopicInputFocused(true)}
                          onChange={e => {
                            setTopicInput(e.target.value);
                            if (homeGuideNote) setHomeGuideNote('');
                          }}
                          onKeyDown={e => {
                            if (e.key === 'Escape') setTopicInputFocused(false);
                          }}
                          placeholder={
                            landingMode === 'paper'
                              ? 'Paper title, DOI, or arXiv link...'
                              : landingMode === 'topic'
                                ? 'Research topic...'
                                : 'Ask anything, or search papers...'
                          }
                          aria-label="Ask anything or search papers"
                          disabled={building}
                          maxLength={1600}
                        />

                        <div className="op-home-composer-bar">
                          <div className="op-home-composer-left">
                            <label className="op-home-subtle-select">
                              <select
                                aria-label="Reasoning level"
                                value={reasoning}
                                onChange={e => setReasoning(e.target.value as 'quick' | 'balanced' | 'deep')}
                                disabled={building}
                              >
                                <option value="quick">Quick</option>
                                <option value="balanced">Balanced</option>
                                <option value="deep">Deep</option>
                              </select>
                            </label>
                          </div>

                          <div className="op-home-composer-right">
                            <button
                              type="button"
                              className="composer-model-btn"
                              onClick={() => setModelModalOpen(true)}
                            >
                              {badge.connected && <span className="model-dot" aria-hidden="true" />}
                              <span>{badge.label}</span>
                            </button>
                            <button
                              type="submit"
                              className="op-home-submit-circle"
                              aria-label="Submit"
                              disabled={building || !topicInput.trim()}
                            >
                              <ArrowUp size={16} />
                            </button>
                          </div>
                        </div>
                      </div>

                      {topicInputFocused && topicInput.trim().length >= 3 && !isConversationalOnly(topicInput) && !building && (
                        <div className="research-suggest-tray" role="listbox" aria-label="Suggestions">
                          {landingMode !== 'paper' && !looksLikeDirectPaperInput(topicInput) && (
                            <button
                              type="button"
                              className="research-suggest-topic-row"
                              onMouseDown={e => {
                                e.preventDefault();
                                setTopicInputFocused(false);
                                void startBuild(topicInput.trim());
                              }}
                            >
                              <span>Topic map: “{topicInput.trim()}”</span>
                              <ArrowRight size={14} />
                            </button>
                          )}
                          {topicSuggestions.map(p => (
                            <Link
                              key={p.id}
                              to={`/graph/${encodeURIComponent(p.id)}`}
                              className="research-suggest-paper-row"
                              onClick={() => setTopicInputFocused(false)}
                            >
                              <div>
                                <strong>{p.title}</strong>
                                <small>
                                  {p.authors[0] || 'Unknown'} · {p.year ?? 'n.d.'} · {compactNumber.format(p.citations)} citations
                                </small>
                              </div>
                              <ArrowRight size={14} />
                            </Link>
                          ))}
                        </div>
                      )}
                    </form>
                  ) : (
                    <form
                      onSubmit={event => {
                        event.preventDefault();
                        if (pickedAuditPaper) {
                          void openStandaloneAudit(pickedAuditPaper, { repoUrl: directRepoUrl });
                          return;
                        }
                        const q = auditPaperQuery.trim();
                        if (q.length >= 3) {
                          const prompt = directRepoUrl.trim()
                            ? `Find and audit this paper against ${directRepoUrl.trim()}: ${q}`
                            : q;
                          setLandingMode('chat');
                          setAuditPaperQuery('');
                          void sendHomeChat(prompt);
                        }
                      }}
                    >
                      <div className="op-home-composer-box">
                        {pickedAuditPaper ? (
                          <div style={{ padding: '14px 18px 8px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px' }}>
                            <div style={{ minWidth: 0 }}>
                              <strong style={{ display: 'block', fontSize: '14px', fontWeight: 500, color: '#122833' }}>{pickedAuditPaper.title}</strong>
                              <span style={{ fontSize: '12px', color: '#607480' }}>
                                {pickedAuditPaper.authors.slice(0, 3).join(', ') || 'Unknown'} · {pickedAuditPaper.year ?? 'n.d.'}
                              </span>
                            </div>
                            <button
                              type="button"
                              className="research-pill-secondary"
                              onClick={() => { setPickedAuditPaper(null); setAuditPaperQuery(''); }}
                            >
                              Change
                            </button>
                          </div>
                        ) : (
                          <input
                            type="text"
                            className="op-home-composer-input"
                            value={auditPaperQuery}
                            onChange={e => setAuditPaperQuery(e.target.value)}
                            placeholder="Paper title, DOI, or arXiv link..."
                            aria-label="Paper to verify"
                            maxLength={200}
                          />
                        )}

                        <div className="op-home-composer-bar">
                          <div className="op-home-composer-left" />
                          <div className="op-home-composer-right">
                            <button
                              type="button"
                              className="composer-model-btn"
                              onClick={() => setModelModalOpen(true)}
                            >
                              {badge.connected && <span className="model-dot" aria-hidden="true" />}
                              <span>{badge.label}</span>
                            </button>
                            <button
                              type="submit"
                              className="op-home-submit-circle"
                              aria-label="Verify paper against code"
                              disabled={!pickedAuditPaper && auditPaperQuery.trim().length < 3}
                            >
                              <ArrowUp size={16} />
                            </button>
                          </div>
                        </div>
                      </div>

                      {!pickedAuditPaper && (auditSearching || auditPaperResults.length > 0) && (
                        <div className="research-suggest-tray" role="listbox" aria-label="Matching papers">
                          {auditSearching && auditPaperResults.length === 0 && (
                            <div className="composer-mention-empty">Searching…</div>
                          )}
                          {auditPaperResults.map(p => (
                            <button
                              key={p.id}
                              type="button"
                              className="research-paper-option"
                              onClick={() => {
                                setPickedAuditPaper(p);
                                setAuditPaperResults([]);
                              }}
                            >
                              <strong>{p.title}</strong>
                              <span>
                                {p.authors[0] || 'Unknown'} · {p.year ?? 'n.d.'} · {compactNumber.format(p.citations)} citations
                              </span>
                            </button>
                          ))}
                        </div>
                      )}

                      <div className="op-home-subtray">
                        <Code2 size={14} aria-hidden="true" />
                        <input
                          type="text"
                          value={directRepoUrl}
                          onChange={e => setDirectRepoUrl(e.target.value)}
                          placeholder="GitHub, GitLab, Zenodo, project page, or .zip URL"
                          aria-label="Code URL"
                          maxLength={300}
                        />
                        <input
                          ref={directZipRef}
                          type="file"
                          accept=".zip,application/zip"
                          style={{ display: 'none' }}
                          onChange={e => {
                            const file = e.target.files?.[0];
                            e.target.value = '';
                            if (file && pickedAuditPaper) void uploadStandaloneAuditZip(pickedAuditPaper, file);
                          }}
                        />
                        <button
                          type="button"
                          className="research-pill-secondary"
                          style={{ minHeight: '28px', fontSize: '11.5px', padding: '0 10px' }}
                          disabled={!pickedAuditPaper}
                          onClick={() => directZipRef.current?.click()}
                        >
                          <Upload size={12} />
                          .zip
                        </button>
                      </div>
                    </form>
                  )}
                </div>

                {homeGuideNote && (
                  <div className="op-home-guide-card" role="status">
                    <p>{homeGuideNote}</p>
                  </div>
                )}

                {building && buildStatus && (
                  <div className="research-status-bar" style={{ width: '100%' }} role="status" aria-live="polite">
                    <Network size={16} aria-hidden="true" />
                    <span>{buildStatus}</span>
                  </div>
                )}

                {buildError && (
                  <div className="research-error-bar" style={{ width: '100%' }} role="alert">{buildError}</div>
                )}

                <div className="op-home-mode-pills" role="tablist" aria-label="Modes">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={landingMode === 'topic'}
                    className={`op-home-mode-pill${landingMode === 'topic' ? ' active' : ''}`}
                    onClick={() => setLandingMode(m => (m === 'topic' ? 'chat' : 'topic'))}
                  >
                    <Network size={14} />
                    Topic map
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={landingMode === 'paper'}
                    className={`op-home-mode-pill${landingMode === 'paper' ? ' active' : ''}`}
                    onClick={() => setLandingMode(m => (m === 'paper' ? 'chat' : 'paper'))}
                  >
                    <GitBranch size={14} />
                    Paper graph
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={landingMode === 'audit'}
                    className={`op-home-mode-pill${landingMode === 'audit' ? ' active' : ''}`}
                    onClick={() => setLandingMode(m => (m === 'audit' ? 'chat' : 'audit'))}
                  >
                    <Code2 size={14} />
                    Verify paper &amp; code
                  </button>
                  <Link to="/benchmarks" className="op-home-mode-pill">
                    <FlaskConical size={14} />
                    Benchmarks
                  </Link>
                </div>
              </div>

              <div className="op-home-bottom-explore">
                <button
                  type="button"
                  className="op-home-explore-trigger"
                  onClick={() => {
                    setHomeView('explore');
                    navigate('/explore');
                  }}
                >
                  <Compass size={14} />
                  Explore
                </button>
              </div>
            </>
            )
          ) : (
            <div className="op-home-explore-view">
              <div className="op-home-explore-head">
                <h1>Explore</h1>
                <p>Starter topics and example citation graphs.</p>
              </div>

              <section aria-label="Starter topics">
                <div className="research-section-label">Starter topics</div>
                <div className="research-starter-list">
                  {STARTER_TOPICS.map(item => (
                    <button
                      key={item}
                      type="button"
                      className="research-starter-btn"
                      disabled={building}
                      onClick={() => {
                        setTopicInput(item);
                        setHomeView('prompt');
                        void startBuild(item);
                      }}
                    >
                      {item}
                    </button>
                  ))}
                </div>
              </section>

              <section aria-label="Example paper citation graphs">
                <div className="research-section-label">Example paper citation graphs</div>
                <div className="research-examples-grid">
                  {FEATURED_EXAMPLES.map(example => (
                    <Link key={example.id} to={`/graph/${example.id}/graph`} className="research-example-tile">
                      <GraphPreview preview={example} />
                      <h3>
                        {example.title} <span>({example.author}, {example.year})</span>
                      </h3>
                    </Link>
                  ))}
                </div>
              </section>

              {userSession && recentTopics.length > 0 && (
                <section aria-label="Your recent topic maps">
                  <div className="research-section-label">Your recent topic maps</div>
                  <div className="research-recent-list">
                    {recentTopics.map(item => (
                      <Link key={item.topicId} to={`/research/${item.topicId}`} className="research-recent-item">
                        <strong>{item.topic}</strong>
                        <span>
                          {item.paperCount} papers · {item.communityCount} themes · {new Date(item.updatedAt).toLocaleDateString()}
                        </span>
                      </Link>
                    ))}
                  </div>
                </section>
              )}

              <div className="research-feature-strip" aria-label="Capabilities">
                <div className="research-feature-tile">
                  <strong><Network size={15} /> Connected literature map</strong>
                  <p>Cluster papers into themes, trace shortest paths between methods, and reference any paper with @.</p>
                </div>
                <div className="research-feature-tile">
                  <strong><FileText size={15} /> Verified PDF highlights</strong>
                  <p>Click any inline citation to open the paper right inside the app with the supporting passage highlighted.</p>
                </div>
                <div className="research-feature-tile">
                  <strong><Code2 size={15} /> Paper vs. code audit</strong>
                  <p>Inspect GitHub, GitLab, Zenodo, project links, or uploaded .zip archives statically without executing code.</p>
                </div>
              </div>

              <footer className="research-home-footer">
                <span>Open Papers — free, open-source literature exploration &amp; verification.</span>
                <div className="research-home-footer-links">
                  <Link to="/benchmarks">Benchmarks</Link>
                  <Link to="/library">Library</Link>
                  <Link to="/about">About</Link>
                  <a href="https://github.com/0xAdnan/openpapers" target="_blank" rel="noreferrer">GitHub</a>
                </div>
              </footer>
            </div>
          )}
        </main>

        {auditModal.open && (
          <PaperAuditModal
            loading={auditModal.loading}
            error={auditModal.error}
            paperTitle={auditModal.title}
            data={auditModal.data}
            hasPdf={false}
            onRunAudit={opts => {
              if (pickedAuditPaper) void openStandaloneAudit(pickedAuditPaper, opts);
            }}
            onUploadZip={file => {
              if (pickedAuditPaper) void uploadStandaloneAuditZip(pickedAuditPaper, file);
            }}
            onOpenPaperPage={() => {}}
            onClose={() => setAuditModal(prev => ({ ...prev, open: false }))}
          />
        )}
        {signInModalNode}
        {modelModalNode}
      </div>
    );
  }

  if (loadingTopic || !graph) {
    return (
      <main id="main" className="research-landing-shell">
        <div className="research-landing">
          <div className="research-status-bar">Loading topic map...</div>
        </div>
      </main>
    );
  }

  return (
    <main id="main" className="research-workspace">
      <div className="research-toolbar">
        <div className="research-toolbar-left">
          <Link
            to={searchParams.get('session') ? `/c/${encodeURIComponent(searchParams.get('session')!)}` : '/'}
            className="research-back-pill"
            aria-label={searchParams.get('session') ? 'Back to chat' : 'Home'}
          >
            <ArrowLeft size={14} />
            {searchParams.get('session') ? 'Back to chat' : 'Home'}
          </Link>
          <h1 title={graph.meta.topic}>{graph.meta.topic}</h1>
          <div className="research-meta-strip">
            <span>{graph.meta.paperCount} papers</span>
            <span>·</span>
            <span>{graph.meta.communityCount} themes</span>
            <span>·</span>
            <span>{graph.meta.edgeCount} connections</span>
          </div>
        </div>

        <div className="research-toolbar-actions">
          <button
            type="button"
            className="research-pill-secondary"
            onClick={() => setModelModalOpen(true)}
          >
            {badge.connected ? <span className="model-dot" aria-hidden="true" /> : <KeyRound size={13} />}
            {badge.label}
          </button>
          <button
            type="button"
            className="research-pill-secondary"
            disabled={building}
            onClick={() => void startBuild(graph.meta.topic, { refresh: true })}
          >
            <RefreshCw size={13} />
            {building ? 'Rebuilding...' : 'Rebuild'}
          </button>
        </div>
      </div>

      {graph.meta.warning && (
        <div className="research-notice-pill" role="status">
          <Info size={15} aria-hidden="true" />
          <span>{graph.meta.warning}</span>
        </div>
      )}

      {deepenNote && (
        <div className="research-notice-pill" role="status">
          <FileText size={15} aria-hidden="true" />
          <span>{deepenNote}</span>
          <button type="button" aria-label="Dismiss note" onClick={() => setDeepenNote('')}><X size={14} /></button>
        </div>
      )}

      <div className="research-mobile-tabs" role="tablist" aria-label="Workspace panels">
        <button type="button" className={mobilePane === 'themes' ? 'active' : ''} onClick={() => setMobilePane('themes')}>Themes & Papers</button>
        <button type="button" className={mobilePane === 'graph' ? 'active' : ''} onClick={() => setMobilePane('graph')}>Graph</button>
        <button type="button" className={mobilePane === 'qa' ? 'active' : ''} onClick={() => setMobilePane('qa')}>Query</button>
      </div>

      <div className="research-panels" data-pane={mobilePane}>
        {/* Left rail: Themes & Papers */}
        <aside className="research-rail" aria-label="Themes and papers">
          <div className="research-rail-tabs-wrap">
            <div className="research-rail-tabs">
              <button type="button" className={railTab === 'themes' ? 'active' : ''} onClick={() => setRailTab('themes')}>
                Themes ({graph.communities.length})
              </button>
              <button type="button" className={railTab === 'papers' ? 'active' : ''} onClick={() => setRailTab('papers')}>
                Papers ({graph.papers.length})
              </button>
            </div>
          </div>

          <div className="research-rail-scroll">
            {railTab === 'themes' ? (
              <>
                <div>
                  <div className="research-section-label">Research themes</div>
                  <div className="research-mini-list" style={{ gap: '8px' }}>
                    {graph.communities.map(comm => {
                      const active = activeCommunity === comm.id;
                      return (
                        <button
                          key={comm.id}
                          type="button"
                          className={`research-community-card${active ? ' active' : ''}`}
                          onClick={() => {
                            setActiveCommunity(active ? null : comm.id);
                            setHighlightedIds([]);
                            setSelectedNodeId(null);
                          }}
                        >
                          <div className="research-community-head">
                            <span className="research-swatch" style={{ background: communityColor(comm.id) }} />
                            <strong title={comm.label}>{comm.label}</strong>
                          </div>
                          <div className="research-community-meta">
                            {comm.paperIds.length} papers · {comm.size} items
                          </div>
                          {active && comm.summary && (
                            <p className="research-community-summary">{comm.summary}</p>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {graph.godNodes.length > 0 && (
                  <div>
                    <div className="research-section-label">Key concepts</div>
                    <div className="research-mini-list">
                      {graph.godNodes.slice(0, 8).map(hub => (
                        <button
                          key={hub.id}
                          type="button"
                          className="research-mini-item"
                          onClick={() => {
                            setSelectedNodeId(hub.id);
                            setHighlightedIds([]);
                            setActiveCommunity(null);
                            setMobilePane('graph');
                          }}
                        >
                          <span>{hub.label}</span>
                          <span>{hub.edges} links</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {graph.bridges.length > 0 && (
                  <div>
                    <div className="research-section-label">Cross-theme links</div>
                    <div className="research-mini-list">
                      {graph.bridges.slice(0, 5).map((bridge, idx) => (
                        <button
                          key={idx}
                          type="button"
                          className="research-mini-item"
                          title={bridge.why}
                          onClick={() => {
                            setHighlightedIds([bridge.sourceId, bridge.targetId]);
                            setSelectedNodeId(bridge.sourceId);
                            setActiveCommunity(null);
                            setMobilePane('graph');
                          }}
                        >
                          <span>{bridge.sourceLabel} → {bridge.targetLabel}</span>
                          <span>{bridge.confidence === 'EXTRACTED' ? 'Extracted' : 'Inferred'}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </>
            ) : (
              <div className="research-mini-list" style={{ gap: '8px' }}>
                {graph.papers.map(paper => {
                  const isSel = selectedNodeId === `paper:${paper.id}`;
                  return (
                    <div key={paper.id} className={`research-paper-card${isSel ? ' active' : ''}`}>
                      <button type="button" className="research-paper-title" onClick={() => focusPaper(paper.id)}>
                        {paper.title}
                      </button>
                      <div className="research-paper-meta">
                        <span>{firstAuthor(paper)}, {paper.year ?? 'n.d.'}</span>
                        <span>·</span>
                        <span>{compactNumber.format(paper.citations)} citations</span>
                        {paper.venue && <><span>·</span><span>{paper.venue}</span></>}
                      </div>
                      <div className="research-paper-actions">
                        <div>
                          {paper.pdfIndexed ? (
                            <button
                              type="button"
                              className="research-inline-btn"
                              onClick={() => void openInPaper(paper.id, graph.meta.topic)}
                            >
                              <FileText size={11} />
                              Open PDF ({paper.pdfPages}p)
                            </button>
                          ) : paper.pdfUrl ? (
                            <div style={{ display: 'inline-flex', gap: '6px', alignItems: 'center' }}>
                              <button
                                type="button"
                                className="research-inline-btn"
                                onClick={() => void openInPaper(paper.id, graph.meta.topic)}
                              >
                                <FileText size={11} />
                                Open PDF
                              </button>
                              <button
                                type="button"
                                className="text-button"
                                style={{ fontSize: '11px' }}
                                disabled={deepeningId !== null}
                                onClick={() => void handleDeepenPaper(paper.id)}
                              >
                                {deepeningId === paper.id ? 'Indexing...' : 'Index'}
                              </button>
                            </div>
                          ) : (
                            <span style={{ color: 'var(--muted)' }}>Abstract only</span>
                          )}
                        </div>
                        <div style={{ display: 'inline-flex', gap: '8px', alignItems: 'center' }}>
                          <button
                            type="button"
                            className="text-button"
                            style={{ fontSize: '11.5px' }}
                            onClick={() => void openCodeAudit(paper.id)}
                          >
                            Audit code
                          </button>
                          <Link to={`/graph/${encodeURIComponent(paper.id)}`} title="Open citation graph">
                            Citations
                          </Link>
                          {safeHref(paper.url) && (
                            <a href={safeHref(paper.url)} target="_blank" rel="noreferrer" aria-label="Open paper record">
                              <ExternalLink size={12} />
                            </a>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </aside>

        {/* Center pane: Unified Knowledge Graph */}
        <section className="research-center" aria-label="Topic map">
          <div className="research-canvas-bar">
            <div className="research-segmented" role="group" aria-label="Filter nodes">
              {(['all', 'paper', 'concept'] as const).map(mode => (
                <button
                  key={mode}
                  type="button"
                  className={`research-filter-pill${nodeFilter === mode ? ' active' : ''}`}
                  onClick={() => setNodeFilter(mode)}
                >
                  {mode === 'all' ? 'All' : mode === 'paper' ? 'Papers' : 'Concepts'}
                </button>
              ))}
            </div>

            <div className="research-segmented" role="group" aria-label="Filter edges">
              {(['all', 'citation', 'semantic'] as const).map(mode => (
                <button
                  key={mode}
                  type="button"
                  className={`research-filter-pill${edgeFilter === mode ? ' active' : ''}`}
                  onClick={() => setEdgeFilter(mode)}
                >
                  {mode === 'all' ? 'All links' : mode === 'citation' ? 'Citations' : 'Concepts'}
                </button>
              ))}
            </div>

            <div className="research-filter-group">
              {(activeCommunity !== null || highlightedIds.length > 0 || selectedNodeId !== null) && (
                <button
                  type="button"
                  className="research-action-pill"
                  onClick={() => {
                    setActiveCommunity(null);
                    setHighlightedIds([]);
                    setSelectedNodeId(null);
                    setPathResult(null);
                  }}
                >
                  Clear focus
                </button>
              )}
              <button
                type="button"
                className={`research-action-pill${pathOpen ? ' active' : ''}`}
                onClick={() => setPathOpen(v => !v)}
              >
                <GitBranch size={13} />
                Trace path
              </button>
            </div>
          </div>

          {pathOpen && (
            <form className="research-path-bar" onSubmit={handleTracePath}>
              <input
                type="text"
                value={pathFrom}
                onChange={e => setPathFrom(e.target.value)}
                placeholder="From concept or paper..."
                aria-label="Source node for path"
              />
              <span>→</span>
              <input
                type="text"
                value={pathTo}
                onChange={e => setPathTo(e.target.value)}
                placeholder="To concept or paper..."
                aria-label="Target node for path"
              />
              <button type="submit" className="research-pill-secondary" disabled={pathBusy || !pathFrom.trim() || !pathTo.trim()}>
                {pathBusy ? 'Tracing...' : 'Trace'}
              </button>
              {pathResult && (
                <div className="research-path-result">
                  {pathResult.found ? (
                    <>
                      <strong>{pathResult.hops} hop{pathResult.hops === 1 ? '' : 's'}</strong>
                      {pathResult.weakestConfidence ? ` (${pathResult.weakestConfidence.toLowerCase()})` : ''}:{' '}
                      {pathResult.steps.map((s, idx) => (
                        <span key={idx}>
                          {idx === 0 ? s.fromLabel : ''} — <em>{s.relation.replace(/_/g, ' ')}</em> → {s.toLabel}
                          {idx < pathResult.steps.length - 1 ? ' ' : ''}
                        </span>
                      ))}
                    </>
                  ) : (
                    <span>{pathResult.message || 'No path found between these nodes.'}</span>
                  )}
                </div>
              )}
            </form>
          )}

          <ResearchCanvas
            nodes={graph.nodes}
            edges={graph.edges}
            communities={graph.communities}
            selectedNodeId={selectedNodeId}
            highlightedNodeIds={highlightedSet}
            activeCommunity={activeCommunity}
            nodeFilter={nodeFilter}
            edgeFilter={edgeFilter}
            onSelectNode={setSelectedNodeId}
          />

          {selectedNode && (
            <div className="research-inspector" aria-label="Selected node details">
              <div className="research-inspector-head">
                <div>
                  <strong>{selectedPaper ? selectedPaper.title : selectedNode.label}</strong>
                  <div className="research-inspector-meta">
                    {selectedNode.kind} · Theme: {communitiesById.get(selectedNode.community)?.label ?? `Theme ${selectedNode.community + 1}`} · {selectedNode.degree} connections
                    {selectedPaper && ` · ${selectedPaper.year ?? 'n.d.'} · ${compactNumber.format(selectedPaper.citations)} citations`}
                  </div>
                </div>
                <div style={{ display: 'inline-flex', gap: '8px', alignItems: 'center' }}>
                  {selectedPaper && (
                    <button
                      type="button"
                      className="research-inline-btn"
                      onClick={() => void openCodeAudit(selectedPaper.id)}
                    >
                      <Code2 size={11} />
                      Audit code
                    </button>
                  )}
                  {selectedPaper?.pdfUrl && (
                    <button
                      type="button"
                      className="research-inline-btn"
                      onClick={() => void openInPaper(selectedPaper.id, graph.meta.topic)}
                    >
                      <FileText size={11} />
                      Show in paper
                    </button>
                  )}
                  {selectedPaper && (
                    <Link to={`/graph/${encodeURIComponent(selectedPaper.id)}`} className="research-inline-btn">
                      Citation graph
                    </Link>
                  )}
                  <button type="button" aria-label="Close inspector" onClick={() => setSelectedNodeId(null)}>
                    <X size={15} />
                  </button>
                </div>
              </div>
              {selectedPaper?.abstract && (
                <p style={{ marginTop: '6px', color: '#3b5360', lineHeight: 1.5 }}>
                  {selectedPaper.abstract.slice(0, 260)}{selectedPaper.abstract.length > 260 ? '...' : ''}
                </p>
              )}
              {selectedNeighbors.length > 0 && (
                <div className="research-inspector-edges">
                  {selectedNeighbors.map((nb, idx) => (
                    <button
                      key={`${nb.id}-${idx}`}
                      type="button"
                      className="research-edge-chip"
                      onClick={() => setSelectedNodeId(nb.id)}
                    >
                      {nb.relation.replace(/_/g, ' ')}: {nb.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>

        {/* Right pane: Literature Q&A */}
        <aside className="research-qa" aria-label="Ask about this topic">
          <div className="research-qa-head">
            <h2>Ask about these papers</h2>
            {answers.length > 0 && (
              <button
                type="button"
                className="text-button"
                style={{ fontSize: '12px' }}
                onClick={() => { setAnswers([]); setQaError(''); }}
              >
                Clear
              </button>
            )}
          </div>

          <div className="research-qa-body" ref={qaScrollRef}>
            {answers.length === 0 && !asking && (
              <div>
                <div className="research-section-label">Suggested questions</div>
                <div className="research-suggested-list">
                  {graph.suggestedQuestions.map((item, idx) => (
                    <button
                      key={idx}
                      type="button"
                      className="research-suggested-btn"
                      onClick={() => void submitQuestion(item.question)}
                    >
                      {item.question}
                      <small>{item.why}</small>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {answers.map((entry, idx) => (
              <article key={idx} className="research-turn">
                <div className="research-user-bubble">{entry.question}</div>

                {entry.steps.length > 0 && <AgentToolTrace steps={entry.steps} />}

                {entry.warning && (
                  <div className="research-entry-warning">{entry.warning}</div>
                )}

                <AnswerProse
                  text={entry.answer}
                  papersById={papersById}
                  onCiteClick={(pid, surrounding, pg) => handleInlineCiteClick(pid, surrounding, pg, entry.question)}
                />

                {entry.citations.length > 0 && (
                  <div className="research-sources">
                    <div className="research-section-label" style={{ marginBottom: '2px' }}>Sources ({entry.citations.length})</div>
                    {entry.citations.map(cite => (
                      <div key={cite.paperId} className="research-source-row">
                        <button type="button" onClick={() => focusPaper(cite.paperId)}>
                          {cite.authors[0]?.split(/\s+/).at(-1) || 'Paper'} ({cite.year ?? 'n.d.'}) — {cite.title}
                          {cite.pages?.length ? ` [p. ${cite.pages.join(', ')}]` : ''}
                        </button>
                        <div className="research-source-actions">
                          {cite.pdfUrl && (
                            <button
                              type="button"
                              className="research-inline-btn"
                              onClick={() =>
                                void openInPaper(
                                  cite.paperId,
                                  extractClaimForPaper(entry.answer, cite.paperId, entry.question),
                                  cite.pages ?? [],
                                )
                              }
                            >
                              <FileText size={11} />
                              Show in paper
                            </button>
                          )}
                          {safeHref(cite.url) && (
                            <a href={safeHref(cite.url)} target="_blank" rel="noreferrer" aria-label={`Open ${cite.title}`}>
                              <ExternalLink size={12} />
                            </a>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </article>
            ))}

            {asking && (
              <article className="research-turn">
                {pendingQuestion && (
                  <div className="research-user-bubble">{pendingQuestion}</div>
                )}
                <AgentToolTrace
                  steps={liveSteps}
                  running
                  defaultTitle="Reviewing connected papers and themes…"
                />
              </article>
            )}

            {qaError && <div className="research-error-bar">{qaError}</div>}
          </div>

          <ResearchComposer
            value={questionInput}
            onChange={setQuestionInput}
            onSubmit={attached => void submitQuestion(questionInput, attached)}
            onStop={stopQuestion}
            busy={asking}
            papers={graph.papers}
            communities={graph.communities}
            selectedPaper={selectedPaper}
            reasoning={reasoning}
            onChangeReasoning={setReasoning}
            modelLabel={badge.label}
            modelConnected={badge.connected}
            onOpenModels={() => setModelModalOpen(true)}
          />
        </aside>
      </div>

      {auditModal.open && (
        <PaperAuditModal
          loading={auditModal.loading}
          error={auditModal.error}
          paperTitle={auditModal.title}
          data={auditModal.data}
          hasPdf={auditModal.hasPdf}
          onRunAudit={opts => void openCodeAudit(auditModal.paperId, opts)}
          onUploadZip={file => void uploadAuditZip(auditModal.paperId, file)}
          onOpenPaperPage={(query, pg) => {
            void openInPaper(auditModal.paperId, query, pg ? [pg] : []);
          }}
          onClose={() => setAuditModal(prev => ({ ...prev, open: false }))}
        />
      )}
      {pdfModal.open && (
        <PaperPdfViewer
          loading={pdfModal.loading}
          error={pdfModal.error}
          title={pdfModal.title}
          externalUrl={pdfModal.externalUrl}
          data={pdfModal.data}
          onClose={() => setPdfModal(prev => ({ ...prev, open: false }))}
        />
      )}
      {signInModalNode}
      {modelModalNode}
    </main>
  );
}
