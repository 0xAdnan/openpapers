import type { ResearchAnswer } from '../../shared/research.ts';

export interface AuthPublicConfig {
  mode?: 'direct' | 'gotrue' | 'none';
  enabled: boolean;
  googleEnabled?: boolean;
  googleDisabledReason?: string | null;
  authBaseUrl?: string | null;
  supabaseUrl: string | null;
  publishableKey: string | null;
  freeDailyLimit?: number;
}

function resolveAuthBase(config: AuthPublicConfig): string | null {
  if (config.authBaseUrl) return config.authBaseUrl.replace(/\/$/, '');
  if (config.supabaseUrl) return `${config.supabaseUrl.replace(/\/$/, '')}/auth/v1`;
  return null;
}

function authApiHeaders(config: AuthPublicConfig, extra: Record<string, string> = {}): Record<string, string> {
  return {
    ...(config.publishableKey ? { apikey: config.publishableKey } : {}),
    ...extra,
  };
}

export interface GoTrueUser {
  id: string;
  email?: string;
  name?: string;
  avatarUrl?: string;
}

export interface GoTrueSession {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  user: GoTrueUser;
}

export interface SavedResearchSession {
  sessionId: string;
  topicId: string;
  title: string;
  paperCount: number;
  themeCount: number;
  answers: ResearchAnswer[];
  createdAt: string;
  updatedAt: string;
}

export interface SavedSessionSummary {
  sessionId: string;
  topicId: string;
  title: string;
  paperCount: number;
  themeCount: number;
  answerCount: number;
  updatedAt: string;
}

export const AUTH_STORAGE_KEY = 'open-papers-gotrue-session';
const PKCE_VERIFIER_KEY = 'open-papers-gotrue-pkce-verifier';
const LEGACY_LOCAL_SESSIONS_KEY = 'open-papers-local-sessions-v1';
const GUEST_SESSIONS_KEY = 'open-papers-guest-sessions-v1';

export function purgeLegacyLocalSessions() {
  try {
    localStorage.removeItem(LEGACY_LOCAL_SESSIONS_KEY);
  } catch {
    // Ignore
  }
}

export function clearGuestSessions() {
  purgeLegacyLocalSessions();
  try {
    sessionStorage.removeItem(GUEST_SESSIONS_KEY);
  } catch {
    // Ignore
  }
}

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function createPkcePair(): Promise<{ verifier: string; challenge: string; method: 's256' | 'plain' }> {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const verifier = base64Url(bytes);
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    return { verifier, challenge: base64Url(new Uint8Array(digest)), method: 's256' };
  }
  return { verifier, challenge: verifier, method: 'plain' };
}

export function hasPendingPkceVerifier(): boolean {
  try {
    return Boolean(sessionStorage.getItem(PKCE_VERIFIER_KEY));
  } catch {
    return false;
  }
}

export function hasOAuthCallbackParams(search: string, hash: string): boolean {
  const sp = new URLSearchParams(search);
  const hp = new URLSearchParams(hash.replace(/^#/, ''));
  if (sp.has('ticket')) return true;
  if (hp.has('access_token') && hp.has('refresh_token')) return true;
  if (sp.has('code') && hasPendingPkceVerifier()) return true;
  if ((sp.has('error') && sp.has('error_description')) || (hp.has('error') && hp.has('error_description'))) return true;
  return false;
}

export async function fetchAuthConfig(): Promise<AuthPublicConfig> {
  try {
    const res = await fetch('/api/auth/config');
    if (!res.ok) return { enabled: false, supabaseUrl: null, publishableKey: null };
    return (await res.json()) as AuthPublicConfig;
  } catch {
    return { enabled: false, supabaseUrl: null, publishableKey: null };
  }
}

export function loadStoredAuth(): GoTrueSession | null {
  try {
    const raw = JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY) ?? 'null') as GoTrueSession | null;
    if (raw?.accessToken && raw?.user?.id) {
      if (typeof raw.expiresAt === 'number' && raw.expiresAt <= Date.now() && !raw.refreshToken) {
        localStorage.removeItem(AUTH_STORAGE_KEY);
        return null;
      }
      return raw;
    }
  } catch {
    // Ignore
  }
  return null;
}

export function saveStoredAuth(session: GoTrueSession | null) {
  try {
    const prev = localStorage.getItem(AUTH_STORAGE_KEY);
    if (session) localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(session));
    else localStorage.removeItem(AUTH_STORAGE_KEY);
    const prevUserId = (() => {
      try { return (JSON.parse(prev ?? 'null') as GoTrueSession | null)?.user?.id ?? null; } catch { return null; }
    })();
    if (prevUserId !== (session?.user?.id ?? null)) {
      clearGuestSessions();
    } else {
      purgeLegacyLocalSessions();
    }
  } catch {
    // Ignore
  }
}

function parseGoTrueTokenPayload(data: Record<string, unknown>): GoTrueSession | null {
  const accessToken = typeof data.access_token === 'string' ? data.access_token : '';
  const refreshToken = typeof data.refresh_token === 'string' ? data.refresh_token : '';
  const expiresIn = typeof data.expires_in === 'number' ? data.expires_in : 3600;
  const userObj = (data.user && typeof data.user === 'object' ? data.user : null) as Record<string, unknown> | null;
  const userId = typeof userObj?.id === 'string' ? userObj.id : '';
  if (!accessToken || !refreshToken || !userId) return null;
  const meta = (userObj?.user_metadata && typeof userObj.user_metadata === 'object'
    ? userObj.user_metadata
    : {}) as Record<string, unknown>;
  return {
    accessToken,
    refreshToken,
    expiresAt: Date.now() + expiresIn * 1000,
    user: {
      id: userId,
      email: typeof userObj?.email === 'string' ? userObj.email : undefined,
      name: typeof meta.full_name === 'string' ? meta.full_name : typeof meta.name === 'string' ? meta.name : undefined,
      avatarUrl: typeof meta.avatar_url === 'string' ? meta.avatar_url : typeof meta.picture === 'string' ? meta.picture : undefined,
    },
  };
}

const inflightCallbacks = new Map<string, Promise<GoTrueSession>>();

export async function startGoogleSignIn(config: AuthPublicConfig): Promise<void> {
  const canGoogle = config.googleEnabled ?? config.enabled;
  if (!canGoogle) {
    throw new Error(config.googleDisabledReason || 'Google sign-in is not configured on this server.');
  }
  if (config.mode === 'direct') {
    window.location.assign('/api/auth/google/start');
    return;
  }
  const base = resolveAuthBase(config);
  if (!base) {
    throw new Error(config.googleDisabledReason || 'Google sign-in is not configured on this server.');
  }
  const { verifier, challenge, method } = await createPkcePair();
  sessionStorage.setItem(PKCE_VERIFIER_KEY, verifier);
  const redirectTo = `${window.location.origin}/auth/callback`;
  const params = new URLSearchParams({
    provider: 'google',
    redirect_to: redirectTo,
    code_challenge: challenge,
    code_challenge_method: method,
  });
  window.location.assign(`${base}/authorize?${params}`);
}

export async function finishGoogleCallback(config: AuthPublicConfig, search: string, hash: string): Promise<GoTrueSession> {
  const key = `${search}|${hash}`;
  const existing = inflightCallbacks.get(key);
  if (existing) return existing;

  const task = finishGoogleCallbackOnce(config, search, hash);
  inflightCallbacks.set(key, task);
  try {
    return await task;
  } catch (err) {
    inflightCallbacks.delete(key);
    throw err;
  }
}

async function finishGoogleCallbackOnce(config: AuthPublicConfig, search: string, hash: string): Promise<GoTrueSession> {
  const params = new URLSearchParams(search);
  const hashParams = new URLSearchParams(hash.replace(/^#/, ''));
  const errDesc =
    params.get('error_description') ||
    params.get('error') ||
    hashParams.get('error_description') ||
    hashParams.get('error');
  if (errDesc) throw new Error(errDesc);

  // Direct self-hosted Google OAuth ticket exchange (/api/auth/exchange)
  const ticket = params.get('ticket');
  if (ticket) {
    const res = await fetch('/api/auth/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket }),
    });
    const body = (await res.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
      user?: GoTrueUser;
      error?: string;
    };
    if (!res.ok || !body.access_token || !body.user?.id) {
      const alreadySignedIn = loadStoredAuth();
      if (alreadySignedIn) return alreadySignedIn;
      throw new Error(body.error || 'Could not complete Google sign-in.');
    }
    const session: GoTrueSession = {
      accessToken: body.access_token,
      refreshToken: '',
      expiresAt: Date.now() + (body.expires_in ?? 7 * 24 * 3600) * 1000,
      user: body.user,
    };
    saveStoredAuth(session);
    return session;
  }

  const base = resolveAuthBase(config);
  if (!base) {
    throw new Error('Authentication is not configured.');
  }

  // Support both PKCE (?code=...) and implicit (#access_token=...) callbacks
  const code = params.get('code');
  if (code) {
    const verifier = sessionStorage.getItem(PKCE_VERIFIER_KEY) ?? '';
    if (!verifier) {
      const alreadySignedIn = loadStoredAuth();
      if (alreadySignedIn) return alreadySignedIn;
      throw new Error('Missing PKCE verification code. Please try signing in again.');
    }
    const res = await fetch(`${base}/token?grant_type=pkce`, {
      method: 'POST',
      headers: authApiHeaders(config, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ auth_code: code, code_verifier: verifier }),
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new Error(String(body.error_description || body.msg || body.error || 'Could not complete Google sign-in.'));
    }
    const session = parseGoTrueTokenPayload(body);
    if (!session) throw new Error('Incomplete sign-in session returned.');
    sessionStorage.removeItem(PKCE_VERIFIER_KEY);
    saveStoredAuth(session);
    return session;
  }

  const accessToken = hashParams.get('access_token');
  const refreshToken = hashParams.get('refresh_token');
  if (accessToken && refreshToken) {
    const userRes = await fetch(`${base}/user`, {
      headers: authApiHeaders(config, { Authorization: `Bearer ${accessToken}` }),
    });
    const user = (await userRes.json()) as Record<string, unknown>;
    const session = parseGoTrueTokenPayload({
      access_token: accessToken,
      refresh_token: refreshToken,
      expires_in: Number(hashParams.get('expires_in') || 3600),
      user,
    });
    if (!session) throw new Error('Could not read signed-in user profile.');
    sessionStorage.removeItem(PKCE_VERIFIER_KEY);
    saveStoredAuth(session);
    return session;
  }

  throw new Error('No sign-in code found in callback URL.');
}

export async function getValidAccessToken(config: AuthPublicConfig): Promise<string | null> {
  const current = loadStoredAuth();
  if (!current) return null;
  if (current.expiresAt > Date.now() + 60_000) return current.accessToken;
  if (!current.refreshToken) {
    saveStoredAuth(null);
    return null;
  }
  const base = resolveAuthBase(config);
  if (!config.enabled || !base) return null;

  try {
    const res = await fetch(`${base}/token?grant_type=refresh_token`, {
      method: 'POST',
      headers: authApiHeaders(config, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ refresh_token: current.refreshToken }),
    });
    if (!res.ok) {
      saveStoredAuth(null);
      return null;
    }
    const refreshed = parseGoTrueTokenPayload((await res.json()) as Record<string, unknown>);
    if (!refreshed) return null;
    saveStoredAuth(refreshed);
    return refreshed.accessToken;
  } catch {
    return null;
  }
}

export async function signOutGoTrue(config: AuthPublicConfig): Promise<void> {
  const current = loadStoredAuth();
  saveStoredAuth(null);
  clearGuestSessions();
  const base = resolveAuthBase(config);
  if (current && config.enabled && base) {
    await fetch(`${base}/logout`, {
      method: 'POST',
      headers: authApiHeaders(config, { Authorization: `Bearer ${current.accessToken}` }),
    }).catch(() => {});
  }
}

// ============================================================================
// Research Sessions (Ephemeral tab-scoped guest storage vs. synced account storage)
// Signed-in account sessions are NEVER written to browser storage, and signed-out
// guests NEVER inherit earlier sessions across visits or after sign-out.
// ============================================================================

function loadGuestSessions(): SavedResearchSession[] {
  purgeLegacyLocalSessions();
  try {
    const parsed = JSON.parse(sessionStorage.getItem(GUEST_SESSIONS_KEY) ?? '[]') as SavedResearchSession[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveGuestSession(session: SavedResearchSession) {
  purgeLegacyLocalSessions();
  try {
    const list = loadGuestSessions().filter(s => s.sessionId !== session.sessionId);
    list.unshift(session);
    sessionStorage.setItem(GUEST_SESSIONS_KEY, JSON.stringify(list.slice(0, 20)));
  } catch {
    // Ignore quota errors
  }
}

function deleteGuestSession(sessionId: string) {
  purgeLegacyLocalSessions();
  try {
    const list = loadGuestSessions().filter(s => s.sessionId !== sessionId);
    sessionStorage.setItem(GUEST_SESSIONS_KEY, JSON.stringify(list));
  } catch {
    // Ignore
  }
}

export async function listUserSessions(config: AuthPublicConfig): Promise<SavedSessionSummary[]> {
  purgeLegacyLocalSessions();
  const stored = loadStoredAuth();
  if (stored) {
    const token = await getValidAccessToken(config);
    if (!token) return [];
    try {
      const res = await fetch('/api/sessions', { headers: { Authorization: `Bearer ${token}` } });
      if (res.status === 401) {
        saveStoredAuth(null);
        return [];
      }
      if (res.ok) {
        const body = (await res.json()) as { sessions?: SavedSessionSummary[] };
        if (Array.isArray(body.sessions)) return body.sessions;
      }
    } catch {
      // Never fall back to guest/local sessions for a signed-in user
    }
    return [];
  }
  return loadGuestSessions().map(s => ({
    sessionId: s.sessionId,
    topicId: s.topicId,
    title: s.title,
    paperCount: s.paperCount,
    themeCount: s.themeCount,
    answerCount: s.answers.length,
    updatedAt: s.updatedAt,
  }));
}

export async function loadUserSession(config: AuthPublicConfig, sessionId: string): Promise<SavedResearchSession | null> {
  purgeLegacyLocalSessions();
  const stored = loadStoredAuth();
  if (stored) {
    const token = await getValidAccessToken(config);
    if (!token) return null;
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.status === 401) {
        saveStoredAuth(null);
        return null;
      }
      if (res.ok) return (await res.json()) as SavedResearchSession;
    } catch {
      // Never fall back to guest/local sessions for a signed-in user
    }
    return null;
  }
  return loadGuestSessions().find(s => s.sessionId === sessionId) ?? null;
}

export async function persistUserSession(config: AuthPublicConfig, session: SavedResearchSession): Promise<void> {
  purgeLegacyLocalSessions();
  const stored = loadStoredAuth();
  if (stored) {
    const token = await getValidAccessToken(config);
    if (!token) return;
    const res = await fetch(`/api/sessions/${encodeURIComponent(session.sessionId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(session),
    }).catch(() => null);
    if (res?.status === 401) saveStoredAuth(null);
    return;
  }
  saveGuestSession(session);
}

export async function removeUserSession(config: AuthPublicConfig, sessionId: string): Promise<void> {
  purgeLegacyLocalSessions();
  const stored = loadStoredAuth();
  if (stored) {
    const token = await getValidAccessToken(config);
    if (!token) return;
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    }).catch(() => null);
    if (res?.status === 401) saveStoredAuth(null);
    return;
  }
  deleteGuestSession(sessionId);
}
