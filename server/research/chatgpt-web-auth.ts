import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';

const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const DEVICE_USERCODE_URL = 'https://auth.openai.com/api/accounts/deviceauth/usercode';
const DEVICE_TOKEN_URL = 'https://auth.openai.com/api/accounts/deviceauth/token';
const DEVICE_VERIFY_URL = 'https://auth.openai.com/codex/device';
const DEVICE_REDIRECT_URI = 'https://auth.openai.com/deviceauth/callback';
const OAUTH_TOKEN_URL = 'https://auth.openai.com/oauth/token';

const OPENAI_ISSUER = 'https://auth.openai.com';
const OPENAI_RESOURCE = 'https://api.openai.com/v1';
const OPENAI_DIRECT_SCOPE = 'chatgpt.tokens.use.direct';
const OPENAI_PKCE_SCOPES = `openid profile email offline_access resource.invoke ${OPENAI_DIRECT_SCOPE}`;
const OPENAI_PKCE_REDIRECT_URI = 'http://127.0.0.1:1455/auth/callback';

export const CHATGPT_WEB_COOKIE = 'op_chatgpt_web';

export const CHATGPT_WEB_MODELS: Array<{ id: string; label: string }> = [
  { id: 'gpt-6-luna', label: 'GPT-6 Luna' },
  { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' },
  { id: 'gpt-6-sol', label: 'GPT-6 Sol' },
  { id: 'gpt-5.6-luna', label: 'GPT-5.6 Luna' },
];

export const CHATGPT_DIRECT_MODELS: Array<{ id: string; label: string }> = [
  { id: 'gpt-6-luna', label: 'GPT-6 Luna' },
  { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' },
  { id: 'gpt-5.2', label: 'GPT-5.2' },
  { id: 'gpt-5.1', label: 'GPT-5.1' },
];

export const RETIRED_CODEX_MODELS = new Set([
  'gpt-5.1',
  'gpt-5.1-codex',
  'gpt-5.1-codex-mini',
  'gpt-5.2',
  'gpt-5.2-codex',
  'gpt-5.3-codex',
  'gpt-5.3-codex-spark',
  'gpt-5.4',
  'gpt-5.4-mini',
  'gpt-5.5',
]);

export interface ChatGPTWebSession {
  access: string;
  refresh: string;
  expires: number;
  email?: string;
  accountId?: string;
  apiMode?: 'codex' | 'direct';
  clientId?: string;
}

interface PendingDeviceAuth {
  deviceAuthId: string;
  userCode: string;
  intervalSeconds: number;
  expiresAt: number;
}

interface PendingPkceAuth {
  state: string;
  nonce: string;
  codeVerifier: string;
  redirectUri: string;
  expiresAt: number;
}

export interface ChatGPTWebEndpoints {
  usercodeUrl: string;
  deviceTokenUrl: string;
  oauthTokenUrl: string;
  verifyUrl: string;
  directAuthorizeUrl?: string;
  directTokenUrl?: string;
}

const DEFAULT_ENDPOINTS: ChatGPTWebEndpoints = {
  usercodeUrl: DEVICE_USERCODE_URL,
  deviceTokenUrl: DEVICE_TOKEN_URL,
  oauthTokenUrl: OAUTH_TOKEN_URL,
  verifyUrl: DEVICE_VERIFY_URL,
  directAuthorizeUrl: `${OPENAI_ISSUER}/api/accounts/authorize`,
  directTokenUrl: `${OPENAI_ISSUER}/api/accounts/oauth/token`,
};

function decodeJwtPayload(token: string | undefined): Record<string, unknown> {
  if (!token) return {};
  const parts = token.split('.');
  if (parts.length !== 3) return {};
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function extractIdentity(accessToken: string, idToken?: string): { email?: string; accountId?: string; nonce?: string } {
  const idClaims = decodeJwtPayload(idToken);
  const accessClaims = decodeJwtPayload(accessToken);
  const profile = (accessClaims['https://api.openai.com/profile'] ?? {}) as Record<string, unknown>;
  const auth = (accessClaims['https://api.openai.com/auth'] ?? idClaims['https://api.openai.com/auth'] ?? {}) as Record<string, unknown>;
  const email =
    (typeof idClaims.email === 'string' && idClaims.email) ||
    (typeof profile.email === 'string' && profile.email) ||
    undefined;
  const accountId =
    (typeof auth.chatgpt_account_id === 'string' && auth.chatgpt_account_id) ||
    undefined;
  const nonce = typeof idClaims.nonce === 'string' ? idClaims.nonce : undefined;
  return { email, accountId, nonce };
}

function readCookie(req: Request, name: string): string | null {
  const header = req.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) {
      const raw = part.slice(idx + 1).trim();
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return null;
}

function isHttpsRequest(req: Request): boolean {
  const proto = (req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

export class ChatGPTWebAuth {
  private readonly pending = new Map<string, PendingDeviceAuth>();
  private readonly pendingPkce = new Map<string, PendingPkceAuth>();
  private readonly modelCache = new Map<string, { models: Array<{ id: string; label: string }>; at: number }>();
  private readonly endpoints: ChatGPTWebEndpoints;

  constructor(
    private readonly getSecret: () => string,
    endpoints?: ChatGPTWebEndpoints,
  ) {
    this.endpoints = { ...DEFAULT_ENDPOINTS, ...endpoints };
  }

  private deriveKey(): Buffer {
    return createHash('sha256').update(`openpapers:chatgpt-web-cookie:${this.getSecret()}`).digest();
  }

  encryptSession(session: ChatGPTWebSession): string {
    const key = this.deriveKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const compact = JSON.stringify({
      a: session.access,
      r: session.refresh,
      e: session.expires,
      ...(session.email ? { m: session.email } : {}),
      ...(session.accountId ? { c: session.accountId } : {}),
      ...(session.apiMode ? { d: session.apiMode } : {}),
      ...(session.clientId ? { i: session.clientId } : {}),
    });
    const encrypted = Buffer.concat([cipher.update(compact, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
  }

  decryptSession(raw: string | null): ChatGPTWebSession | null {
    if (!raw) return null;
    const parts = raw.split('.');
    if (parts.length !== 3) return null;
    try {
      const iv = Buffer.from(parts[0], 'base64url');
      const tag = Buffer.from(parts[1], 'base64url');
      const ct = Buffer.from(parts[2], 'base64url');
      if (iv.length !== 12 || tag.length !== 16 || !ct.length) return null;
      const decipher = createDecipheriv('aes-256-gcm', this.deriveKey(), iv);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
      const data = JSON.parse(plain) as { a?: string; r?: string; e?: number; m?: string; c?: string; d?: string; i?: string };
      if (typeof data.a !== 'string' || !data.a) return null;
      return {
        access: data.a,
        refresh: typeof data.r === 'string' ? data.r : '',
        expires: typeof data.e === 'number' ? data.e : 0,
        email: typeof data.m === 'string' ? data.m : undefined,
        accountId: typeof data.c === 'string' ? data.c : undefined,
        apiMode: data.d === 'direct' ? 'direct' : 'codex',
        clientId: typeof data.i === 'string' ? data.i : undefined,
      };
    } catch {
      return null;
    }
  }

  readSession(req: Request): ChatGPTWebSession | null {
    return this.decryptSession(readCookie(req, CHATGPT_WEB_COOKIE));
  }

  writeSessionCookie(req: Request, res: Response, session: ChatGPTWebSession) {
    if (res.headersSent) return;
    const value = this.encryptSession(session);
    const secure = isHttpsRequest(req) ? '; Secure' : '';
    res.setHeader(
      'Set-Cookie',
      `${CHATGPT_WEB_COOKIE}=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/api/research; Max-Age=2592000${secure}`,
    );
  }

  clearSessionCookie(req: Request, res: Response) {
    if (res.headersSent) return;
    const secure = isHttpsRequest(req) ? '; Secure' : '';
    res.setHeader(
      'Set-Cookie',
      `${CHATGPT_WEB_COOKIE}=; HttpOnly; SameSite=Lax; Path=/api/research; Max-Age=0${secure}`,
    );
  }

  private prunePending() {
    const now = Date.now();
    for (const [id, entry] of this.pending) {
      if (entry.expiresAt <= now) this.pending.delete(id);
    }
    if (this.pending.size > 300) {
      const excess = this.pending.size - 300;
      let i = 0;
      for (const k of this.pending.keys()) {
        this.pending.delete(k);
        if (++i >= excess) break;
      }
    }
    for (const [id, entry] of this.pendingPkce) {
      if (entry.expiresAt <= now) this.pendingPkce.delete(id);
    }
    if (this.pendingPkce.size > 300) {
      const excess = this.pendingPkce.size - 300;
      let i = 0;
      for (const k of this.pendingPkce.keys()) {
        this.pendingPkce.delete(k);
        if (++i >= excess) break;
      }
    }
  }

  async startDeviceSignIn(): Promise<{
    mode: 'device';
    sessionId: string;
    userCode: string;
    verificationUrl: string;
    intervalSeconds: number;
  }> {
    this.prunePending();
    const res = await fetch(this.endpoints.usercodeUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: CODEX_CLIENT_ID }),
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) {
      throw new Error(`Could not start ChatGPT sign-in (HTTP ${res.status}).`);
    }
    const body = (await res.json()) as {
      device_auth_id?: string;
      user_code?: string;
      interval?: string | number;
      expires_at?: string;
    };
    if (!body.device_auth_id || !body.user_code) {
      throw new Error('OpenAI did not return a sign-in code.');
    }
    const intervalSeconds = Math.max(3, Math.min(15, Number(body.interval) || 5));
    const parsedExpiry = body.expires_at ? Date.parse(body.expires_at) : NaN;
    const expiresAt = Number.isFinite(parsedExpiry) ? parsedExpiry : Date.now() + 15 * 60_000;
    const sessionId = randomBytes(20).toString('base64url');
    this.pending.set(sessionId, {
      deviceAuthId: body.device_auth_id,
      userCode: body.user_code,
      intervalSeconds,
      expiresAt,
    });
    return {
      mode: 'device',
      sessionId,
      userCode: body.user_code,
      verificationUrl: this.endpoints.verifyUrl,
      intervalSeconds,
    };
  }

  /**
   * Alternative browser-link PKCE sign-in using OpenAI's official open-source `dynamic_agent_client`.
   * Does not require enabling Codex Device Code in ChatGPT Security Settings.
   */
  startPkceSignIn(): {
    mode: 'pkce';
    sessionId: string;
    authUrl: string;
    callbackPrefix: string;
  } {
    this.prunePending();
    const sessionId = randomBytes(20).toString('base64url');
    const state = randomBytes(24).toString('base64url');
    const nonce = randomBytes(24).toString('base64url');
    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
    const hostId = `urn:uuid:${randomUUID()}`;

    this.pendingPkce.set(sessionId, {
      state,
      nonce,
      codeVerifier,
      redirectUri: OPENAI_PKCE_REDIRECT_URI,
      expiresAt: Date.now() + 10 * 60_000,
    });

    const params = new URLSearchParams({
      client_id: 'dynamic_agent_client',
      agent_name_hint: 'Open Papers',
      ext_agent_host_id: hostId,
      response_type: 'code',
      redirect_uri: OPENAI_PKCE_REDIRECT_URI,
      scope: OPENAI_PKCE_SCOPES,
      resource: OPENAI_RESOURCE,
      state,
      nonce,
      code_challenge_method: 'S256',
      code_challenge: codeChallenge,
    });
    return {
      mode: 'pkce',
      sessionId,
      authUrl: `${this.endpoints.directAuthorizeUrl}?${params}`,
      callbackPrefix: OPENAI_PKCE_REDIRECT_URI,
    };
  }

  async completePkceSignIn(sessionId: string, rawCallbackUrl: string): Promise<ChatGPTWebSession> {
    this.prunePending();
    const entry = this.pendingPkce.get(sessionId);
    if (!entry || entry.expiresAt <= Date.now()) {
      this.pendingPkce.delete(sessionId);
      throw new Error('Sign-in link expired. Click Sign in to start a fresh attempt.');
    }

    let parsed: URL;
    try {
      parsed = new URL(rawCallbackUrl.trim());
    } catch {
      throw new Error('Paste the full callback URL from your browser address bar (starting with http://127.0.0.1:1455/auth/callback?...).');
    }

    const oauthError = parsed.searchParams.get('error');
    if (oauthError) {
      this.pendingPkce.delete(sessionId);
      const desc = parsed.searchParams.get('error_description');
      throw new Error(desc || `ChatGPT sign-in was cancelled (${oauthError}).`);
    }

    const returnedState = parsed.searchParams.get('state') ?? '';
    if (!returnedState || !safeEqual(returnedState, entry.state)) {
      throw new Error('That callback URL does not match this sign-in session. Start a new sign-in and paste the latest link.');
    }

    const code = parsed.searchParams.get('code')?.trim() ?? '';
    const clientId = parsed.searchParams.get('client_id')?.trim() ?? '';
    if (!code || !clientId || clientId === 'dynamic_agent_client') {
      throw new Error('Callback URL is incomplete (missing code or issued client_id). Copy the entire URL from the address bar.');
    }

    this.pendingPkce.delete(sessionId);

    const tokenRes = await fetch(this.endpoints.directTokenUrl!, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        code,
        code_verifier: entry.codeVerifier,
        redirect_uri: entry.redirectUri,
        resource: OPENAI_RESOURCE,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!tokenRes.ok) {
      throw new Error(`Could not exchange ChatGPT authorization code (HTTP ${tokenRes.status}). Try signing in again.`);
    }

    const tokens = (await tokenRes.json()) as {
      access_token?: string;
      refresh_token?: string;
      id_token?: string;
      expires_in?: number;
    };
    if (!tokens.access_token) {
      throw new Error('ChatGPT token response was incomplete.');
    }

    const identity = extractIdentity(tokens.access_token, tokens.id_token);
    if (identity.nonce && !safeEqual(identity.nonce, entry.nonce)) {
      throw new Error('ChatGPT identity nonce mismatch. Please sign in again.');
    }

    return {
      access: tokens.access_token,
      refresh: tokens.refresh_token ?? '',
      expires: Date.now() + (typeof tokens.expires_in === 'number' ? tokens.expires_in : 3600) * 1000,
      email: identity.email,
      accountId: identity.accountId,
      apiMode: 'direct',
      clientId,
    };
  }

  cancelDeviceSignIn(sessionId?: string) {
    if (sessionId) {
      this.pending.delete(sessionId);
      this.pendingPkce.delete(sessionId);
    }
  }

  async pollDeviceSignIn(sessionId: string): Promise<
    | { status: 'pending' }
    | { status: 'expired' }
    | { status: 'connected'; session: ChatGPTWebSession }
  > {
    const entry = this.pending.get(sessionId);
    if (!entry || entry.expiresAt <= Date.now()) {
      this.pending.delete(sessionId);
      return { status: 'expired' };
    }

    const pollRes = await fetch(this.endpoints.deviceTokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        device_auth_id: entry.deviceAuthId,
        user_code: entry.userCode,
      }),
      signal: AbortSignal.timeout(12_000),
    });

    if (pollRes.status === 403 || pollRes.status === 404 || pollRes.status === 429) {
      return { status: 'pending' };
    }
    if (!pollRes.ok) {
      this.pending.delete(sessionId);
      throw new Error(`ChatGPT sign-in failed (HTTP ${pollRes.status}).`);
    }

    const deviceGrant = (await pollRes.json()) as {
      authorization_code?: string;
      code_verifier?: string;
    };
    if (!deviceGrant.authorization_code || !deviceGrant.code_verifier) {
      return { status: 'pending' };
    }

    this.pending.delete(sessionId);

    const tokenRes = await fetch(this.endpoints.oauthTokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: deviceGrant.authorization_code,
        redirect_uri: DEVICE_REDIRECT_URI,
        client_id: CODEX_CLIENT_ID,
        code_verifier: deviceGrant.code_verifier,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!tokenRes.ok) {
      throw new Error(`Could not exchange ChatGPT authorization code (HTTP ${tokenRes.status}).`);
    }
    const tokens = (await tokenRes.json()) as {
      access_token?: string;
      refresh_token?: string;
      id_token?: string;
      expires_in?: number;
    };
    if (!tokens.access_token) {
      throw new Error('ChatGPT token response was incomplete.');
    }

    const identity = extractIdentity(tokens.access_token, tokens.id_token);
    const session: ChatGPTWebSession = {
      access: tokens.access_token,
      refresh: tokens.refresh_token ?? '',
      expires: Date.now() + (typeof tokens.expires_in === 'number' ? tokens.expires_in : 3600) * 1000,
      email: identity.email,
      accountId: identity.accountId,
      apiMode: 'codex',
    };
    return { status: 'connected', session };
  }

  async loadModelsForSession(session: ChatGPTWebSession): Promise<Array<{ id: string; label: string }>> {
    const tokenKey = createHash('sha256').update(session.access).digest('hex').slice(0, 16);
    const cacheKey = `${session.apiMode ?? 'codex'}:${session.accountId || session.email || tokenKey}`;
    const cached = this.modelCache.get(cacheKey);
    if (cached && Date.now() - cached.at < 5 * 60_000) return cached.models;

    const fallback = session.apiMode === 'direct' ? CHATGPT_DIRECT_MODELS : CHATGPT_WEB_MODELS;
    try {
      const url = session.apiMode === 'direct'
        ? `${OPENAI_RESOURCE}/models`
        : 'https://chatgpt.com/backend-api/codex/models?client_version=0.169.0';
      const res = await fetch(url, {
        headers: {
          Authorization: `Bearer ${session.access}`,
          ...(session.apiMode !== 'direct' ? { originator: 'codex_cli_rs' } : {}),
          ...(session.accountId ? { 'chatgpt-account-id': session.accountId } : {}),
        },
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) return fallback;
      const body = (await res.json()) as {
        models?: Array<{ slug?: string; id?: string; display_name?: string; visibility?: string; supported_in_api?: boolean }>;
        data?: Array<{ slug?: string; id?: string; display_name?: string; visibility?: string; supported_in_api?: boolean }>;
      };
      const raw = Array.isArray(body.models) ? body.models : Array.isArray(body.data) ? body.data : [];
      const list = raw
        .filter(m => {
          const id = (m.slug ?? m.id ?? '').trim();
          if (!id) return false;
          if ('visibility' in m && m.visibility && m.visibility !== 'list') return false;
          if ('supported_in_api' in m && m.supported_in_api === false) return false;
          return true;
        })
        .map(m => {
          const id = (m.slug ?? m.id)!.trim();
          return { id, label: (m.display_name || id).trim() };
        });
      const result = list.length ? list : fallback;
      this.modelCache.set(cacheKey, { models: result, at: Date.now() });
      return result;
    } catch {
      return fallback;
    }
  }

  async ensureFreshSession(
    session: ChatGPTWebSession,
    req: Request,
    res: Response,
  ): Promise<ChatGPTWebSession> {
    if (session.expires > Date.now() + 60_000) return session;
    if (!session.refresh) {
      throw new Error('ChatGPT session expired. Sign in again under Models.');
    }

    const isDirect = session.apiMode === 'direct' && Boolean(session.clientId);
    const tokenUrl = isDirect ? this.endpoints.directTokenUrl! : this.endpoints.oauthTokenUrl;
    const bodyParams = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: isDirect ? session.clientId! : CODEX_CLIENT_ID,
      refresh_token: session.refresh,
      ...(isDirect ? { resource: OPENAI_RESOURCE } : {}),
    });

    const tokenRes = await fetch(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: bodyParams,
      signal: AbortSignal.timeout(15_000),
    });
    if (!tokenRes.ok) {
      this.clearSessionCookie(req, res);
      throw new Error('ChatGPT session expired. Sign in again under Models.');
    }
    const tokens = (await tokenRes.json()) as {
      access_token?: string;
      refresh_token?: string;
      id_token?: string;
      expires_in?: number;
    };
    if (!tokens.access_token) {
      throw new Error('ChatGPT session refresh returned an incomplete response.');
    }
    const identity = extractIdentity(tokens.access_token, tokens.id_token);
    const refreshed: ChatGPTWebSession = {
      access: tokens.access_token,
      refresh: tokens.refresh_token ?? session.refresh,
      expires: Date.now() + (typeof tokens.expires_in === 'number' ? tokens.expires_in : 3600) * 1000,
      email: identity.email ?? session.email,
      accountId: identity.accountId ?? session.accountId,
      apiMode: session.apiMode ?? 'codex',
      clientId: session.clientId,
    };
    this.writeSessionCookie(req, res, refreshed);
    return refreshed;
  }
}
