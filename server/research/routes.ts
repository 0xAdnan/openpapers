import express, { type Request, type Response } from 'express';
import {
  AskTopicRequestSchema,
  BuildTopicRequestSchema,
  DeepenPaperRequestSchema,
  LocatePassageRequestSchema,
  PaperAuditRequestSchema,
  type ResearchPaper,
} from '../../shared/research.ts';
import { z } from 'zod';
import { ApiError } from '../service.ts';
import type { PaperService } from '../service.ts';
import type { DailyQuotaStore, GoTrueVerifier, ResearchSessionStore } from '../auth-sessions.ts';
import { randomBytes } from 'node:crypto';
import { createLlmClient, LlmError, resolveAccountLlmConfig, resolveByokConfig, resolveLlmConfig, type LlmClient } from './llm.ts';
import { CHATGPT_WEB_MODELS, ChatGPTWebAuth, RETIRED_CODEX_MODELS } from './chatgpt-web-auth.ts';
import { ResearchChatRequestSchema, runResearchChat } from './chat.ts';
import type { ResearchService } from './service.ts';

function isLoopbackRequest(req: Request): boolean {
  if (req.get('x-forwarded-for') || req.get('forwarded')) return false;
  const ip = req.ip ?? req.socket?.remoteAddress ?? '';
  const host = (req.hostname ?? '').toLowerCase();
  const isLocalIp = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  const isLocalHost = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  return isLocalIp && isLocalHost;
}

function requestLlmOverride(
  req: Request,
  research: ResearchService,
  chatgptWeb?: ChatGPTWebAuth,
  res?: Response,
): LlmClient | undefined {
  const provider = req.get('x-llm-provider') ?? undefined;
  const apiKey = req.get('x-llm-api-key') ?? undefined;
  const model = req.get('x-llm-model') ?? undefined;

  const byok = resolveByokConfig({ provider, apiKey, model });
  if (byok) return createLlmClient(byok);

  const isLocal = isLoopbackRequest(req);
  const account = resolveAccountLlmConfig(provider, model, research.auth, isLocal);
  if (account) return createLlmClient(account);

  const cleanProvider = provider?.trim().toLowerCase();
  const cleanModel = model?.trim();
  const validModel = !cleanModel || (cleanModel.length <= 120 && /^[A-Za-z0-9._:/-]+$/.test(cleanModel));

  if (cleanProvider === 'chatgpt' && chatgptWeb && res && validModel) {
    const webSession = chatgptWeb.readSession(req);
    if (webSession) {
      const resolvedModel =
        cleanModel && (webSession.apiMode === 'direct' || !RETIRED_CODEX_MODELS.has(cleanModel))
          ? cleanModel
          : 'gpt-6-luna';
      return createLlmClient({
        backend: 'chatgpt',
        source: 'account',
        model: resolvedModel,
        chatgptWeb: {
          accessToken: async () => {
            const fresh = await chatgptWeb.ensureFreshSession(webSession, req, res);
            return { access: fresh.access, accountId: fresh.accountId, apiMode: fresh.apiMode ?? 'codex' };
          },
        },
      });
    }
  }

  return undefined;
}

function wantsSse(req: Request): boolean {
  return req.query.stream === '1' || (req.get('accept') ?? '').includes('text/event-stream');
}

function sendSse(res: Response, event: string, data: unknown) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function startSse(res: Response) {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
}

export function createResearchRouter(
  research: ResearchService,
  deps?: {
    paperService?: PaperService;
    verifier?: GoTrueVerifier;
    quota?: DailyQuotaStore;
    sessionStore?: ResearchSessionStore;
    chatgptWeb?: ChatGPTWebAuth;
  },
) {
  const router = express.Router();
  const fallbackSecret = randomBytes(32).toString('hex');
  const getSecret = () => deps?.verifier?.getJwtSecret() || process.env.AUTH_JWT_SECRET || fallbackSecret;
  const chatgptWeb = deps?.chatgptWeb ?? new ChatGPTWebAuth(getSecret);
  const getLlm = (req: Request, res: Response) => requestLlmOverride(req, research, chatgptWeb, res);

  const wrap = (handler: (req: Request, res: Response, signal: AbortSignal) => Promise<void>) =>
    async (req: Request, res: Response, next: express.NextFunction) => {
      try {
        await handler(req, res, res.locals.signal as AbortSignal);
      } catch (err) {
        next(err);
      } finally {
        res.locals.release?.();
      }
    };

  router.get('/config', wrap(async (_req, res) => {
    const config = await research.config();
    if (!res.writableEnded) res.json(config);
  }));

  /** Live provider model listing for a user's BYOK key (strictly per-request in memory, never logged or stored). */
  router.post('/models', wrap(async (req, res, signal) => {
    const byok = resolveByokConfig({
      provider: req.get('x-llm-provider') ?? undefined,
      apiKey: req.get('x-llm-api-key') ?? undefined,
    });
    if (!byok || !byok.apiKey) {
      throw new ApiError(400, 'Provide a valid provider and API key.');
    }
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
    let models: Array<{ id: string; label: string }> = [];

    if (byok.backend === 'gemini') {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=100`, {
        headers: { 'x-goog-api-key': byok.apiKey },
        signal: deadline,
      });
      if (!r.ok) throw new ApiError(r.status === 400 || r.status === 401 || r.status === 403 ? 401 : 502, 'Could not verify Gemini API key.');
      const data = (await r.json()) as {
        models?: Array<{ name?: string; displayName?: string; supportedGenerationMethods?: string[] }>;
      };
      models = (data.models ?? [])
        .filter(m =>
          typeof m.name === 'string' &&
          m.supportedGenerationMethods?.includes('generateContent') &&
          /^models\/gemini-/i.test(m.name) &&
          !/(embedding|imagen|veo|tts|audio|live|aqa|bisoci|robotics|computer-use)/i.test(m.name),
        )
        .map(m => {
          const id = m.name!.replace(/^models\//, '');
          return { id, label: m.displayName || id };
        })
        .sort((a, b) => b.id.localeCompare(a.id));
    } else if (byok.backend === 'openai') {
      const r = await fetch('https://api.openai.com/v1/models', {
        headers: { Authorization: `Bearer ${byok.apiKey}` },
        signal: deadline,
      });
      if (!r.ok) throw new ApiError(r.status === 401 || r.status === 403 ? 401 : 502, 'Could not verify OpenAI API key.');
      const data = (await r.json()) as { data?: Array<{ id?: string; created?: number }> };
      models = (data.data ?? [])
        .filter(m =>
          typeof m.id === 'string' &&
          /^(?:gpt-|o[134](?:-|$)|chatgpt-)/i.test(m.id) &&
          !/(audio|realtime|tts|transcribe|search|instruct|image|dall|whisper|embed|moderation|codex)/i.test(m.id),
        )
        .sort((a, b) => (b.created ?? 0) - (a.created ?? 0))
        .slice(0, 30)
        .map(m => ({ id: m.id!, label: m.id! }));
    } else if (byok.backend === 'claude') {
      const r = await fetch('https://api.anthropic.com/v1/models?limit=50', {
        headers: { 'x-api-key': byok.apiKey, 'anthropic-version': '2023-06-01' },
        signal: deadline,
      });
      if (!r.ok) throw new ApiError(r.status === 401 || r.status === 403 ? 401 : 502, 'Could not verify Anthropic API key.');
      const data = (await r.json()) as { data?: Array<{ id?: string; display_name?: string }> };
      models = (data.data ?? [])
        .filter(m => typeof m.id === 'string')
        .map(m => ({ id: m.id!, label: m.display_name || m.id! }));
    } else if (byok.backend === 'deepseek') {
      const r = await fetch('https://api.deepseek.com/v1/models', {
        headers: { Authorization: `Bearer ${byok.apiKey}` },
        signal: deadline,
      });
      if (!r.ok) throw new ApiError(r.status === 401 || r.status === 403 ? 401 : 502, 'Could not verify DeepSeek API key.');
      const data = (await r.json()) as { data?: Array<{ id?: string; name?: string }> };
      models = (data.data ?? [])
        .filter(m => typeof m.id === 'string')
        .map(m => ({ id: m.id!, label: m.name || m.id! }));
    }

    if (!res.writableEnded) res.json({ provider: byok.backend, models });
  }));

  router.post('/chat', express.json({ limit: '48kb' }), wrap(async (req, res, signal) => {
    const parsed = ResearchChatRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) throw new ApiError(400, 'Enter a message (1–1600 characters).');

    const byokOrAccount = getLlm(req, res);
    let activeLlm: LlmClient | undefined = byokOrAccount;
    let quotaInfo: { used: number; limit: number; remaining: number } | undefined;

    if (!activeLlm) {
      const user = deps?.verifier ? await deps.verifier.verifyBearer(req.get('authorization')) : null;
      if (!user) {
        if (!res.writableEnded) {
          res.status(401).json({
            code: 'auth_or_key_required',
            error: 'Sign in with Google or add an API key to chat.',
          });
        }
        return;
      }

      const serverCfg = resolveLlmConfig();
      if (serverCfg.backend === 'none') {
        if (!res.writableEnded) {
          res.status(503).json({
            code: 'server_llm_unconfigured',
            error: 'Add an API key in Models to chat.',
          });
        }
        return;
      }

      if (deps?.quota) {
        const check = await deps.quota.consume(user.id);
        if (!check.allowed) {
          if (!res.writableEnded) {
            res.status(429).json({
              code: 'quota_exceeded',
              error: check.reason === 'global_limit'
                ? 'Free hosted capacity is full for today. Add your own API key to continue.'
                : `Daily free limit reached (${check.status.used}/${check.status.limit}). Add your own API key for unlimited use.`,
              quota: check.status,
            });
          }
          return;
        }
        quotaInfo = { used: check.status.used, limit: check.status.limit, remaining: check.status.remaining };
      }
      activeLlm = createLlmClient(serverCfg);
    }

    if (!deps?.paperService) throw new ApiError(503, 'Paper search service unavailable.');

    const run = async (emit?: (event: string, data: unknown) => void) => {
      const response = await runResearchChat({
        request: parsed.data,
        llm: activeLlm!,
        paperService: deps.paperService!,
        researchService: research,
        signal,
        onStep: step => emit?.('step', step),
        onPapers: papers => emit?.('papers', { papers }),
        onTopicGraph: graph => emit?.('map', graph),
        onAudit: audit => emit?.('audit', audit),
      });
      return quotaInfo ? { ...response, quota: quotaInfo } : response;
    };

    if (wantsSse(req)) {
      startSse(res);
      try {
        const result = await run((ev, data) => sendSse(res, ev, data));
        sendSse(res, 'result', result);
      } catch (err) {
        const message = err instanceof LlmError
          ? err.message
          : err instanceof ApiError
            ? err.message
            : err instanceof Error ? err.message : 'Chat request failed.';
        sendSse(res, 'error', { error: message });
      } finally {
        if (!res.writableEnded) res.end();
      }
      return;
    }

    try {
      const result = await run();
      if (!res.writableEnded) res.json(result);
    } catch (err) {
      if (err instanceof LlmError) {
        if (!res.writableEnded) res.status(err.status ?? 502).json({ error: err.message });
        return;
      }
      throw err;
    }
  }));

  router.get('/auth/status', wrap(async (req, res) => {
    const isLocal = isLoopbackRequest(req);
    if (isLocal) {
      const status = await research.auth.status(true);
      if (!res.writableEnded) {
        res.json({
          ...status,
          chatgpt: { ...status.chatgpt, supported: true, mode: 'loopback' },
        });
      }
      return;
    }
    const webSession = chatgptWeb.readSession(req);
    const chatgptModels = webSession
      ? await chatgptWeb.loadModelsForSession(webSession)
      : CHATGPT_WEB_MODELS;
    if (!res.writableEnded) {
      res.json({
        localAuthSupported: false,
        chatgpt: {
          supported: true,
          mode: webSession?.apiMode === 'direct' ? 'pkce' : 'device',
          methods: ['device', 'pkce'],
          connected: Boolean(webSession),
          signingIn: false,
          email: webSession?.email,
          models: chatgptModels,
        },
        claude: {
          available: false,
          connected: false,
          enabled: false,
          signingIn: false,
        },
      });
    }
  }));

  router.post('/auth/chatgpt/start', express.json({ limit: '4kb' }), wrap(async (req, res) => {
    if (isLoopbackRequest(req)) {
      const result = await research.auth.chatgpt.startSignIn();
      if (!res.writableEnded) res.json({ mode: 'loopback', ...result });
      return;
    }
    const method = typeof req.body?.method === 'string' ? req.body.method.trim().toLowerCase() : 'device';
    if (method === 'pkce') {
      const pkce = chatgptWeb.startPkceSignIn();
      if (!res.writableEnded) res.json(pkce);
      return;
    }
    const device = await chatgptWeb.startDeviceSignIn();
    if (!res.writableEnded) res.json(device);
  }));

  router.post('/auth/chatgpt/complete-pkce', express.json({ limit: '8kb' }), wrap(async (req, res) => {
    const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId.trim() : '';
    const callbackUrl = typeof req.body?.callbackUrl === 'string' ? req.body.callbackUrl.trim() : '';
    if (!sessionId || !callbackUrl) {
      throw new ApiError(400, 'Paste the full callback URL from your browser address bar.');
    }
    try {
      const session = await chatgptWeb.completePkceSignIn(sessionId, callbackUrl);
      chatgptWeb.writeSessionCookie(req, res, session);
      if (!res.writableEnded) {
        res.json({ status: 'connected', email: session.email, mode: 'pkce' });
      }
    } catch (err) {
      throw new ApiError(400, err instanceof Error ? err.message : 'Could not complete ChatGPT sign-in.');
    }
  }));

  router.post('/auth/chatgpt/poll', express.json({ limit: '4kb' }), wrap(async (req, res) => {
    const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId.trim() : '';
    if (!sessionId) throw new ApiError(400, 'Missing sign-in session ID.');
    const outcome = await chatgptWeb.pollDeviceSignIn(sessionId);
    if (outcome.status === 'connected') {
      chatgptWeb.writeSessionCookie(req, res, outcome.session);
      if (!res.writableEnded) {
        res.json({ status: 'connected', email: outcome.session.email });
      }
      return;
    }
    if (!res.writableEnded) res.json(outcome);
  }));

  router.post('/auth/chatgpt/cancel', express.json({ limit: '4kb' }), wrap(async (req, res) => {
    if (isLoopbackRequest(req)) {
      research.auth.chatgpt.cancel();
      const status = await research.auth.status(true);
      if (!res.writableEnded) res.json({ ...status, chatgpt: { ...status.chatgpt, supported: true, mode: 'loopback' } });
      return;
    }
    const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId.trim() : undefined;
    chatgptWeb.cancelDeviceSignIn(sessionId);
    if (!res.writableEnded) res.json({ cancelled: true });
  }));

  router.post('/auth/chatgpt/signout', wrap(async (req, res) => {
    if (isLoopbackRequest(req)) {
      await research.auth.chatgpt.signOut();
      const status = await research.auth.status(true);
      if (!res.writableEnded) res.json({ ...status, chatgpt: { ...status.chatgpt, supported: true, mode: 'loopback' } });
      return;
    }
    chatgptWeb.clearSessionCookie(req, res);
    if (!res.writableEnded) {
      res.json({
        localAuthSupported: false,
        chatgpt: { supported: true, mode: 'device', methods: ['device', 'pkce'], connected: false, signingIn: false, models: CHATGPT_WEB_MODELS },
        claude: { available: false, connected: false, enabled: false, signingIn: false },
      });
    }
  }));

  router.post('/auth/claude/signin', wrap(async (req, res) => {
    if (!isLoopbackRequest(req)) throw new ApiError(403, 'Account sign-in is only available when running locally.');
    await research.auth.claude.startSignIn();
    const status = await research.auth.status(true);
    if (!res.writableEnded) res.json(status);
  }));

  router.post('/auth/claude/connect', wrap(async (req, res) => {
    if (!isLoopbackRequest(req)) throw new ApiError(403, 'Account sign-in is only available when running locally.');
    await research.auth.claude.connect();
    const status = await research.auth.status(true);
    if (!res.writableEnded) res.json(status);
  }));

  router.post('/auth/claude/disconnect', wrap(async (req, res) => {
    if (!isLoopbackRequest(req)) throw new ApiError(403, 'Account sign-in is only available when running locally.');
    await research.auth.claude.disconnect();
    const status = await research.auth.status(true);
    if (!res.writableEnded) res.json(status);
  }));

  router.get('/topics', wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store, private');
    res.set('Vary', 'Authorization');
    const user = deps?.verifier ? await deps.verifier.verifyBearer(req.get('authorization')) : null;
    if (!user || !deps?.sessionStore) {
      if (!res.writableEnded) res.json({ topics: [] });
      return;
    }
    const sessions = await deps.sessionStore.list(user.id);
    const seen = new Set<string>();
    const topics = [];
    for (const session of sessions) {
      const tid = session.topicId;
      if (!tid || tid === 'chat-general' || seen.has(tid)) continue;
      seen.add(tid);
      const graph = await research.getTopic(tid).catch(() => null);
      if (!graph) continue;
      topics.push({
        topicId: graph.meta.topicId,
        topic: graph.meta.topic,
        paperCount: graph.meta.paperCount,
        nodeCount: graph.meta.nodeCount,
        edgeCount: graph.meta.edgeCount,
        communityCount: graph.meta.communityCount,
        extractionMode: graph.meta.extractionMode,
        updatedAt: graph.meta.updatedAt,
      });
      if (topics.length >= 24) break;
    }
    if (!res.writableEnded) res.json({ topics });
  }));

  router.post('/topics', express.json({ limit: '8kb' }), wrap(async (req, res, signal) => {
    const parsed = BuildTopicRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ApiError(400, 'Provide a research topic (2–200 characters) and valid options.');
    }

    const llmOverride = getLlm(req, res);
    if (wantsSse(req)) {
      startSse(res);
      try {
        const graph = await research.buildTopic(parsed.data, signal, (stage, detail) => {
          sendSse(res, 'progress', { stage, detail });
        }, llmOverride);
        sendSse(res, 'result', graph);
      } catch (err) {
        const message = err instanceof ApiError ? err.message : (err instanceof Error ? err.message : 'Failed to build topic graph.');
        sendSse(res, 'error', { error: message });
      } finally {
        if (!res.writableEnded) res.end();
      }
      return;
    }

    const graph = await research.buildTopic(parsed.data, signal, undefined, llmOverride);
    if (!res.writableEnded) res.json(graph);
  }));

  router.get('/topics/:topicId', wrap(async (req, res) => {
    const graph = await research.getTopic(String(req.params.topicId ?? ''));
    if (!graph) throw new ApiError(404, 'Topic graph not found.');
    if (!res.writableEnded) res.json(graph);
  }));

  router.get('/topics/:topicId/path', wrap(async (req, res, signal) => {
    const from = typeof req.query.from === 'string' ? req.query.from.trim() : '';
    const to = typeof req.query.to === 'string' ? req.query.to.trim() : '';
    if (!from || !to || from.length > 200 || to.length > 200) {
      throw new ApiError(400, 'Provide both `from` and `to` node queries.');
    }
    const result = await research.tracePath(String(req.params.topicId ?? ''), from, to, signal);
    if (!res.writableEnded) res.json(result);
  }));

  router.get('/topics/:topicId/explain', wrap(async (req, res, signal) => {
    const node = typeof req.query.node === 'string' ? req.query.node.trim() : '';
    if (!node || node.length > 200) {
      throw new ApiError(400, 'Provide a node label or ID to explain.');
    }
    const result = await research.explainNode(String(req.params.topicId ?? ''), node, signal);
    if (!res.writableEnded) res.json(result);
  }));

  router.post('/topics/:topicId/deepen', express.json({ limit: '4kb' }), wrap(async (req, res, signal) => {
    const parsed = DeepenPaperRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ApiError(400, 'Provide 1 to 5 valid paper IDs to deepen.');
    }
    const result = await research.deepenPapers(String(req.params.topicId ?? ''), parsed.data.paperIds, signal, getLlm(req, res));
    if (!res.writableEnded) res.json(result);
  }));

  router.get('/topics/:topicId/papers/:paperId/pdf', wrap(async (req, res, signal) => {
    const topicId = String(req.params.topicId ?? '');
    const paperId = String(req.params.paperId ?? '');
    if (!paperId || paperId.length > 60) throw new ApiError(400, 'Invalid paper ID.');
    const { bytes, filename } = await research.getPaperPdf(topicId, paperId, signal);
    if (res.writableEnded || res.destroyed) return;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(Buffer.from(bytes));
  }));

  router.post('/topics/:topicId/papers/:paperId/locate', express.json({ limit: '8kb' }), wrap(async (req, res, signal) => {
    const topicId = String(req.params.topicId ?? '');
    const paperId = String(req.params.paperId ?? '');
    if (!paperId || paperId.length > 60) throw new ApiError(400, 'Invalid paper ID.');
    const parsed = LocatePassageRequestSchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(400, 'Provide a query or passage to locate.');
    const result = await research.locatePaperPassage(
      topicId,
      paperId,
      parsed.data.query,
      parsed.data.preferredPages ?? [],
      signal,
    );
    if (!res.writableEnded) res.json(result);
  }));

  router.post('/topics/:topicId/papers/:paperId/audit', express.json({ limit: '4kb' }), wrap(async (req, res, signal) => {
    const topicId = String(req.params.topicId ?? '');
    const paperId = String(req.params.paperId ?? '');
    if (!paperId || paperId.length > 60) throw new ApiError(400, 'Invalid paper ID.');
    const parsed = PaperAuditRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) throw new ApiError(400, 'Invalid audit request parameters.');
    const result = await research.auditPaperCode(
      topicId,
      paperId,
      parsed.data,
      signal,
      getLlm(req, res),
    );
    if (!res.writableEnded) res.json(result);
  }));

  router.post(
    '/topics/:topicId/papers/:paperId/audit-zip',
    express.raw({ type: ['application/zip', 'application/x-zip-compressed', 'application/octet-stream'], limit: '16mb' }),
    wrap(async (req, res, signal) => {
      const topicId = String(req.params.topicId ?? '');
      const paperId = String(req.params.paperId ?? '');
      if (!paperId || paperId.length > 60) throw new ApiError(400, 'Invalid paper ID.');
      if (!Buffer.isBuffer(req.body) || req.body.byteLength < 22) {
        throw new ApiError(400, 'Upload a valid .zip archive (up to 16 MB).');
      }
      const fileName = typeof req.query.filename === 'string' ? req.query.filename.slice(0, 120) : 'artifact.zip';
      const result = await research.auditPaperCode(
        topicId,
        paperId,
        { uploadedZip: { bytes: new Uint8Array(req.body), fileName }, refresh: true },
        signal,
        getLlm(req, res),
      );
      if (!res.writableEnded) res.json(result);
    }),
  );

  const standaloneAuditSchema = z.object({
    paperId: z.string().trim().min(2).max(60),
    repoUrl: z.string().trim().max(300).optional(),
    refresh: z.boolean().optional(),
  }).strict();

  router.post('/audit-paper', express.json({ limit: '4kb' }), wrap(async (req, res, signal) => {
    const parsed = standaloneAuditSchema.safeParse(req.body ?? {});
    if (!parsed.success) throw new ApiError(400, 'Select a paper to audit.');
    const result = await research.auditStandalonePaper(
      parsed.data.paperId,
      { repoUrl: parsed.data.repoUrl, refresh: parsed.data.refresh },
      signal,
      getLlm(req, res),
    );
    if (!res.writableEnded) res.json(result);
  }));

  router.post(
    '/audit-paper-zip',
    express.raw({ type: ['application/zip', 'application/x-zip-compressed', 'application/octet-stream'], limit: '16mb' }),
    wrap(async (req, res, signal) => {
      const paperId = typeof req.query.paperId === 'string' ? req.query.paperId.trim() : '';
      if (!paperId || paperId.length > 60) throw new ApiError(400, 'Select a paper first.');
      if (!Buffer.isBuffer(req.body) || req.body.byteLength < 22) {
        throw new ApiError(400, 'Upload a valid .zip archive (up to 16 MB).');
      }
      const fileName = typeof req.query.filename === 'string' ? req.query.filename.slice(0, 120) : 'artifact.zip';
      const result = await research.auditStandalonePaper(
        paperId,
        { uploadedZip: { bytes: new Uint8Array(req.body), fileName }, refresh: true },
        signal,
        getLlm(req, res),
      );
      if (!res.writableEnded) res.json(result);
    }),
  );

  router.post('/topics/:topicId/ask', express.json({ limit: '32kb' }), wrap(async (req, res, signal) => {
    const parsed = AskTopicRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new ApiError(400, 'Provide a question (2–800 characters).');
    }

    const llmOverride = getLlm(req, res);
    if (wantsSse(req)) {
      startSse(res);
      try {
        const answer = await research.ask(String(req.params.topicId ?? ''), parsed.data, signal, step => {
          sendSse(res, 'step', step);
        }, llmOverride);
        sendSse(res, 'result', answer);
      } catch (err) {
        const message = err instanceof ApiError ? err.message : (err instanceof Error ? err.message : 'Question could not be answered.');
        sendSse(res, 'error', { error: message });
      } finally {
        if (!res.writableEnded) res.end();
      }
      return;
    }

    const answer = await research.ask(String(req.params.topicId ?? ''), parsed.data, signal, undefined, llmOverride);
    if (!res.writableEnded) res.json(answer);
  }));

  return router;
}
