import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { discoverPaperGitHubRepos, parseCodeSourceUrl, parseGitHubRepoUrl } from './research/audit-repo.ts';
import { SubprocessSemaphore } from './research/semaphore.ts';
import { pruneResearchCache } from './research/service.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import express from 'express';
import { createApp } from './index.ts';
import { createSessionRouter, GoTrueVerifier, ResearchSessionStore } from './auth-sessions.ts';
import { ChatGPTWebAuth } from './research/chatgpt-web-auth.ts';
import { LlmError, resolveByokConfig, resolveLlmConfig, type LlmClient } from './research/llm.ts';
import { locateEvidenceInPages, searchPages, selectBalancedPapers } from './research/corpus.ts';
import { computeMultiSpanHighlightRects } from '../shared/pdf-highlight.ts';
import { LocatePassageResponseSchema } from '../shared/research.ts';
import type { Paper } from '../shared/types.ts';

const SAMPLE_PAPERS: Paper[] = [
  {
    id: 'W1001',
    title: 'Fast Inference from Transformers via Speculative Decoding',
    authors: ['Yaniv Leviathan', 'Matan Kalman', 'Yossi Matias'],
    year: 2023,
    venue: 'ICML',
    citations: 950,
    references: [],
    abstract: 'We accelerate autoregressive decoding using speculative decoding with a draft model and lossless rejection sampling on WMT14.',
    doi: 'https://doi.org/10.48550/arXiv.2211.17192',
    url: 'https://arxiv.org/abs/2211.17192',
    pdfUrl: null,
    openAccess: true,
    topics: ['Speculative Decoding', 'LLM Inference'],
  },
  {
    id: 'W1002',
    title: 'Medusa: Simple LLM Inference Acceleration Framework with Multiple Decoding Heads',
    authors: ['Tianle Cai', 'Yuhong Li'],
    year: 2024,
    venue: 'ICML',
    citations: 540,
    references: ['W1001'],
    abstract: 'Medusa adds extra decoding heads and tree attention verification to accelerate inference without a separate draft model on MT-Bench.',
    doi: null,
    url: 'https://arxiv.org/abs/2401.10774',
    pdfUrl: null,
    openAccess: true,
    topics: ['Speculative Decoding', 'Tree Attention'],
  },
  {
    id: 'W1003',
    title: 'EAGLE: Speculative Sampling Requires Rethinking Feature Uncertainty',
    authors: ['Yuhui Li', 'Fangyun Wei'],
    year: 2024,
    venue: 'ICML',
    citations: 610,
    references: ['W1001', 'W1002'],
    abstract: 'EAGLE predicts at the feature level using tree attention and lossless rejection sampling, improving speedup over Medusa on MT-Bench and GSM8K.',
    doi: null,
    url: 'https://arxiv.org/abs/2401.15077',
    pdfUrl: null,
    openAccess: true,
    topics: ['Speculative Decoding', 'Feature-Level Drafting'],
  },
  {
    id: 'W1004',
    title: 'SpecBench: A Comprehensive Benchmark for Speculative Decoding',
    authors: ['Xiaoxuan Liu', 'Lanxiang Hu'],
    year: 2025,
    venue: 'ACL',
    citations: 180,
    references: ['W1001', 'W1002', 'W1003'],
    abstract: 'We evaluate speculative decoding methods including Medusa and EAGLE on the GSM8K benchmark and MT-Bench dataset.',
    doi: null,
    url: 'https://arxiv.org/abs/2401.07851',
    pdfUrl: null,
    openAccess: true,
    topics: ['Speculative Decoding', 'Benchmarking'],
  },
];

test('SubprocessSemaphore caps concurrent runs and cancels queued waiters cleanly on AbortSignal', async () => {
  const sem = new SubprocessSemaphore(2);
  let active = 0;
  let peak = 0;
  const gates: Array<() => void> = [];

  const task = (signal?: AbortSignal) =>
    sem.run(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise<void>(resolve => gates.push(resolve));
      active--;
      return 'done';
    }, signal);

  const p1 = task();
  const p2 = task();
  const abortController = new AbortController();
  const p3 = task(abortController.signal);
  const p4 = task();

  assert.equal(sem.inFlight, 2);
  assert.equal(sem.queued, 2);

  abortController.abort(new Error('cancelled while queued'));
  await assert.rejects(p3, /cancelled while queued/);
  assert.equal(sem.queued, 1);

  gates.shift()!();
  gates.shift()!();
  await Promise.all([p1, p2]);
  // p4 should now be running
  await new Promise(r => setTimeout(r, 10));
  assert.equal(sem.inFlight, 1);
  gates.shift()!();
  assert.equal(await p4, 'done');
  assert.equal(peak, 2);
  assert.equal(sem.inFlight, 0);
});

test('pruneResearchCache evicts expired and oversized workspaces while preserving active in-flight builds', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'openpapers-prune-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));

  const now = Date.now();
  const mkWs = async (name: string, bytes: number, ageDays: number) => {
    const d = join(rootDir, name);
    await mkdir(d, { recursive: true });
    const f = join(d, 'data.bin');
    await writeFile(f, Buffer.alloc(bytes, 65));
    const ts = new Date(now - ageDays * 24 * 60 * 60 * 1000);
    await utimes(f, ts, ts);
    await utimes(d, ts, ts);
  };

  await mkWs('expired-topic', 200, 20);
  await mkWs('active-old-topic', 600, 25);
  await mkWs('older-topic', 500, 3);
  await mkWs('newest-topic', 500, 1);

  const res = await pruneResearchCache({
    rootDir,
    maxBytes: 1200,
    maxAgeMs: 14 * 24 * 60 * 60 * 1000,
    activeIds: new Set(['active-old-topic']),
    nowMs: now,
  });

  // expired-topic removed by age; older-topic removed by byte cap (active-old 600 + newest 500 = 1100 <= 1200)
  assert.ok(res.removed.includes('expired-topic'));
  assert.ok(res.removed.includes('older-topic'));
  assert.ok(!res.removed.includes('active-old-topic'));
  assert.ok(!res.removed.includes('newest-topic'));
  assert.equal(existsSync(join(rootDir, 'active-old-topic')), true);
  assert.equal(existsSync(join(rootDir, 'newest-topic')), true);
  assert.equal(existsSync(join(rootDir, 'expired-topic')), false);
  assert.equal(existsSync(join(rootDir, 'older-topic')), false);
});

test('ChatGPTWebAuth encrypts per-visitor sessions cleanly and completes Device Code sign-in', async t => {
  let approved = false;
  const mockOpenAi = createServer((req, res) => {
    if (req.url === '/usercode' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        device_auth_id: 'deviceauth_test_1',
        user_code: 'ABCD-EFGH9',
        interval: '5',
        expires_at: new Date(Date.now() + 600_000).toISOString(),
      }));
      return;
    }
    if (req.url === '/device-token' && req.method === 'POST') {
      if (!approved) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'authorization_pending' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        authorization_code: 'codex_auth_code_123',
        code_verifier: 'codex_verifier_123',
      }));
      return;
    }
    if (req.url === '/oauth-token' && req.method === 'POST') {
      const fakeJwt = (claims: Record<string, unknown>) =>
        `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        access_token: fakeJwt({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct_123' } }),
        refresh_token: 'rt_test_456',
        id_token: fakeJwt({ email: 'scholar@example.org' }),
        expires_in: 3600,
      }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolve => mockOpenAi.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => mockOpenAi.close(() => resolve())));
  const p = (mockOpenAi.address() as { port: number }).port;

  const webAuth = new ChatGPTWebAuth(() => '0123456789abcdef0123456789abcdef', {
    usercodeUrl: `http://127.0.0.1:${p}/usercode`,
    deviceTokenUrl: `http://127.0.0.1:${p}/device-token`,
    oauthTokenUrl: `http://127.0.0.1:${p}/oauth-token`,
    verifyUrl: 'https://auth.openai.com/codex/device',
  });

  const started = await webAuth.startDeviceSignIn();
  assert.equal(started.mode, 'device');
  assert.equal(started.userCode, 'ABCD-EFGH9');

  const pending = await webAuth.pollDeviceSignIn(started.sessionId);
  assert.equal(pending.status, 'pending');

  approved = true;
  const done = await webAuth.pollDeviceSignIn(started.sessionId);
  assert.equal(done.status, 'connected');
  assert.equal(done.session.email, 'scholar@example.org');
  assert.equal(done.session.accountId, 'acct_123');

  const encrypted = webAuth.encryptSession(done.session);
  assert.ok(!encrypted.includes('scholar@example.org'));
  const decrypted = webAuth.decryptSession(encrypted);
  assert.equal(decrypted?.email, 'scholar@example.org');
  assert.equal(decrypted?.accountId, 'acct_123');
  assert.equal(webAuth.decryptSession(`${encrypted}tampered`), null);
});

test('Direct self-hosted Google OAuth 2.0 completes start -> callback -> ticket exchange -> JWT verification without Supabase Cloud', async t => {
  // Mock Google OAuth token + userinfo endpoints
  let capturedVerifier = '';
  const mockGoogle = createServer((req, res) => {
    if (req.url === '/token' && req.method === 'POST') {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        const params = new URLSearchParams(body);
        capturedVerifier = params.get('code_verifier') ?? '';
        assert.equal(params.get('code'), 'test-auth-code');
        assert.equal(params.get('client_id'), 'test-client-id');
        assert.equal(params.get('client_secret'), 'test-client-secret');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'google-access-token-123' }));
      });
      return;
    }
    if (req.url === '/userinfo') {
      assert.equal(req.headers.authorization, 'Bearer google-access-token-123');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        sub: '112233445566778899',
        email: 'researcher@example.edu',
        name: 'Ada Researcher',
        picture: 'https://lh3.googleusercontent.com/a/example',
      }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolve => mockGoogle.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => mockGoogle.close(() => resolve())));
  const gPort = (mockGoogle.address() as { port: number }).port;

  const tmpCache = await mkdtemp(join(tmpdir(), 'openpapers-oauth-'));
  t.after(() => rm(tmpCache, { recursive: true, force: true }));

  const verifier = new GoTrueVerifier(
    {
      GOOGLE_CLIENT_ID: 'test-client-id',
      GOOGLE_CLIENT_SECRET: 'test-client-secret',
      AUTH_JWT_SECRET: '0123456789abcdef0123456789abcdef',
    },
    {
      cacheDirectory: tmpCache,
      googleEndpoints: {
        authorizeUrl: `http://127.0.0.1:${gPort}/auth`,
        tokenUrl: `http://127.0.0.1:${gPort}/token`,
        userinfoUrl: `http://127.0.0.1:${gPort}/userinfo`,
      },
    },
  );
  const store = new ResearchSessionStore(tmpCache);
  const app = express();
  app.use('/api', createSessionRouter(verifier, store));
  const apiServer = createServer(app);
  await new Promise<void>(resolve => apiServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => apiServer.close(() => resolve())));
  const apiPort = (apiServer.address() as { port: number }).port;
  const base = `http://127.0.0.1:${apiPort}`;

  // 1. Config reports direct mode enabled
  const cfgRes = await fetch(`${base}/api/auth/config`);
  const cfg = (await cfgRes.json()) as Record<string, unknown>;
  assert.equal(cfg.mode, 'direct');
  assert.equal(cfg.googleEnabled, true);

  // 2. /start sets HttpOnly cookie & redirects to Google with state + S256 PKCE
  const startRes = await fetch(`${base}/api/auth/google/start`, { redirect: 'manual' });
  assert.equal(startRes.status, 302);
  const cookieHeader = startRes.headers.get('set-cookie') ?? '';
  assert.match(cookieHeader, /op_google_oauth=/);
  assert.match(cookieHeader, /HttpOnly/i);
  const cookiePair = cookieHeader.split(';')[0];
  const authLoc = new URL(startRes.headers.get('location')!);
  assert.equal(authLoc.searchParams.get('code_challenge_method'), 'S256');
  const state = authLoc.searchParams.get('state')!;
  assert.ok(state.length >= 20);

  // 3. Mismatched state is rejected (CSRF protection)
  const badCb = await fetch(`${base}/api/auth/google/callback?code=test-auth-code&state=wrong-state`, {
    headers: { Cookie: cookiePair },
    redirect: 'manual',
  });
  assert.equal(badCb.status, 302);
  assert.match(badCb.headers.get('location') ?? '', /\/auth\/callback\?error=/);

  // 4. Valid callback exchanges code, mints ticket, redirects to /auth/callback?ticket=...
  const okCb = await fetch(`${base}/api/auth/google/callback?code=test-auth-code&state=${encodeURIComponent(state)}`, {
    headers: { Cookie: cookiePair },
    redirect: 'manual',
  });
  assert.equal(okCb.status, 302);
  const cbLoc = new URL(okCb.headers.get('location')!);
  assert.equal(cbLoc.pathname, '/auth/callback');
  const ticket = cbLoc.searchParams.get('ticket')!;
  assert.ok(ticket.length >= 20);
  assert.ok(capturedVerifier.length >= 32);

  // 5. Exchange ticket once -> returns HS256 JWT + user; second attempt rejected
  const exRes = await fetch(`${base}/api/auth/exchange`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ticket }),
  });
  assert.equal(exRes.status, 200);
  const session = (await exRes.json()) as { access_token: string; user: { id: string; email: string; name: string } };
  assert.equal(session.user.email, 'researcher@example.edu');
  assert.equal(session.user.name, 'Ada Researcher');
  assert.match(session.user.id, /^[0-9a-f-]{36}$/);

  const replayRes = await fetch(`${base}/api/auth/exchange`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ticket }),
  });
  assert.equal(replayRes.status, 401);

  // 6. JWT authenticates /api/auth/me without any external call
  const meRes = await fetch(`${base}/api/auth/me`, {
    headers: { Authorization: `Bearer ${session.access_token}` },
  });
  assert.equal(meRes.status, 200);
  const me = (await meRes.json()) as { user: { id: string; email: string } };
  assert.equal(me.user.id, session.user.id);
  assert.equal(me.user.email, 'researcher@example.edu');
});

test('GoTrueVerifier ignores leftover SUPABASE_URL when neither GOOGLE_CLIENT_ID nor GOTRUE_PUBLIC_URL is set', async () => {
  const v = new GoTrueVerifier({
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_unused',
  });
  const cfg = await v.resolvePublicConfig();
  assert.equal(cfg.mode, 'none');
  assert.equal(cfg.googleEnabled, false);
  assert.match(cfg.googleDisabledReason ?? '', /GOOGLE_CLIENT_ID/);
});

test('GoTrueVerifier.resolvePublicConfig detects whether Google OAuth is actually enabled in GoTrue /settings', async t => {
  let googleOn = false;
  const server = createServer((req, res) => {
    if (req.url === '/settings') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ external: { google: googleOn, email: true } }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const port = (server.address() as { port: number }).port;

  const disabledVerifier = new GoTrueVerifier({
    GOTRUE_PUBLIC_URL: '/auth/v1',
    GOTRUE_INTERNAL_URL: `http://127.0.0.1:${port}`,
  });
  const cfgOff = await disabledVerifier.resolvePublicConfig();
  assert.equal(cfgOff.googleEnabled, false);
  assert.equal(cfgOff.enabled, false);
  assert.match(cfgOff.googleDisabledReason ?? '', /GOOGLE_OAUTH_ENABLED/i);

  googleOn = true;
  const enabledVerifier = new GoTrueVerifier({
    GOTRUE_PUBLIC_URL: '/auth/v1',
    GOTRUE_INTERNAL_URL: `http://127.0.0.1:${port}`,
  });
  const cfgOn = await enabledVerifier.resolvePublicConfig();
  assert.equal(cfgOn.googleEnabled, true);
  assert.equal(cfgOn.enabled, true);
  assert.equal(cfgOn.googleDisabledReason, null);
});

test('TRUST_PROXY env configures Express trust proxy safely', t => {
  const prev = process.env.TRUST_PROXY;
  t.after(() => { if (prev === undefined) delete process.env.TRUST_PROXY; else process.env.TRUST_PROXY = prev; });
  delete process.env.TRUST_PROXY;
  assert.equal(createApp({ offline: true }).app.get('trust proxy'), false);
  process.env.TRUST_PROXY = '2';
  assert.equal(createApp({ offline: true }).app.get('trust proxy'), 2);
});

test('GitHub repo parser/discovery and Graphify AST code audit script map symbols, entry points, configs, and stubs', async t => {
  assert.equal(parseGitHubRepoUrl('https://github.com/acme/eagle-cad.git')?.fullName, 'acme/eagle-cad');
  assert.equal(parseGitHubRepoUrl('https://evil.test/acme/eagle-cad'), null);
  assert.equal(parseGitHubRepoUrl('https://github.com/topics/cad'), null);
  assert.equal(parseCodeSourceUrl('https://gitlab.com/lab/apr-tool')?.kind, 'gitlab');
  assert.equal(parseCodeSourceUrl('https://zenodo.org/records/1234567')?.kind, 'zenodo');
  assert.equal(parseCodeSourceUrl('https://doi.org/10.5281/zenodo.987654')?.kind, 'zenodo');
  assert.equal(parseCodeSourceUrl('https://figshare.com/s/cd5687faae182abff95c')?.kind, 'figshare');
  assert.equal(parseCodeSourceUrl('https://sites.google.com/view/repairingredients')?.kind, 'project-page');

  const discovered = discoverPaperGitHubRepos(SAMPLE_PAPERS[2], [
    { page: 1, text: 'Our official implementation is available at https://github.com/SafeAILab/EAGLE and builds on https://github.com/pytorch/pytorch.' },
  ]);
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0].fullName, 'SafeAILab/EAGLE');

  const dir = await mkdtemp(join(tmpdir(), 'openpapers-audit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'repo'), { recursive: true });
  await writeFile(join(dir, 'repo', 'train.py'), 'from model import FeatureHead\n\ndef main():\n    head = FeatureHead()\n    return head.forward(1)\n', 'utf8');
  await writeFile(join(dir, 'repo', 'model.py'), 'class FeatureHead:\n    def forward(self, x):\n        return x * 2\n    def unused_ablation(self):\n        raise NotImplementedError("TODO")\n', 'utf8');
  await writeFile(join(dir, 'repo', 'config.yaml'), 'lr: 3e-4\nbatch_size: 64\n', 'utf8');

  const root = fileURLToPath(new URL('../', import.meta.url));
  const py = existsSync(`${root}.venv/bin/python`) ? `${root}.venv/bin/python` : 'python3';
  const script = fileURLToPath(new URL('./research/audit_graph.py', import.meta.url));
  const { stdout } = await execFileAsync(py, [script, '--workspace', dir], { timeout: 30_000 });
  const ast = JSON.parse(stdout.trim().split('\n').at(-1)!);
  assert.equal(ast.ok, true);
  assert.ok(ast.symbolsCount >= 3);
  assert.ok(ast.entryPoints.includes('train.py'));
  assert.ok(ast.configFiles.includes('config.yaml'));
  assert.ok(ast.stubs.some((s: { file: string; line: number }) => s.file === 'model.py' && s.line === 5));
});

test('resolveLlmConfig supports Gemini, Claude, OpenAI, and DeepSeek; resolveByokConfig validates per-request headers', () => {
  const gemini = resolveLlmConfig({ GEMINI_API_KEY: 'gem-test', DEEPSEEK_API_KEY: 'ds-test' });
  assert.equal(gemini.backend, 'gemini');
  assert.equal(gemini.model, 'gemini-3.8-flash');

  const claude = resolveLlmConfig({ ANTHROPIC_API_KEY: 'ant-test', DEEPSEEK_API_KEY: 'ds-test' });
  assert.equal(claude.backend, 'claude');

  const byok = resolveByokConfig({ provider: 'gemini', apiKey: 'user-gem-key', model: 'gemini-2.5-pro' });
  assert.ok(byok);
  assert.equal(byok.backend, 'gemini');
  assert.equal(byok.model, 'gemini-2.5-pro');
  assert.equal(byok.source, 'byok');

  assert.equal(resolveByokConfig({ provider: 'unknown', apiKey: 'abc' }), null);
  assert.equal(resolveByokConfig({ provider: 'openai', apiKey: 'bad\nkey' }), null);
});

test('selectBalancedPapers balances anchors, recent papers, and benchmarks; searchPages ranks relevant pages', () => {
  const selected = selectBalancedPapers(SAMPLE_PAPERS, 4, ['W1003']);
  assert.equal(selected.length, 4);
  assert.equal(selected[0].id, 'W1003');
  assert.equal(selected[0].role, 'anchor');
  assert.ok(selected.some(p => p.id === 'W1004' && p.benchmarks.length >= 1));

  const ranked = searchPages([
    { page: 1, text: 'Introduction to speculative decoding and overview.' },
    { page: 5, text: 'Table 2 shows EAGLE achieves 3.1x speedup on MT-Bench and GSM8K ablations.' },
    { page: 12, text: 'References [1] Vaswani et al.' },
  ], 'EAGLE speedup ablation MT-Bench', 2);
  assert.equal(ranked[0].page, 5);

  const located = locateEvidenceInPages([
    { page: 1, text: 'We introduce a survey of speculative decoding methods.' },
    { page: 4, text: 'Our experiments demonstrate that EAGLE achieves a 3.1x throughput speedup over Medusa on MT-Bench without degrading output quality. Additional ablations confirm feature-level drafting reduces uncertainty.' },
    { page: 9, text: 'References. [1] EAGLE speculative sampling.' },
  ], 'EAGLE throughput speedup over Medusa on MT-Bench');
  assert.equal(located[0].page, 4);
  assert.match(located[0].quote, /3\.1x throughput speedup/);
  assert.ok(located[0].terms.includes('eagle'));
});

test('Topic GraphRAG API builds a real Graphify Leiden graph, traces paths, runs agentic map-reduce + local tools, and falls back gracefully on 402', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'openpapers-research-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  let callCount = 0;
  const mockLlm: LlmClient = {
    config: { backend: 'deepseek', apiKey: 'test-key', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
    async chat({ messages, tools }) {
      callCount++;
      // Sub-call from synthesize_communities has no tools and asks for a per-community answer
      if (!tools) {
        const userText = messages.at(-1)?.content ?? '';
        if (typeof userText === 'string' && userText.includes('Community:')) {
          return {
            content: 'This community focuses on tree-attention and feature-level drafting methods such as Medusa [W1002] and EAGLE [W1003], building on Leviathan et al. [W1001].',
            toolCalls: [],
            model: 'deepseek-chat',
          };
        }
      }
      if (callCount === 1) {
        return {
          content: '',
          toolCalls: [
            { id: 'tc1', type: 'function', function: { name: 'synthesize_communities', arguments: JSON.stringify({ question: 'Compare speculative decoding methods' }) } },
            { id: 'tc2', type: 'function', function: { name: 'query_graph', arguments: JSON.stringify({ question: 'EAGLE Medusa MT-Bench' }) } },
          ],
          model: 'deepseek-chat',
        };
      }
      return {
        content: 'Across the corpus, Leviathan et al. (2023) [W1001] established draft-and-verify speculative decoding, Medusa (2024) [W1002] eliminated the separate draft model with multiple decoding heads, and EAGLE (2024) [W1003] moved drafting to the feature level for stronger gains on MT-Bench and GSM8K.',
        toolCalls: [],
        model: 'deepseek-chat',
      };
    },
  };

  const { app, service } = createApp({ offline: true, cacheDirectory: directory, researchLlm: mockLlm });
  await service.ready;
  service.search = async () => ({
    results: SAMPLE_PAPERS,
    total: SAMPLE_PAPERS.length,
    page: 1,
    perPage: 20,
    meta: { source: 'cache', fetchedAt: new Date().toISOString() },
  });

  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;

  // 1. Config endpoint reports Graphify availability without leaking secrets
  const cfgRes = await fetch(`${origin}/api/research/config`);
  assert.equal(cfgRes.status, 200);
  const cfg = await cfgRes.json();
  assert.equal(cfg.available, true);
  assert.equal(cfg.llmBackend, 'deepseek');
  assert.ok(!JSON.stringify(cfg).includes('test-key'));

  // 2. Build topic graph in structural mode (exercises real Graphify Leiden clustering + community summaries)
  const buildRes = await fetch(`${origin}/api/research/topics`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic: 'speculative decoding', paperLimit: 4, mode: 'structural' }),
  });
  assert.equal(buildRes.status, 200);
  const graph = await buildRes.json();
  assert.equal(graph.meta.paperCount, 4);
  assert.ok(graph.nodes.length >= 6);
  assert.ok(graph.edges.some((e: { layer: string; relation: string }) => e.layer === 'citation' && e.relation === 'cites'));
  assert.ok(graph.communities.length >= 1);
  assert.ok(graph.communities[0].summary.length > 20);

  const topicId = graph.meta.topicId;

  // 3. Unauthenticated /api/research/topics never leaks server-cached topics
  const listRes = await fetch(`${origin}/api/research/topics`);
  assert.equal(listRes.status, 200);
  const listed = await listRes.json();
  assert.deepEqual(listed.topics, []);

  // 4. Reject path traversal / invalid topic IDs
  const badRes = await fetch(`${origin}/api/research/topics/..%2Fetc`);
  assert.equal(badRes.status, 400);

  // 5. Trace shortest path between EAGLE concept/paper and Leviathan
  const pathRes = await fetch(`${origin}/api/research/topics/${topicId}/path?from=EAGLE&to=Leviathan`);
  assert.equal(pathRes.status, 200);
  const pathBody = await pathRes.json();
  assert.equal(pathBody.found, true);
  assert.ok(pathBody.hops >= 1 && pathBody.hops <= 2);
  assert.equal(pathBody.weakestConfidence, 'EXTRACTED');

  const directPathRes = await fetch(`${origin}/api/research/topics/${topicId}/path?from=paper:W1003&to=paper:W1001`);
  assert.equal(directPathRes.status, 200);
  const directPath = await directPathRes.json();
  assert.equal(directPath.found, true);
  assert.equal(directPath.hops, 1);

  // 6. Agentic Q&A via SSE streaming (global community map-reduce + local graph query)
  const askRes = await fetch(`${origin}/api/research/topics/${topicId}/ask?stream=1`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify({ question: 'How do EAGLE and Medusa compare to Leviathan et al.?' }),
  });
  assert.equal(askRes.status, 200);
  const sseText = await askRes.text();
  assert.match(sseText, /event: step/);
  assert.match(sseText, /synthesize_communities/);
  assert.match(sseText, /event: result/);
  const resultChunk = sseText.split('event: result\ndata: ')[1].split('\n\n')[0];
  const answer = JSON.parse(resultChunk);
  assert.equal(answer.mode, 'agentic-llm');
  assert.ok(answer.citations.some((c: { paperId: string }) => c.paperId === 'W1003'));
  assert.ok(answer.steps.some((s: { tool: string }) => s.tool === 'synthesize_communities'));

  // 7. Graceful fallback when LLM returns 402 Insufficient Balance
  const failingLlm: LlmClient = {
    config: { backend: 'deepseek', apiKey: 'test-key', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
    async chat() {
      throw new LlmError('insufficient_balance', 'deepseek API returned 402 Insufficient Balance.', 402);
    },
  };
  const { app: app2, service: service2 } = createApp({ offline: true, cacheDirectory: directory, researchLlm: failingLlm });
  await service2.ready;
  const server2 = app2.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server2.once('listening', resolve));
  t.after(() => new Promise<void>(resolve => server2.close(() => resolve())));
  const addr2 = server2.address();
  assert.ok(addr2 && typeof addr2 !== 'string');
  const fallbackRes = await fetch(`http://127.0.0.1:${addr2.port}/api/research/topics/${topicId}/ask`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question: 'What papers evaluate on MT-Bench?' }),
  });
  assert.equal(fallbackRes.status, 200);
  const fallbackAnswer = await fallbackRes.json();
  assert.equal(fallbackAnswer.mode, 'graph-evidence');
  assert.match(fallbackAnswer.warning, /insufficient balance/i);
  assert.ok(fallbackAnswer.citations.length >= 1);
});

test('Multi-user isolation: unauthenticated visitors and other users cannot see sessions, cached topics, or proxied local auth', async t => {
  const prevSecret = process.env.AUTH_JWT_SECRET;
  const secret = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  process.env.AUTH_JWT_SECRET = secret;
  t.after(() => {
    if (prevSecret === undefined) delete process.env.AUTH_JWT_SECRET;
    else process.env.AUTH_JWT_SECRET = prevSecret;
  });

  const directory = await mkdtemp(join(tmpdir(), 'openpapers-isolation-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const { app, service } = createApp({ offline: true, cacheDirectory: directory });
  await service.ready;
  service.search = async () => ({
    results: SAMPLE_PAPERS,
    total: SAMPLE_PAPERS.length,
    page: 1,
    perPage: 20,
    meta: { source: 'cache', fetchedAt: new Date().toISOString() },
  });

  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;

  const verifier = new GoTrueVerifier({ AUTH_JWT_SECRET: secret }, { cacheDirectory: directory });
  const tokenA = verifier.signSessionToken({ id: '11111111-1111-4111-8111-111111111111', email: 'alice@example.edu' }).accessToken;
  const tokenB = verifier.signSessionToken({ id: '22222222-2222-4222-8222-222222222222', email: 'bob@example.edu' }).accessToken;

  // Build a real topic graph so it exists in server cache
  const buildRes = await fetch(`${origin}/api/research/topics`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic: 'speculative decoding', paperLimit: 4, mode: 'structural' }),
  });
  assert.equal(buildRes.status, 200);
  const built = await buildRes.json();
  const topicId: string = built.meta.topicId;

  // Alice saves a session linked to that topic
  const putA = await fetch(`${origin}/api/sessions/shared-session-id`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
    body: JSON.stringify({
      topicId,
      title: 'Alice private search',
      paperCount: 4,
      themeCount: 2,
      answers: [],
    }),
  });
  assert.equal(putA.status, 200);

  // 1. Unauthenticated visitor gets 401 on /api/sessions and empty [] on /api/research/topics
  const anonSessions = await fetch(`${origin}/api/sessions`);
  assert.equal(anonSessions.status, 401);
  const anonTopics = await fetch(`${origin}/api/research/topics`);
  assert.equal(anonTopics.status, 200);
  assert.deepEqual((await anonTopics.json()).topics, []);

  // 2. Alice sees her own session and her own topic
  const aliceSessions = await (await fetch(`${origin}/api/sessions`, { headers: { Authorization: `Bearer ${tokenA}` } })).json();
  assert.equal(aliceSessions.sessions.length, 1);
  assert.equal(aliceSessions.sessions[0].title, 'Alice private search');
  const aliceTopics = await (await fetch(`${origin}/api/research/topics`, { headers: { Authorization: `Bearer ${tokenA}` } })).json();
  assert.equal(aliceTopics.topics.length, 1);
  assert.equal(aliceTopics.topics[0].topicId, topicId);

  // 3. Bob sees ZERO of Alice's sessions or topics
  const bobSessions = await (await fetch(`${origin}/api/sessions`, { headers: { Authorization: `Bearer ${tokenB}` } })).json();
  assert.deepEqual(bobSessions.sessions, []);
  const bobGetAlice = await fetch(`${origin}/api/sessions/shared-session-id`, { headers: { Authorization: `Bearer ${tokenB}` } });
  assert.equal(bobGetAlice.status, 404);
  const bobTopics = await (await fetch(`${origin}/api/research/topics`, { headers: { Authorization: `Bearer ${tokenB}` } })).json();
  assert.deepEqual(bobTopics.topics, []);

  // 4. Bob deleting or saving under the same sessionId cannot affect Alice
  await fetch(`${origin}/api/sessions/shared-session-id`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${tokenB}` },
  });
  const putB = await fetch(`${origin}/api/sessions/shared-session-id`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenB}` },
    body: JSON.stringify({
      topicId: 'chat-general',
      title: 'Bob private search',
      paperCount: 0,
      themeCount: 0,
      answers: [],
    }),
  });
  assert.equal(putB.status, 200);

  const aliceAfter = await (await fetch(`${origin}/api/sessions/shared-session-id`, { headers: { Authorization: `Bearer ${tokenA}` } })).json();
  assert.equal(aliceAfter.title, 'Alice private search');
  const bobAfter = await (await fetch(`${origin}/api/sessions/shared-session-id`, { headers: { Authorization: `Bearer ${tokenB}` } })).json();
  assert.equal(bobAfter.title, 'Bob private search');

  // 5. Proxied requests (with X-Forwarded-For) never qualify as local loopback auth
  const proxiedAuth = await (await fetch(`${origin}/api/research/auth/status`, {
    headers: { 'X-Forwarded-For': '203.0.113.55' },
  })).json();
  assert.equal(proxiedAuth.localAuthSupported, false);
});

test('Multi-span citation highlighting pairs table accuracy with footnotes/caveats and renders both yellow spans at once', () => {
  // 1. Table accuracy + symbolic footnote ("* Excluding timeouts") on the same page
  const pageWithFootnote = [
    'Section 4: Experimental Results',
    'Table 2 reports end-to-end benchmark accuracy across five coding suites.',
    'Table 2: MethodX achieves 84.6%* accuracy on SWE-bench Verified compared to 61.2% for the baseline.',
    'All models were evaluated with temperature 0.0 and single-attempt pass@1 scoring.',
    '* Excluding 14 instances that timed out after 30 minutes on the evaluation harness.',
  ].join('\n');

  const located = locateEvidenceInPages(
    [
      { page: 1, text: 'Introduction to automated software engineering benchmarks.' },
      { page: 5, text: pageWithFootnote },
    ],
    'Table 2 MethodX 84.6% accuracy SWE-bench Verified',
    [5],
  );

  assert.equal(located[0].page, 5);
  assert.ok(located[0].spans.length >= 2, `Expected at least 2 spans, got ${located[0].spans.length}`);
  assert.equal(located[0].spans[0].role, 'primary');
  assert.match(located[0].spans[0].quote, /84\.6%/);
  const footSpan = located[0].spans.find(s => s.role === 'footnote');
  assert.ok(footSpan, 'Expected paired footnote span');
  assert.match(footSpan!.quote, /Excluding 14 instances that timed out/i);

  // Verify response validates cleanly against shared LocatePassageResponseSchema
  const validated = LocatePassageResponseSchema.safeParse({
    ok: true,
    paperId: 'W1001',
    title: 'MethodX',
    totalPages: 10,
    page: located[0].page,
    quote: located[0].quote,
    terms: located[0].terms,
    matches: located,
    pdfApiUrl: '/api/research/topics/test/papers/W1001/pdf',
    externalPdfUrl: 'https://arxiv.org/pdf/2401.00001',
  });
  assert.equal(validated.success, true);

  // Verify PDF highlight geometry produces TWO separate yellow regions (table at y=320 and footnote at y=710)
  const pdfItems = [
    { str: 'Section 4: Experimental Results', transform: [12, 0, 0, 12, 60, 120], width: 220, height: 12 },
    { str: 'Table 2: MethodX achieves 84.6%* accuracy on SWE-bench Verified', transform: [11, 0, 0, 11, 60, 320], width: 340, height: 11 },
    { str: 'compared to 61.2% for the baseline.', transform: [11, 0, 0, 11, 60, 338], width: 210, height: 11 },
    { str: 'All models were evaluated with temperature 0.0.', transform: [11, 0, 0, 11, 60, 480], width: 260, height: 11 },
    { str: '* Excluding 14 instances that timed out after 30 minutes', transform: [9, 0, 0, 9, 60, 710], width: 310, height: 9 },
    { str: 'on the evaluation harness.', transform: [9, 0, 0, 9, 60, 724], width: 150, height: 9 },
  ];
  const rects = computeMultiSpanHighlightRects(
    pdfItems,
    { scale: 1, transformItem: t => t },
    located[0].spans,
  );
  const primaryRects = rects.filter(r => r.role === 'primary');
  const footnoteRects = rects.filter(r => r.role === 'footnote');
  assert.ok(primaryRects.length >= 1, 'Expected primary highlight rect');
  assert.ok(footnoteRects.length >= 1, 'Expected footnote highlight rect');
  assert.ok(Math.abs(footnoteRects[0].y - primaryRects[0].y) > 250, 'Primary and footnote highlights should sit at distinct positions on the page');

  // 2. Non-symbolic same-page caveat sentence (e.g. "omitting syntax failures")
  const caveatLocated = locateEvidenceInPages(
    [{
      page: 3,
      text: [
        'HumanEval pass@1 reaches 79.3% with our speculative verifier.',
        'Latency drops by 2.1x on 70B checkpoints.',
        'HumanEval accuracy numbers are reported on the compilable subset only, omitting syntax failures.',
      ].join('\n\n'),
    }],
    'HumanEval pass@1 reaches 79.3% speculative verifier',
  );
  assert.ok(caveatLocated[0].spans.some(s => s.role === 'caveat' && /omitting syntax failures/i.test(s.quote)));

  // 3. Dual-clause query highlights two separate matching regions on the same page
  const dualLocated = locateEvidenceInPages(
    [{
      page: 2,
      text: [
        'Our modified rejection sampling algorithm provably preserves the exact target distribution.',
        'Unrelated background discussion about hardware interconnect topologies and rack switches.',
        'On HumanEval benchmarks, parallel tree verification reaches a 2.5x wallclock speedup.',
      ].join('\n\n'),
    }],
    'modified rejection sampling preserves distribution HumanEval parallel tree verification 2.5x wallclock speedup',
  );
  assert.ok(dualLocated[0].spans.length >= 2, 'Expected both primary and secondary spans for dual-clause query');

  // 4. Plain prose page with no footnotes or caveats returns only the single primary span
  const plainLocated = locateEvidenceInPages(
    [{
      page: 1,
      text: 'Speculative decoding uses a small draft model to propose candidate tokens. The target model verifies all drafted tokens in a single parallel forward pass.',
    }],
    'draft model candidate tokens parallel forward pass',
  );
  assert.equal(plainLocated[0].spans.length, 1);
  assert.equal(plainLocated[0].spans[0].role, 'primary');
});
