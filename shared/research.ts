import { z } from 'zod';
import { PaperSchema } from './schemas.ts';

export const ResearchConfidenceSchema = z.enum(['EXTRACTED', 'INFERRED', 'AMBIGUOUS']);
export type ResearchConfidence = z.infer<typeof ResearchConfidenceSchema>;

export const ResearchNodeKindSchema = z.enum([
  'paper',
  'concept',
  'method',
  'benchmark',
  'finding',
  'topic',
  'author',
  'document',
]);
export type ResearchNodeKind = z.infer<typeof ResearchNodeKindSchema>;

export const ResearchPaperSchema = PaperSchema.extend({
  role: z.enum(['anchor', 'relevant', 'recent', 'citation']),
  pdfIndexed: z.boolean().default(false),
  pdfPages: z.number().int().min(0).default(0),
  benchmarks: z.array(z.string().max(160)).max(20).default([]),
});
export type ResearchPaper = z.infer<typeof ResearchPaperSchema>;

export const ResearchNodeSchema = z.object({
  id: z.string().min(1).max(300),
  label: z.string().min(1).max(300),
  kind: ResearchNodeKindSchema,
  community: z.number().int().min(0),
  degree: z.number().int().min(0),
  sourceFile: z.string().max(400).optional(),
  paperId: z.string().max(80).optional(),
  paperIds: z.array(z.string().max(80)).max(50).default([]),
  citations: z.number().int().min(0).optional(),
  year: z.number().int().min(1800).max(2100).nullable().optional(),
  summary: z.string().max(1000).optional(),
});
export type ResearchNode = z.infer<typeof ResearchNodeSchema>;

export const ResearchEdgeSchema = z.object({
  source: z.string().min(1).max(300),
  target: z.string().min(1).max(300),
  relation: z.string().min(1).max(160),
  confidence: ResearchConfidenceSchema,
  confidenceScore: z.number().min(0).max(1),
  layer: z.enum(['citation', 'semantic']),
  sourceFile: z.string().max(400).optional(),
  paperId: z.string().max(80).optional(),
});
export type ResearchEdge = z.infer<typeof ResearchEdgeSchema>;

export const ResearchCommunitySchema = z.object({
  id: z.number().int().min(0),
  label: z.string().min(1).max(200),
  summary: z.string().max(1200).default(''),
  cohesion: z.number().min(0).max(1),
  size: z.number().int().min(0),
  nodeIds: z.array(z.string()).max(400),
  paperIds: z.array(z.string()).max(100),
  topLabels: z.array(z.string()).max(8),
});
export type ResearchCommunity = z.infer<typeof ResearchCommunitySchema>;

export const ResearchBridgeSchema = z.object({
  sourceId: z.string(),
  sourceLabel: z.string(),
  targetId: z.string(),
  targetLabel: z.string(),
  relation: z.string(),
  confidence: ResearchConfidenceSchema,
  score: z.number(),
  why: z.string().max(400),
});
export type ResearchBridge = z.infer<typeof ResearchBridgeSchema>;

export const ResearchSuggestedQuestionSchema = z.object({
  question: z.string().min(1).max(400),
  why: z.string().max(400),
  type: z.string().max(80),
});
export type ResearchSuggestedQuestion = z.infer<typeof ResearchSuggestedQuestionSchema>;

export const ResearchTopicMetaSchema = z.object({
  topicId: z.string().regex(/^[a-z0-9-]{4,80}$/),
  topic: z.string().min(2).max(200),
  provider: z.enum(['openalex', 'semantic-scholar']),
  llmBackend: z.string().max(60),
  extractionMode: z.enum(['graphify-llm', 'graphify-structural']),
  builtAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true }),
  paperCount: z.number().int().min(0),
  pdfIndexedCount: z.number().int().min(0),
  nodeCount: z.number().int().min(0),
  edgeCount: z.number().int().min(0),
  communityCount: z.number().int().min(0),
  graphifyVersion: z.string().max(40).optional(),
  warning: z.string().max(600).optional(),
});
export type ResearchTopicMeta = z.infer<typeof ResearchTopicMetaSchema>;

export const ResearchTopicGraphSchema = z.object({
  meta: ResearchTopicMetaSchema,
  papers: z.array(ResearchPaperSchema),
  nodes: z.array(ResearchNodeSchema),
  edges: z.array(ResearchEdgeSchema),
  communities: z.array(ResearchCommunitySchema),
  godNodes: z.array(z.object({
    id: z.string(),
    label: z.string(),
    kind: ResearchNodeKindSchema,
    edges: z.number().int().min(0),
    community: z.number().int().min(0),
    paperId: z.string().optional(),
  })),
  bridges: z.array(ResearchBridgeSchema),
  suggestedQuestions: z.array(ResearchSuggestedQuestionSchema),
  reportMarkdown: z.string().max(200_000).optional(),
});
export type ResearchTopicGraph = z.infer<typeof ResearchTopicGraphSchema>;

export const ResearchPathResultSchema = z.object({
  found: z.boolean(),
  fromLabel: z.string(),
  toLabel: z.string(),
  hops: z.number().int().min(0),
  weakestConfidence: ResearchConfidenceSchema.optional(),
  nodeIds: z.array(z.string()),
  steps: z.array(z.object({
    fromId: z.string(),
    fromLabel: z.string(),
    toId: z.string(),
    toLabel: z.string(),
    relation: z.string(),
    confidence: ResearchConfidenceSchema,
    confidenceScore: z.number(),
    paperId: z.string().optional(),
  })),
  message: z.string().optional(),
});
export type ResearchPathResult = z.infer<typeof ResearchPathResultSchema>;

export const ResearchAgentStepSchema = z.object({
  step: z.number().int().min(1),
  tool: z.string().max(80),
  summary: z.string().max(400),
  detail: z.string().max(1200).optional(),
  nodeIds: z.array(z.string()).max(60).optional(),
  paperIds: z.array(z.string()).max(30).optional(),
});
export type ResearchAgentStep = z.infer<typeof ResearchAgentStepSchema>;

export const ResearchCitationSchema = z.object({
  paperId: z.string(),
  title: z.string(),
  authors: z.array(z.string()),
  year: z.number().int().nullable(),
  url: z.string(),
  pdfUrl: z.string().nullable(),
  pages: z.array(z.number().int().min(1)).max(20).optional(),
  excerpt: z.string().max(600).optional(),
});
export type ResearchCitation = z.infer<typeof ResearchCitationSchema>;

export const ResearchAnswerSchema = z.object({
  question: z.string(),
  answer: z.string(),
  mode: z.enum(['agentic-llm', 'graph-evidence']),
  model: z.string().max(80).optional(),
  warning: z.string().max(600).optional(),
  steps: z.array(ResearchAgentStepSchema),
  citations: z.array(ResearchCitationSchema),
  highlightedNodeIds: z.array(z.string()).max(120),
  graphUpdated: z.boolean().default(false),
  createdAt: z.string().datetime(),
});
export type ResearchAnswer = z.infer<typeof ResearchAnswerSchema>;

export const ResearchTopicSummarySchema = z.object({
  topicId: z.string(),
  topic: z.string(),
  paperCount: z.number().int().min(0),
  nodeCount: z.number().int().min(0),
  edgeCount: z.number().int().min(0),
  communityCount: z.number().int().min(0),
  extractionMode: z.enum(['graphify-llm', 'graphify-structural']),
  updatedAt: z.string().datetime({ offset: true }),
});
export type ResearchTopicSummary = z.infer<typeof ResearchTopicSummarySchema>;

export const ResearchConfigSchema = z.object({
  available: z.boolean(),
  graphifyVersion: z.string().nullable(),
  llmConfigured: z.boolean(),
  llmBackend: z.string().nullable(),
  llmModel: z.string().nullable(),
  defaultPaperLimit: z.number().int().min(4).max(30),
});
export type ResearchConfig = z.infer<typeof ResearchConfigSchema>;

export const BuildTopicRequestSchema = z.object({
  topic: z.string().trim().min(2).max(200),
  paperLimit: z.number().int().min(4).max(24).optional(),
  provider: z.enum(['openalex', 'semantic-scholar']).optional(),
  mode: z.enum(['auto', 'llm', 'structural']).optional(),
  refresh: z.boolean().optional(),
  seedPaperIds: z.array(z.string().max(60)).max(5).optional(),
}).strict();
export type BuildTopicRequest = z.infer<typeof BuildTopicRequestSchema>;

export const ReasoningLevelSchema = z.enum(['quick', 'balanced', 'deep']);
export type ReasoningLevel = z.infer<typeof ReasoningLevelSchema>;

export const AskTopicRequestSchema = z.object({
  question: z.string().trim().min(2).max(800),
  history: z.array(z.object({
    role: z.enum(['user', 'assistant']),
    content: z.string().max(4000),
  })).max(8).optional(),
  allowPdfDeepening: z.boolean().optional(),
  reasoning: ReasoningLevelSchema.optional(),
}).strict();
export type AskTopicRequest = z.infer<typeof AskTopicRequestSchema>;

export const DeepenPaperRequestSchema = z.object({
  paperIds: z.array(z.string().min(1).max(60)).min(1).max(5),
}).strict();
export type DeepenPaperRequest = z.infer<typeof DeepenPaperRequestSchema>;

export const LocatePassageRequestSchema = z.object({
  query: z.string().trim().min(1).max(2000),
  preferredPages: z.array(z.number().int().min(1).max(2000)).max(10).optional(),
}).strict();
export type LocatePassageRequest = z.infer<typeof LocatePassageRequestSchema>;

export const LocatePassageSpanRoleSchema = z.enum(['primary', 'footnote', 'caveat', 'secondary']);
export type LocatePassageSpanRole = z.infer<typeof LocatePassageSpanRoleSchema>;

export const LocatePassageSpanSchema = z.object({
  role: LocatePassageSpanRoleSchema,
  label: z.string().max(60).optional(),
  quote: z.string().max(1200),
  terms: z.array(z.string().max(80)).max(24),
});
export type LocatePassageSpan = z.infer<typeof LocatePassageSpanSchema>;

export const LocatePassageMatchSchema = z.object({
  page: z.number().int().min(1),
  quote: z.string().max(1200),
  terms: z.array(z.string().max(80)).max(24),
  score: z.number(),
  spans: z.array(LocatePassageSpanSchema).max(4).optional(),
});
export type LocatePassageMatch = z.infer<typeof LocatePassageMatchSchema>;

export const LocatePassageResponseSchema = z.object({
  ok: z.boolean(),
  paperId: z.string(),
  title: z.string(),
  totalPages: z.number().int().min(0),
  page: z.number().int().min(1),
  quote: z.string().max(1200),
  terms: z.array(z.string().max(80)).max(24),
  matches: z.array(LocatePassageMatchSchema).max(6),
  pdfApiUrl: z.string(),
  externalPdfUrl: z.string().nullable(),
  reason: z.string().max(400).optional(),
});
export type LocatePassageResponse = z.infer<typeof LocatePassageResponseSchema>;

export const AuditVerdictSchema = z.enum([
  'matched',
  'differs',
  'unwired',
  'not_found',
  'unverifiable',
]);
export type AuditVerdict = z.infer<typeof AuditVerdictSchema>;

export const AuditCategorySchema = z.enum([
  'architecture',
  'algorithm',
  'hyperparameters',
  'benchmarks',
  'data_weights',
]);
export type AuditCategory = z.infer<typeof AuditCategorySchema>;

export const AuditCodeEvidenceSchema = z.object({
  file: z.string().max(300),
  line: z.number().int().min(1).optional(),
  symbol: z.string().max(200).optional(),
  snippet: z.string().max(1200).optional(),
  githubUrl: z.string().max(600).optional(),
  calledInPipeline: z.boolean().optional(),
});
export type AuditCodeEvidence = z.infer<typeof AuditCodeEvidenceSchema>;

export const PaperAuditClaimSchema = z.object({
  id: z.string().max(40),
  category: AuditCategorySchema,
  claim: z.string().max(600),
  paperPage: z.number().int().min(1).nullable().optional(),
  paperQuote: z.string().max(600).optional(),
  verdict: AuditVerdictSchema,
  explanation: z.string().max(1200),
  evidence: z.array(AuditCodeEvidenceSchema).max(5).default([]),
});
export type PaperAuditClaim = z.infer<typeof PaperAuditClaimSchema>;

export const PaperAuditRequestSchema = z.object({
  repoUrl: z.string().trim().max(300).optional(),
  refresh: z.boolean().optional(),
}).strict();
export type PaperAuditRequest = z.infer<typeof PaperAuditRequestSchema>;

export const PaperAuditResponseSchema = z.object({
  ok: z.boolean(),
  paperId: z.string(),
  paperTitle: z.string(),
  repo: z.object({
    owner: z.string(),
    name: z.string(),
    fullName: z.string(),
    url: z.string(),
    defaultBranch: z.string(),
    verifiedBy: z.enum(['paper-pdf', 'paper-metadata', 'datacite-artifact', 'user-provided']),
    filesInspected: z.number().int().min(0),
    totalRepoFiles: z.number().int().min(0),
    symbolsMapped: z.number().int().min(0),
    codeEdges: z.number().int().min(0),
    languages: z.array(z.string()).max(15),
  }).nullable(),
  mode: z.enum(['llm-verified', 'static-only']),
  model: z.string().max(80).optional(),
  paperSource: z.enum(['pdf', 'abstract']),
  pdfPages: z.number().int().min(0),
  summary: z.object({
    matched: z.number().int().min(0),
    differs: z.number().int().min(0),
    unwired: z.number().int().min(0),
    notFound: z.number().int().min(0),
    unverifiable: z.number().int().min(0),
  }),
  overview: z.string().max(1600),
  claims: z.array(PaperAuditClaimSchema).max(20),
  stubs: z.array(z.object({
    file: z.string(),
    line: z.number().int().min(1),
    text: z.string().max(240),
  })).max(20).default([]),
  configFiles: z.array(z.string()).max(20).default([]),
  entryPoints: z.array(z.string()).max(20).default([]),
  discoveredRepos: z.array(z.string()).max(10).default([]),
  warning: z.string().max(600).optional(),
  limitations: z.string().max(600),
  auditedAt: z.string().datetime({ offset: true }),
});
export type PaperAuditResponse = z.infer<typeof PaperAuditResponseSchema>;
