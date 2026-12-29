import { createHash, createHmac, createPublicKey, randomBytes, timingSafeEqual, verify, type JsonWebKey } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import express, { type Request, type Response } from 'express';
import pg from 'pg';
import { z } from 'zod';
import { ResearchAnswerSchema } from '../shared/research.ts';
import { ApiError } from './service.ts';
import { isInside } from './paths.ts';

export interface VerifiedUser {
  id: string;
  email?: string;
}

export const ResearchSessionRecordSchema = z.object({
  sessionId: z.string().regex(/^[a-zA-Z0-9_-]{4,120}$/),
  topicId: z.string().regex(/^[a-z0-9-]{4,80}$/),
  title: z.string().trim().min(1).max(240),
  paperCount: z.number().int().min(0).default(0),
  themeCount: z.number().int().min(0).default(0),
  answers: z.array(ResearchAnswerSchema).max(60).default([]),
  createdAt: z.string().datetime({ offset: true }).optional(),
  updatedAt: z.string().datetime({ offset: true }).optional(),
});
export type ResearchSessionRecord = z.infer<typeof ResearchSessionRecordSchema>;

interface JwksCache {
  keys: Array<JsonWebKey & { kid?: string; alg?: string; use?: string }>;
  fetchedAt: number;
}

export interface AuthProviderSettings {
  googleEnabled: boolean;
  emailEnabled: boolean;
  reason: string | null;
  checkedAt: number;
}

export interface GoogleOAuthEndpoints {
  authorizeUrl: string;
  tokenUrl: string;
  userinfoUrl: string;
}

const DEFAULT_GOOGLE_ENDPOINTS: GoogleOAuthEndpoints = {
  authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  userinfoUrl: 'https://openidconnect.googleapis.com/v1/userinfo',
};

function deterministicGoogleUuid(googleSub: string): string {
  const hash = createHash('sha256').update(`openpapers:google:${googleSub}`).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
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

function resolveRequestOrigin(req: Request, configuredOrigin?: string): string {
  if (configuredOrigin) return configuredOrigin.replace(/\/$/, '');
  const rawHost = (req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
  const rawProto = (req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim().toLowerCase();
  const proto = rawProto === 'https' ? 'https' : 'http';
  if (!rawHost || !/^[a-zA-Z0-9.-]+(?::\d{1,5})?$/.test(rawHost)) {
    return 'http://localhost:5173';
  }
  return `${proto}://${rawHost}`;
}

export class GoTrueVerifier {
  private jwksCache: JwksCache | null = null;
  private settingsCache: AuthProviderSettings | null = null;
  private cachedJwtSecret: string | null = null;
  private readonly cacheDirectory?: string;
  private readonly isSelfHostedGoTrue: boolean;
  private readonly googleClientId: string;
  private readonly googleClientSecret: string;
  readonly publicOrigin: string;
  readonly googleEndpoints: GoogleOAuthEndpoints;
  private readonly authPublicUrl: string;
  private readonly authInternalUrl: string;
  private readonly publishableKey: string;
  private readonly configuredJwtSecret: string;
  private readonly jwksUrl: string;

  constructor(
    env: NodeJS.ProcessEnv = process.env,
    options: { cacheDirectory?: string; googleEndpoints?: GoogleOAuthEndpoints } = {},
  ) {
    this.cacheDirectory = options.cacheDirectory;
    this.googleClientId = (env.GOOGLE_CLIENT_ID ?? '').trim();
    this.googleClientSecret = (env.GOOGLE_CLIENT_SECRET ?? '').trim();
    this.publicOrigin = (env.PUBLIC_ORIGIN ?? '').trim().replace(/\/$/, '');
    this.googleEndpoints = options.googleEndpoints ?? DEFAULT_GOOGLE_ENDPOINTS;

    // Self-hosted GoTrue is only used if GOTRUE_PUBLIC_URL is explicitly configured.
    // We intentionally do NOT fall back to hosted Supabase Cloud.
    this.isSelfHostedGoTrue = Boolean(env.GOTRUE_PUBLIC_URL?.trim());
    this.authPublicUrl = (env.GOTRUE_PUBLIC_URL ?? '').trim().replace(/\/$/, '');
    this.authInternalUrl = (env.GOTRUE_INTERNAL_URL ?? '').trim().replace(/\/$/, '');
    this.publishableKey = (env.SUPABASE_PUBLISHABLE_KEY ?? env.SUPABASE_ANON_KEY ?? '').trim();
    this.configuredJwtSecret = (env.AUTH_JWT_SECRET ?? env.GOTRUE_JWT_SECRET ?? '').trim();
    this.jwksUrl = (this.authInternalUrl ? `${this.authInternalUrl}/.well-known/jwks.json` : '').trim();
  }

  get directGoogleConfigured(): boolean {
    return Boolean(this.googleClientId && this.googleClientSecret);
  }

  get googleOAuthClient(): { clientId: string; clientSecret: string } | null {
    if (!this.directGoogleConfigured) return null;
    return { clientId: this.googleClientId, clientSecret: this.googleClientSecret };
  }

  getJwtSecret(): string {
    if (this.configuredJwtSecret) return this.configuredJwtSecret;
    if (this.cachedJwtSecret) return this.cachedJwtSecret;
    if (this.cacheDirectory) {
      const dir = resolve(join(this.cacheDirectory, 'user-sessions'));
      const file = join(dir, 'jwt-secret.key');
      try {
        const existing = readFileSync(file, 'utf8').trim();
        if (existing.length >= 32) {
          this.cachedJwtSecret = existing;
          return existing;
        }
      } catch {
        // Generate below
      }
      const generated = randomBytes(32).toString('hex');
      try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(file, `${generated}\n`, { mode: 0o600 });
      } catch {
        // Fall back to in-memory secret
      }
      this.cachedJwtSecret = generated;
      return generated;
    }
    this.cachedJwtSecret = randomBytes(32).toString('hex');
    return this.cachedJwtSecret;
  }

  signSessionToken(user: { id: string; email?: string; name?: string; avatarUrl?: string }, ttlSeconds = 7 * 24 * 3600): {
    accessToken: string;
    expiresIn: number;
  } {
    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({
      sub: user.id,
      email: user.email,
      name: user.name,
      picture: user.avatarUrl,
      iss: 'openpapers',
      iat: now,
      exp: now + ttlSeconds,
    })).toString('base64url');
    const sig = createHmac('sha256', this.getJwtSecret()).update(`${header}.${payload}`).digest('base64url');
    return { accessToken: `${header}.${payload}.${sig}`, expiresIn: ttlSeconds };
  }

  publicConfig() {
    if (this.directGoogleConfigured) {
      return {
        mode: 'direct' as const,
        enabled: true,
        googleEnabled: true,
        googleDisabledReason: null,
        authBaseUrl: null,
        supabaseUrl: null,
        publishableKey: null,
      };
    }
    if (this.isSelfHostedGoTrue && this.authPublicUrl) {
      return {
        mode: 'gotrue' as const,
        enabled: true,
        googleEnabled: true,
        googleDisabledReason: null,
        authBaseUrl: this.authPublicUrl,
        supabaseUrl: null,
        publishableKey: this.publishableKey || null,
      };
    }
    return {
      mode: 'none' as const,
      enabled: false,
      googleEnabled: false,
      googleDisabledReason: 'Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env (or .env.docker) to enable Google sign-in.',
      authBaseUrl: null,
      supabaseUrl: null,
      publishableKey: null,
    };
  }

  /** Probes self-hosted GoTrue /settings when in GoTrue mode; direct Google OAuth needs no probe. */
  async resolvePublicConfig() {
    const base = this.publicConfig();
    if (base.mode !== 'gotrue' || !this.authInternalUrl) return base;

    const now = Date.now();
    const cacheTtl = this.settingsCache?.googleEnabled ? 60_000 : 15_000;
    if (this.settingsCache && now - this.settingsCache.checkedAt < cacheTtl) {
      return {
        ...base,
        enabled: this.settingsCache.googleEnabled,
        googleEnabled: this.settingsCache.googleEnabled,
        googleDisabledReason: this.settingsCache.reason,
      };
    }

    try {
      const res = await fetch(`${this.authInternalUrl}/settings`, {
        headers: this.publishableKey ? { apikey: this.publishableKey } : undefined,
        signal: AbortSignal.timeout(4_000),
      });
      if (!res.ok) {
        this.settingsCache = {
          googleEnabled: false,
          emailEnabled: false,
          reason: `Auth service returned HTTP ${res.status}.`,
          checkedAt: now,
        };
      } else {
        const body = (await res.json()) as { external?: { google?: boolean; email?: boolean } };
        const googleEnabled = body.external?.google === true;
        const emailEnabled = body.external?.email === true;
        this.settingsCache = {
          googleEnabled,
          emailEnabled,
          reason: googleEnabled
            ? null
            : 'Google sign-in is disabled in GoTrue. Set GOOGLE_OAUTH_ENABLED=true with GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.',
          checkedAt: now,
        };
      }
    } catch {
      this.settingsCache = {
        googleEnabled: false,
        emailEnabled: false,
        reason: 'Could not reach the auth service to verify Google sign-in.',
        checkedAt: now,
      };
    }

    return {
      ...base,
      enabled: this.settingsCache.googleEnabled,
      googleEnabled: this.settingsCache.googleEnabled,
      googleDisabledReason: this.settingsCache.reason,
    };
  }

  private async loadJwks(): Promise<JwksCache['keys']> {
    if (this.jwksCache && Date.now() - this.jwksCache.fetchedAt < 10 * 60_000) {
      return this.jwksCache.keys;
    }
    if (!this.jwksUrl) throw new ApiError(503, 'Authentication JWKS URL is not configured.');
    const res = await fetch(this.jwksUrl, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new ApiError(503, 'Could not fetch authentication signing keys.');
    const body = (await res.json()) as { keys?: JwksCache['keys'] };
    const keys = Array.isArray(body.keys) ? body.keys : [];
    this.jwksCache = { keys, fetchedAt: Date.now() };
    return keys;
  }

  async verifyBearer(authHeader: string | undefined): Promise<VerifiedUser | null> {
    if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
    const token = authHeader.slice(7).trim();
    const parts = token.split('.');
    if (parts.length !== 3) return null;

    try {
      const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as { alg?: string; kid?: string };
      const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, unknown>;
      const now = Date.now() / 1000;
      if (typeof claims.exp !== 'number' || claims.exp <= now) return null;
      if (typeof claims.sub !== 'string' || !/^[0-9a-f-]{36}$/i.test(claims.sub)) return null;

      // HS256 verification (direct Open Papers JWT or self-hosted GoTrue JWT — zero external calls)
      if (header.alg === 'HS256') {
        const secret = this.directGoogleConfigured || this.configuredJwtSecret ? this.getJwtSecret() : '';
        if (!secret) return null;
        const expected = createHmac('sha256', secret).update(`${parts[0]}.${parts[1]}`).digest();
        const actual = Buffer.from(parts[2], 'base64url');
        if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
        return { id: claims.sub, email: typeof claims.email === 'string' ? claims.email : undefined };
      }

      // Asymmetric JWT verification against GoTrue JWKS (ES256 / RS256)
      if (header.alg === 'ES256' || header.alg === 'RS256') {
        const keys = await this.loadJwks();
        const jwk = keys.find(k => (!header.kid || k.kid === header.kid) && (!k.use || k.use === 'sig'));
        if (!jwk) return null;
        const pubKey = createPublicKey({ key: jwk, format: 'jwk' });
        const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`);
        const sig = Buffer.from(parts[2], 'base64url');
        const ok = header.alg === 'ES256'
          ? verify('sha256', signingInput, { key: pubKey, dsaEncoding: 'ieee-p1363' }, sig)
          : verify('RSA-SHA256', signingInput, pubKey, sig);
        if (!ok) return null;
        return { id: claims.sub, email: typeof claims.email === 'string' ? claims.email : undefined };
      }

      // Fallback: validate token directly against GoTrue /user
      if (this.authInternalUrl) {
        const res = await fetch(`${this.authInternalUrl}/user`, {
          headers: {
            ...(this.publishableKey ? { apikey: this.publishableKey } : {}),
            Authorization: `Bearer ${token}`,
          },
          signal: AbortSignal.timeout(8_000),
        });
        if (!res.ok) return null;
        const user = (await res.json()) as { id?: string; email?: string };
        if (typeof user.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(user.id)) return null;
        return { id: user.id, email: typeof user.email === 'string' ? user.email : undefined };
      }
      return null;
    } catch {
      return null;
    }
  }
}

export class ResearchSessionStore {
  private readonly fileDir: string;
  private readonly databaseUrl?: string;
  private pool: pg.Pool | null = null;
  private pgAvailable: boolean | null = null;
  private pgCompositePk = false;
  private readonly fileLocks = new Map<string, Promise<unknown>>();

  constructor(cacheDirectory: string, databaseUrl?: string) {
    this.fileDir = resolve(join(cacheDirectory, 'user-sessions'));
    this.databaseUrl = databaseUrl?.trim() || undefined;
  }

  private async canUsePg(): Promise<boolean> {
    if (!this.databaseUrl) return false;
    if (this.pgAvailable !== null) return this.pgAvailable;
    try {
      if (!this.pool) {
        this.pool = new pg.Pool({
          connectionString: this.databaseUrl,
          max: 4,
          idleTimeoutMillis: 15_000,
          connectionTimeoutMillis: 4_000,
        });
        this.pool.on('error', () => {});
      }
      await this.pool.query('SELECT 1 FROM openpapers.research_sessions LIMIT 1');
      const pkRes = await this.pool.query(
        `SELECT array_agg(a.attname ORDER BY u.ord) AS cols
         FROM pg_index i
         JOIN unnest(i.indkey) WITH ORDINALITY AS u(attnum, ord) ON true
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = u.attnum
         WHERE i.indrelid = 'openpapers.research_sessions'::regclass AND i.indisprimary`,
      ).catch(() => null);
      const cols = Array.isArray(pkRes?.rows?.[0]?.cols) ? (pkRes.rows[0].cols as string[]) : [];
      this.pgCompositePk = cols.includes('user_id') && cols.includes('session_id');
      this.pgAvailable = true;
    } catch {
      this.pgAvailable = false;
    }
    return this.pgAvailable;
  }

  private userFile(userId: string): string {
    const safe = userId.replace(/[^a-zA-Z0-9_-]/g, '');
    if (safe.length < 8) throw new ApiError(400, 'Invalid user identifier.');
    const target = resolve(join(this.fileDir, `${safe}.json`));
    if (!isInside(this.fileDir, target)) throw new ApiError(400, 'Invalid user identifier.');
    return target;
  }

  private serializeUserFile<T>(userId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.fileLocks.get(userId) ?? Promise.resolve();
    const run = prev.then(task, task);
    const tail = run.finally(() => {
      if (this.fileLocks.get(userId) === tail) this.fileLocks.delete(userId);
    });
    this.fileLocks.set(userId, tail);
    return run;
  }

  private async readFileSessions(userId: string): Promise<ResearchSessionRecord[]> {
    try {
      const raw = JSON.parse(await readFile(this.userFile(userId), 'utf8')) as unknown[];
      if (!Array.isArray(raw)) return [];
      return raw.flatMap(item => {
        const parsed = ResearchSessionRecordSchema.safeParse(item);
        return parsed.success ? [parsed.data] : [];
      });
    } catch {
      return [];
    }
  }

  private async writeFileSessions(userId: string, sessions: ResearchSessionRecord[]): Promise<void> {
    await mkdir(this.fileDir, { recursive: true, mode: 0o700 });
    const target = this.userFile(userId);
    const tmp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(sessions.slice(0, 60), null, 2), { mode: 0o600 });
      await rename(tmp, target);
    } catch (err) {
      await unlink(tmp).catch(() => {});
      throw err;
    }
  }

  async list(userId: string): Promise<Array<Omit<ResearchSessionRecord, 'answers'> & { answerCount: number }>> {
    if (await this.canUsePg()) {
      const res = await this.pool!.query(
        `SELECT session_id, topic_id, title, paper_count, theme_count, jsonb_array_length(answers) AS answer_count, created_at, updated_at
         FROM openpapers.research_sessions
         WHERE user_id = $1
         ORDER BY updated_at DESC
         LIMIT 50`,
        [userId],
      );
      return res.rows.map(r => ({
        sessionId: String(r.session_id),
        topicId: String(r.topic_id),
        title: String(r.title),
        paperCount: Number(r.paper_count ?? 0),
        themeCount: Number(r.theme_count ?? 0),
        answerCount: Number(r.answer_count ?? 0),
        createdAt: new Date(r.created_at).toISOString(),
        updatedAt: new Date(r.updated_at).toISOString(),
      }));
    }
    const items = await this.readFileSessions(userId);
    return items
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
      .map(({ answers, ...rest }) => ({ ...rest, answerCount: answers.length }));
  }

  async get(userId: string, sessionId: string): Promise<ResearchSessionRecord | null> {
    if (await this.canUsePg()) {
      const res = await this.pool!.query(
        `SELECT session_id, topic_id, title, paper_count, theme_count, answers, created_at, updated_at
         FROM openpapers.research_sessions
         WHERE user_id = $1 AND session_id = $2`,
        [userId, sessionId],
      );
      const r = res.rows[0];
      if (!r) return null;
      return ResearchSessionRecordSchema.parse({
        sessionId: String(r.session_id),
        topicId: String(r.topic_id),
        title: String(r.title),
        paperCount: Number(r.paper_count ?? 0),
        themeCount: Number(r.theme_count ?? 0),
        answers: r.answers ?? [],
        createdAt: new Date(r.created_at).toISOString(),
        updatedAt: new Date(r.updated_at).toISOString(),
      });
    }
    const items = await this.readFileSessions(userId);
    return items.find(s => s.sessionId === sessionId) ?? null;
  }

  async upsert(userId: string, record: ResearchSessionRecord): Promise<ResearchSessionRecord> {
    const now = new Date().toISOString();
    const next: ResearchSessionRecord = {
      ...record,
      createdAt: record.createdAt ?? now,
      updatedAt: now,
    };

    if (await this.canUsePg()) {
      if (this.pgCompositePk) {
        await this.pool!.query(
          `INSERT INTO openpapers.research_sessions (session_id, user_id, topic_id, title, paper_count, theme_count, answers, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)
           ON CONFLICT (user_id, session_id) DO UPDATE SET
             topic_id = EXCLUDED.topic_id,
             title = EXCLUDED.title,
             paper_count = EXCLUDED.paper_count,
             theme_count = EXCLUDED.theme_count,
             answers = EXCLUDED.answers,
             updated_at = EXCLUDED.updated_at`,
          [next.sessionId, userId, next.topicId, next.title, next.paperCount, next.themeCount, JSON.stringify(next.answers), next.createdAt, next.updatedAt],
        );
      } else {
        const res = await this.pool!.query(
          `INSERT INTO openpapers.research_sessions (session_id, user_id, topic_id, title, paper_count, theme_count, answers, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)
           ON CONFLICT (session_id) DO UPDATE SET
             topic_id = EXCLUDED.topic_id,
             title = EXCLUDED.title,
             paper_count = EXCLUDED.paper_count,
             theme_count = EXCLUDED.theme_count,
             answers = EXCLUDED.answers,
             updated_at = EXCLUDED.updated_at
           WHERE openpapers.research_sessions.user_id = $2
           RETURNING session_id`,
          [next.sessionId, userId, next.topicId, next.title, next.paperCount, next.themeCount, JSON.stringify(next.answers), next.createdAt, next.updatedAt],
        );
        if (!res.rows.length) {
          throw new ApiError(409, 'Session ID belongs to another account.');
        }
      }
      return next;
    }

    return this.serializeUserFile(userId, async () => {
      const items = await this.readFileSessions(userId);
      const filtered = items.filter(s => s.sessionId !== next.sessionId);
      filtered.unshift(next);
      await this.writeFileSessions(userId, filtered);
      return next;
    });
  }

  async remove(userId: string, sessionId: string): Promise<void> {
    if (await this.canUsePg()) {
      await this.pool!.query(
        'DELETE FROM openpapers.research_sessions WHERE user_id = $1 AND session_id = $2',
        [userId, sessionId],
      );
      return;
    }
    await this.serializeUserFile(userId, async () => {
      const items = await this.readFileSessions(userId);
      await this.writeFileSessions(userId, items.filter(s => s.sessionId !== sessionId));
    });
  }
}

export interface QuotaStatus {
  limit: number;
  used: number;
  remaining: number;
  resetDate: string;
}

export class DailyQuotaStore {
  private readonly filePath: string;
  private readonly databaseUrl?: string;
  private pool: pg.Pool | null = null;
  private pgAvailable: boolean | null = null;
  readonly perUserLimit: number;
  readonly globalLimit: number;

  constructor(cacheDirectory: string, databaseUrl?: string, env: NodeJS.ProcessEnv = process.env) {
    this.filePath = resolve(join(cacheDirectory, 'user-sessions', 'quota-v1.json'));
    this.databaseUrl = databaseUrl?.trim() || undefined;
    const rawPerUser = env.FREE_DAILY_MESSAGES !== undefined ? Number(env.FREE_DAILY_MESSAGES) : 0;
    const rawGlobal = env.FREE_GLOBAL_DAILY_MESSAGES !== undefined ? Number(env.FREE_GLOBAL_DAILY_MESSAGES) : 0;
    this.perUserLimit = Number.isFinite(rawPerUser) && rawPerUser <= 0 ? 0 : Math.max(1, Math.min(1000, rawPerUser || 50));
    this.globalLimit = Number.isFinite(rawGlobal) && rawGlobal <= 0 ? 0 : Math.max(10, Math.min(50_000, rawGlobal || 1000));
  }

  private today(): string {
    return new Date().toISOString().slice(0, 10);
  }

  private async canUsePg(): Promise<boolean> {
    if (!this.databaseUrl) return false;
    if (this.pgAvailable !== null) return this.pgAvailable;
    try {
      if (!this.pool) {
        this.pool = new pg.Pool({
          connectionString: this.databaseUrl,
          max: 2,
          idleTimeoutMillis: 15_000,
          connectionTimeoutMillis: 4_000,
        });
        this.pool.on('error', () => {});
      }
      await this.pool.query('SELECT 1 FROM openpapers.user_daily_usage LIMIT 1');
      this.pgAvailable = true;
    } catch {
      this.pgAvailable = false;
    }
    return this.pgAvailable;
  }

  private async readFileStore(): Promise<Record<string, Record<string, number>>> {
    try {
      const raw = JSON.parse(await readFile(this.filePath, 'utf8')) as Record<string, Record<string, number>>;
      return raw && typeof raw === 'object' ? raw : {};
    } catch {
      return {};
    }
  }

  private async writeFileStore(data: Record<string, Record<string, number>>): Promise<void> {
    await mkdir(join(this.filePath, '..'), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(data), { mode: 0o600 });
  }

  async status(userId: string): Promise<QuotaStatus> {
    const day = this.today();
    let used = 0;
    if (await this.canUsePg()) {
      const res = await this.pool!.query(
        'SELECT used_count FROM openpapers.user_daily_usage WHERE user_id = $1 AND usage_date = $2',
        [userId, day],
      );
      used = Number(res.rows[0]?.used_count ?? 0);
    } else {
      const store = await this.readFileStore();
      used = Number(store[day]?.[userId] ?? 0);
    }
    return {
      limit: this.perUserLimit,
      used,
      remaining: Math.max(0, this.perUserLimit - used),
      resetDate: day,
    };
  }

  async consume(userId: string): Promise<{ allowed: boolean; status: QuotaStatus; reason?: 'user_limit' | 'global_limit' }> {
    const day = this.today();
    if (this.perUserLimit === 0 && this.globalLimit === 0) {
      return {
        allowed: true,
        status: { limit: 0, used: 0, remaining: 0, resetDate: day },
      };
    }
    if (await this.canUsePg()) {
      if (this.globalLimit > 0) {
        const globalRes = await this.pool!.query(
          'SELECT COALESCE(SUM(used_count), 0) AS total FROM openpapers.user_daily_usage WHERE usage_date = $1',
          [day],
        );
        if (Number(globalRes.rows[0]?.total ?? 0) >= this.globalLimit) {
          return { allowed: false, status: await this.status(userId), reason: 'global_limit' };
        }
      }
      const res = this.perUserLimit > 0
        ? await this.pool!.query(
          `INSERT INTO openpapers.user_daily_usage (user_id, usage_date, used_count, updated_at)
           VALUES ($1, $2, 1, now())
           ON CONFLICT (user_id, usage_date) DO UPDATE
           SET used_count = openpapers.user_daily_usage.used_count + 1, updated_at = now()
           WHERE openpapers.user_daily_usage.used_count < $3
           RETURNING used_count`,
          [userId, day, this.perUserLimit],
        )
        : await this.pool!.query(
          `INSERT INTO openpapers.user_daily_usage (user_id, usage_date, used_count, updated_at)
           VALUES ($1, $2, 1, now())
           ON CONFLICT (user_id, usage_date) DO UPDATE
           SET used_count = openpapers.user_daily_usage.used_count + 1, updated_at = now()
           RETURNING used_count`,
          [userId, day],
        );
      if (!res.rows.length) {
        return { allowed: false, status: await this.status(userId), reason: 'user_limit' };
      }
      const used = Number(res.rows[0].used_count);
      return {
        allowed: true,
        status: { limit: this.perUserLimit, used, remaining: this.perUserLimit > 0 ? Math.max(0, this.perUserLimit - used) : 0, resetDate: day },
      };
    }

    const store = await this.readFileStore();
    const todayMap = store[day] ?? {};
    const total = Object.values(todayMap).reduce((a, b) => a + b, 0);
    const current = todayMap[userId] ?? 0;
    if (this.globalLimit > 0 && total >= this.globalLimit) {
      return {
        allowed: false,
        status: { limit: this.perUserLimit, used: current, remaining: this.perUserLimit > 0 ? Math.max(0, this.perUserLimit - current) : 0, resetDate: day },
        reason: 'global_limit',
      };
    }
    if (this.perUserLimit > 0 && current >= this.perUserLimit) {
      return {
        allowed: false,
        status: { limit: this.perUserLimit, used: current, remaining: 0, resetDate: day },
        reason: 'user_limit',
      };
    }
    const nextUsed = current + 1;
    // Keep only last 3 days in local JSON
    const trimmed: Record<string, Record<string, number>> = {};
    for (const k of Object.keys(store).sort().slice(-2)) trimmed[k] = store[k];
    trimmed[day] = { ...todayMap, [userId]: nextUsed };
    await this.writeFileStore(trimmed);
    return {
      allowed: true,
      status: { limit: this.perUserLimit, used: nextUsed, remaining: Math.max(0, this.perUserLimit - nextUsed), resetDate: day },
    };
  }
}

export function createSessionRouter(verifier: GoTrueVerifier, store: ResearchSessionStore, quota?: DailyQuotaStore) {
  const router = express.Router();

  const wrap = (handler: (req: Request, res: Response) => Promise<void>) =>
    async (req: Request, res: Response, next: express.NextFunction) => {
      try {
        await handler(req, res);
      } catch (err) {
        next(err);
      } finally {
        res.locals.release?.();
      }
    };

  const OAUTH_COOKIE = 'op_google_oauth';
  interface DirectSessionPayload {
    access_token: string;
    expires_in: number;
    user: { id: string; email?: string; name?: string; avatarUrl?: string };
  }
  const tickets = new Map<string, { payload: DirectSessionPayload; expiresAt: number }>();

  const pruneTickets = () => {
    const now = Date.now();
    for (const [k, v] of tickets) {
      if (v.expiresAt <= now) tickets.delete(k);
    }
    if (tickets.size > 500) {
      const excess = tickets.size - 500;
      let removed = 0;
      for (const k of tickets.keys()) {
        tickets.delete(k);
        if (++removed >= excess) break;
      }
    }
  };

  router.get('/auth/config', wrap(async (_req, res) => {
    const config = await verifier.resolvePublicConfig();
    if (!res.writableEnded) {
      res.json({
        ...config,
        freeDailyLimit: quota?.perUserLimit ?? 0,
      });
    }
  }));

  router.get('/auth/google/start', wrap(async (req, res) => {
    const client = verifier.googleOAuthClient;
    if (!client) {
      throw new ApiError(503, 'Google sign-in is not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.');
    }
    const origin = resolveRequestOrigin(req, verifier.publicOrigin || undefined);
    const redirectUri = `${origin}/api/auth/google/callback`;
    const state = randomBytes(24).toString('base64url');
    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');

    const cookieData = Buffer.from(JSON.stringify({
      state,
      verifier: codeVerifier,
      origin,
      exp: Date.now() + 10 * 60_000,
    })).toString('base64url');
    const sig = createHmac('sha256', verifier.getJwtSecret()).update(`oauth-state:${cookieData}`).digest('base64url');
    const secureFlag = origin.startsWith('https://') ? '; Secure' : '';
    res.setHeader(
      'Set-Cookie',
      `${OAUTH_COOKIE}=${encodeURIComponent(`${cookieData}.${sig}`)}; HttpOnly; SameSite=Lax; Path=/api/auth; Max-Age=600${secureFlag}`,
    );

    const params = new URLSearchParams({
      client_id: client.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      prompt: 'select_account',
    });
    res.redirect(302, `${verifier.googleEndpoints.authorizeUrl}?${params}`);
  }));

  router.get('/auth/google/callback', wrap(async (req, res) => {
    const client = verifier.googleOAuthClient;
    const fallbackOrigin = resolveRequestOrigin(req, verifier.publicOrigin || undefined);
    const clearCookie = (origin: string) => {
      const secureFlag = origin.startsWith('https://') ? '; Secure' : '';
      res.setHeader('Set-Cookie', `${OAUTH_COOKIE}=; HttpOnly; SameSite=Lax; Path=/api/auth; Max-Age=0${secureFlag}`);
    };
    const redirectError = (origin: string, message: string) => {
      clearCookie(origin);
      res.redirect(302, `${origin}/auth/callback?error=${encodeURIComponent(message)}`);
    };

    if (!client) {
      redirectError(fallbackOrigin, 'Google sign-in is not configured on this server.');
      return;
    }

    const oauthErr = typeof req.query.error === 'string' ? req.query.error : '';
    const oauthErrDesc = typeof req.query.error_description === 'string' ? req.query.error_description : '';
    if (oauthErr) {
      redirectError(fallbackOrigin, oauthErrDesc || oauthErr);
      return;
    }

    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const rawCookie = readCookie(req, OAUTH_COOKIE);
    if (!code || !state || !rawCookie) {
      redirectError(fallbackOrigin, 'Sign-in session expired. Please try signing in again.');
      return;
    }

    const dotIdx = rawCookie.indexOf('.');
    if (dotIdx <= 0) {
      redirectError(fallbackOrigin, 'Invalid sign-in state. Please try again.');
      return;
    }
    const cookieData = rawCookie.slice(0, dotIdx);
    const cookieSig = rawCookie.slice(dotIdx + 1);
    const expectedSig = createHmac('sha256', verifier.getJwtSecret()).update(`oauth-state:${cookieData}`).digest();
    const actualSig = Buffer.from(cookieSig, 'base64url');
    if (expectedSig.length !== actualSig.length || !timingSafeEqual(expectedSig, actualSig)) {
      redirectError(fallbackOrigin, 'Invalid sign-in state signature. Please try again.');
      return;
    }

    let parsedState: { state?: string; verifier?: string; origin?: string; exp?: number };
    try {
      parsedState = JSON.parse(Buffer.from(cookieData, 'base64url').toString('utf8'));
    } catch {
      redirectError(fallbackOrigin, 'Corrupt sign-in state. Please try again.');
      return;
    }

    const origin = typeof parsedState.origin === 'string' && /^https?:\/\/[a-zA-Z0-9.-]+(?::\d{1,5})?$/.test(parsedState.origin)
      ? parsedState.origin
      : fallbackOrigin;
    clearCookie(origin);

    if (
      typeof parsedState.exp !== 'number' ||
      parsedState.exp < Date.now() ||
      typeof parsedState.state !== 'string' ||
      typeof parsedState.verifier !== 'string'
    ) {
      redirectError(origin, 'Sign-in session expired. Please try again.');
      return;
    }

    const expectedStateBuf = Buffer.from(parsedState.state);
    const actualStateBuf = Buffer.from(state);
    if (expectedStateBuf.length !== actualStateBuf.length || !timingSafeEqual(expectedStateBuf, actualStateBuf)) {
      redirectError(origin, 'Sign-in state mismatch. Please try again.');
      return;
    }

    const redirectUri = `${origin}/api/auth/google/callback`;
    const tokenRes = await fetch(verifier.googleEndpoints.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: client.clientId,
        client_secret: client.clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
        code_verifier: parsedState.verifier,
      }),
      signal: AbortSignal.timeout(12_000),
    });
    const tokenBody = (await tokenRes.json().catch(() => ({}))) as {
      access_token?: string;
      error?: string;
      error_description?: string;
    };
    if (!tokenRes.ok || !tokenBody.access_token) {
      redirectError(origin, tokenBody.error_description || tokenBody.error || 'Could not exchange Google authorization code.');
      return;
    }

    const userRes = await fetch(verifier.googleEndpoints.userinfoUrl, {
      headers: { Authorization: `Bearer ${tokenBody.access_token}` },
      signal: AbortSignal.timeout(10_000),
    });
    const profile = (await userRes.json().catch(() => ({}))) as {
      sub?: string;
      email?: string;
      name?: string;
      picture?: string;
    };
    if (!userRes.ok || typeof profile.sub !== 'string' || !profile.sub) {
      redirectError(origin, 'Could not fetch Google account profile.');
      return;
    }

    const user = {
      id: deterministicGoogleUuid(profile.sub),
      email: typeof profile.email === 'string' ? profile.email : undefined,
      name: typeof profile.name === 'string' ? profile.name : undefined,
      avatarUrl: typeof profile.picture === 'string' ? profile.picture : undefined,
    };
    const { accessToken, expiresIn } = verifier.signSessionToken(user);

    pruneTickets();
    const ticket = randomBytes(24).toString('base64url');
    tickets.set(ticket, {
      payload: { access_token: accessToken, expires_in: expiresIn, user },
      expiresAt: Date.now() + 90_000,
    });
    res.redirect(302, `${origin}/auth/callback?ticket=${encodeURIComponent(ticket)}`);
  }));

  router.post('/auth/exchange', express.json({ limit: '8kb' }), wrap(async (req, res) => {
    const ticket = typeof req.body?.ticket === 'string' ? req.body.ticket.trim() : '';
    if (!ticket) throw new ApiError(400, 'Missing sign-in ticket.');
    const entry = tickets.get(ticket);
    tickets.delete(ticket);
    if (!entry || entry.expiresAt < Date.now()) {
      throw new ApiError(401, 'Sign-in ticket expired. Please sign in again.');
    }
    if (!res.writableEnded) res.json(entry.payload);
  }));

  router.get('/auth/me', wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store, private');
    res.set('Vary', 'Authorization');
    const user = await verifier.verifyBearer(req.get('authorization'));
    if (!user) throw new ApiError(401, 'Not signed in.');
    if (!res.writableEnded) res.json({ user });
  }));

  router.get('/quota', wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store, private');
    res.set('Vary', 'Authorization');
    const user = await verifier.verifyBearer(req.get('authorization'));
    if (!user || !quota) {
      if (!res.writableEnded) res.json({ signedIn: false, limit: quota?.perUserLimit ?? 10, used: 0, remaining: 0 });
      return;
    }
    const status = await quota.status(user.id);
    if (!res.writableEnded) res.json({ signedIn: true, ...status });
  }));

  router.get('/sessions', wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store, private');
    res.set('Vary', 'Authorization');
    const user = await verifier.verifyBearer(req.get('authorization'));
    if (!user) throw new ApiError(401, 'Sign in to access synced research sessions.');
    const sessions = await store.list(user.id);
    if (!res.writableEnded) res.json({ sessions });
  }));

  router.get('/sessions/:sessionId', wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store, private');
    res.set('Vary', 'Authorization');
    const user = await verifier.verifyBearer(req.get('authorization'));
    if (!user) throw new ApiError(401, 'Sign in to access synced research sessions.');
    const sid = String(req.params.sessionId ?? '');
    if (!/^[a-zA-Z0-9_-]{4,120}$/.test(sid)) throw new ApiError(400, 'Invalid session ID.');
    const session = await store.get(user.id, sid);
    if (!session) throw new ApiError(404, 'Session not found.');
    if (!res.writableEnded) res.json(session);
  }));

  router.put('/sessions/:sessionId', express.json({ limit: '512kb' }), wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store, private');
    res.set('Vary', 'Authorization');
    const user = await verifier.verifyBearer(req.get('authorization'));
    if (!user) throw new ApiError(401, 'Sign in to save research sessions.');
    const sid = String(req.params.sessionId ?? '');
    const parsed = ResearchSessionRecordSchema.safeParse({ ...req.body, sessionId: sid });
    if (!parsed.success) throw new ApiError(400, 'Invalid session payload.');
    const saved = await store.upsert(user.id, parsed.data);
    if (!res.writableEnded) res.json(saved);
  }));

  router.delete('/sessions/:sessionId', wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store, private');
    res.set('Vary', 'Authorization');
    const user = await verifier.verifyBearer(req.get('authorization'));
    if (!user) throw new ApiError(401, 'Sign in to delete research sessions.');
    const sid = String(req.params.sessionId ?? '');
    if (!/^[a-zA-Z0-9_-]{4,120}$/.test(sid)) throw new ApiError(400, 'Invalid session ID.');
    await store.remove(user.id, sid);
    if (!res.writableEnded) res.json({ deleted: true });
  }));

  return router;
}
