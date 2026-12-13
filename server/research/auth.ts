import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, createPublicKey, randomBytes, randomUUID, verify, type JsonWebKey } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const OPENAI_ISSUER = 'https://auth.openai.com';
const OPENAI_RESOURCE = 'https://api.openai.com/v1';
const OPENAI_DIRECT_SCOPE = 'chatgpt.tokens.use.direct';
const OPENAI_SCOPES = `openid profile email offline_access resource.invoke ${OPENAI_DIRECT_SCOPE}`;

const randomToken = () => randomBytes(32).toString('base64url');

interface ChatGPTTokens {
  access: string;
  refresh: string;
  idToken: string;
  expires: number;
  scopes: string[];
}

interface ChatGPTAccount {
  clientId: string;
  subject: string;
  email?: string;
  tokens?: ChatGPTTokens;
}

interface ChatGPTStore {
  hostId: string;
  active?: string;
  accounts: ChatGPTAccount[];
}

export interface ChatGPTModelInfo {
  slug: string;
  display_name: string;
  visibility?: string;
  supported_in_api?: boolean;
  context_window?: number;
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  token_type: string;
  expires_in: number;
  scope?: string;
}

export interface LocalAuthStatus {
  localAuthSupported: boolean;
  chatgpt: {
    connected: boolean;
    signingIn: boolean;
    email?: string;
    models: Array<{ id: string; label: string }>;
    warning?: string;
  };
  claude: {
    available: boolean;
    connected: boolean;
    enabled: boolean;
    signingIn: boolean;
    email?: string;
    authMethod?: string;
    warning?: string;
  };
}

async function validateChatGPTIdToken(
  token: string,
  clientId: string,
  nonce: string | undefined,
  subject?: string,
): Promise<{ subject: string; email?: string }> {
  const invalid = () => new Error('ChatGPT identity validation failed. Please sign in again.');
  try {
    const parts = token.split('.');
    if (parts.length !== 3) throw invalid();
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString()) as { alg?: string; kid?: string };
    if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw invalid();
    const res = await fetch(`${OPENAI_ISSUER}/.well-known/jwks.json`, {
      signal: AbortSignal.timeout(15_000),
      redirect: 'error',
    });
    if (!res.ok) throw invalid();
    const { keys } = (await res.json()) as { keys: Array<JsonWebKey & { kid?: string; use?: string }> };
    const jwk = keys.find(k => k.kid === header.kid && k.kty === 'RSA' && (!k.use || k.use === 'sig'));
    if (!jwk || !verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(parts[2], 'base64url'))) {
      throw invalid();
    }
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString()) as Record<string, unknown>;
    const now = Date.now() / 1000;
    const aud = claims.aud;
    const audOk = Array.isArray(aud) ? aud.includes(clientId) : aud === clientId;
    if (
      claims.iss !== OPENAI_ISSUER ||
      !audOk ||
      typeof claims.exp !== 'number' || claims.exp <= now ||
      (typeof claims.nbf === 'number' && claims.nbf > now + 30) ||
      typeof claims.sub !== 'string' || !claims.sub ||
      (nonce !== undefined && claims.nonce !== nonce) ||
      (subject && claims.sub !== subject)
    ) {
      throw invalid();
    }
    return { subject: claims.sub, email: typeof claims.email === 'string' ? claims.email : undefined };
  } catch {
    throw invalid();
  }
}

export class ChatGPTLocalAuth {
  private state: ChatGPTStore;
  private pending?: { controller: AbortController; server: ReturnType<typeof createServer> };
  private refreshing = new Map<string, Promise<string>>();
  private catalog?: { models: Array<{ id: string; label: string }>; at: number };
  private warning?: string;
  private registration?: string;

  constructor(private readonly storePath: string) {
    this.state = this.load();
  }

  private load(): ChatGPTStore {
    try {
      const raw = JSON.parse(readFileSync(this.storePath, 'utf8')) as Partial<ChatGPTStore>;
      if (typeof raw.hostId === 'string' && Array.isArray(raw.accounts)) {
        return { hostId: raw.hostId, active: raw.active, accounts: raw.accounts };
      }
    } catch {
      // Fresh store
    }
    return { hostId: `urn:uuid:${randomUUID()}`, accounts: [] };
  }

  private save(next: ChatGPTStore) {
    mkdirSync(dirname(this.storePath), { recursive: true });
    writeFileSync(this.storePath, JSON.stringify(next, null, 2), { mode: 0o600 });
    this.state = next;
  }

  private activeAccount(): ChatGPTAccount | undefined {
    return this.state.accounts.find(a => a.clientId === this.state.active && a.tokens);
  }

  isConnected(): boolean {
    return Boolean(this.activeAccount()?.tokens);
  }

  async status() {
    const account = this.activeAccount();
    let models: Array<{ id: string; label: string }> = this.catalog?.models ?? [];
    if (account && (!this.catalog || Date.now() - this.catalog.at > 5 * 60_000)) {
      models = await this.loadModels().catch(() => models);
    }
    return {
      connected: Boolean(account?.tokens),
      signingIn: Boolean(this.pending),
      email: account?.email,
      models: models.length ? models : [{ id: 'gpt-5.1', label: 'GPT-5.1' }, { id: 'gpt-4.1-mini', label: 'GPT-4.1 mini' }],
      ...(this.warning ? { warning: this.warning } : {}),
    };
  }

  cancel() {
    if (!this.pending) return;
    this.pending.controller.abort();
    this.pending.server.close();
    this.pending.server.closeAllConnections?.();
    this.pending = undefined;
  }

  async startSignIn(): Promise<{ authUrl: string }> {
    this.cancel();
    this.warning = undefined;
    this.save(this.state);

    const controller = new AbortController();
    const server = createServer();
    this.pending = { controller, server };

    const state = randomToken();
    const nonce = randomToken();
    const verifier = randomToken();
    const issuedClient = this.activeAccount()?.clientId || this.registration;

    const redirect = await new Promise<string>((resolve, reject) => {
      server.once('error', () => reject(new Error('Could not start local ChatGPT sign-in callback listener.')));
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (!addr || typeof addr === 'string') {
          reject(new Error('Could not bind local callback port.'));
          return;
        }
        resolve(`http://127.0.0.1:${addr.port}/auth/callback`);
      });
    });

    const timer = setTimeout(() => {
      this.warning = 'ChatGPT sign-in timed out. Try again.';
      this.cancel();
    }, 5 * 60_000);
    timer.unref();

    let received = false;
    server.on('request', (req, res) => {
      const url = new URL(req.url || '/', redirect);
      if (req.method !== 'GET' || url.pathname !== '/auth/callback') {
        res.writeHead(404).end();
        return;
      }
      if (received || url.searchParams.get('state') !== state) {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }).end('Invalid sign-in state.');
        return;
      }
      const err = url.searchParams.get('error');
      if (err) {
        received = true;
        this.warning = 'ChatGPT sign-in was cancelled.';
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(
          '<!doctype html><body style="font-family:system-ui;padding:40px;color:#142b36"><h3>Sign-in cancelled</h3><p>You can close this tab and return to Open Papers.</p></body>',
        );
        clearTimeout(timer);
        this.cancel();
        return;
      }

      const code = url.searchParams.get('code');
      const clientId = url.searchParams.get('client_id') || issuedClient;
      if (!code || !clientId || clientId === 'dynamic_agent_client') {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }).end('Incomplete authorization response.');
        return;
      }

      received = true;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(
        '<!doctype html><body style="font-family:system-ui;padding:40px;color:#142b36"><h3>ChatGPT connected</h3><p>Return to Open Papers — you can close this tab.</p></body>',
      );

      void (async () => {
        try {
          if (!this.activeAccount()) this.registration = clientId;
          const token = await this.exchangeToken({
            grant_type: 'authorization_code',
            client_id: clientId,
            code,
            code_verifier: verifier,
            redirect_uri: redirect,
            resource: OPENAI_RESOURCE,
          }, controller.signal);
          if (!token.id_token) throw new Error('ChatGPT did not return an identity token.');
          const identity = await validateChatGPTIdToken(token.id_token, clientId, nonce);
          const tokens = this.parseTokens(token);
          const account: ChatGPTAccount = { clientId, ...identity, tokens };
          this.save({
            ...this.state,
            active: account.clientId,
            accounts: [...this.state.accounts.filter(a => a.clientId !== account.clientId), account],
          });
          this.registration = undefined;
          this.warning = undefined;
          this.catalog = undefined;
          await this.loadModels().catch(() => {});
        } catch (exchangeError) {
          this.warning = exchangeError instanceof Error ? exchangeError.message : 'ChatGPT sign-in failed.';
        } finally {
          clearTimeout(timer);
          this.cancel();
        }
      })();
    });

    const params = new URLSearchParams({
      client_id: issuedClient || 'dynamic_agent_client',
      ext_agent_host_id: this.state.hostId,
      response_type: 'code',
      redirect_uri: redirect,
      scope: OPENAI_SCOPES,
      resource: OPENAI_RESOURCE,
      state,
      nonce,
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    });
    if (!issuedClient) params.set('agent_name_hint', 'Open Papers');
    return { authUrl: `${OPENAI_ISSUER}/api/accounts/authorize?${params}` };
  }

  private async exchangeToken(body: Record<string, string>, signal?: AbortSignal): Promise<TokenResponse> {
    const res = await fetch(`${OPENAI_ISSUER}/api/accounts/oauth/token`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(`ChatGPT token exchange failed (HTTP ${res.status}). Try signing in again.`);
    }
    return (await res.json()) as TokenResponse;
  }

  private parseTokens(t: TokenResponse, prev?: ChatGPTTokens): ChatGPTTokens {
    const scopes = t.scope === undefined && prev ? prev.scopes : typeof t.scope === 'string' ? t.scope.split(/\s+/) : [];
    const refresh = t.refresh_token || prev?.refresh;
    const idToken = t.id_token || prev?.idToken;
    if (
      t.token_type?.toLowerCase() !== 'bearer' ||
      !t.access_token ||
      typeof t.expires_in !== 'number' ||
      !scopes.includes(OPENAI_DIRECT_SCOPE) ||
      !refresh ||
      !idToken
    ) {
      throw new Error('ChatGPT plan token response was incomplete. Sign in again.');
    }
    return {
      access: t.access_token,
      refresh,
      idToken,
      expires: Date.now() + t.expires_in * 1000,
      scopes,
    };
  }

  async accessToken(): Promise<string> {
    const account = this.activeAccount();
    if (!account?.tokens) throw new Error('Sign in with ChatGPT first.');
    if (account.tokens.expires > Date.now() + 3 * 60_000) return account.tokens.access;

    const inflight = this.refreshing.get(account.clientId);
    if (inflight) return inflight;
    const previous = account.tokens;
    const work = (async () => {
      const response = await this.exchangeToken({
        grant_type: 'refresh_token',
        client_id: account.clientId,
        refresh_token: previous.refresh,
        resource: OPENAI_RESOURCE,
      });
      if (response.id_token) {
        await validateChatGPTIdToken(response.id_token, account.clientId, undefined, account.subject);
      }
      const tokens = this.parseTokens(response, previous);
      this.save({
        ...this.state,
        accounts: this.state.accounts.map(a => (a.clientId === account.clientId ? { ...a, tokens } : a)),
      });
      return tokens.access;
    })();
    this.refreshing.set(account.clientId, work);
    try {
      return await work;
    } finally {
      if (this.refreshing.get(account.clientId) === work) this.refreshing.delete(account.clientId);
    }
  }

  async loadModels(): Promise<Array<{ id: string; label: string }>> {
    const access = await this.accessToken();
    const res = await fetch(`${OPENAI_RESOURCE}/models`, {
      redirect: 'error',
      headers: { authorization: `Bearer ${access}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error('Could not load ChatGPT models.');
    const data = (await res.json()) as { models?: ChatGPTModelInfo[] };
    const list = (data.models ?? [])
      .filter(m => m.visibility === 'list' && m.supported_in_api !== false && typeof m.slug === 'string')
      .map(m => ({ id: m.slug, label: m.display_name || m.slug }));
    this.catalog = { models: list, at: Date.now() };
    return list;
  }

  async signOut() {
    this.cancel();
    const account = this.activeAccount();
    const refresh = account?.tokens?.refresh;
    if (account) {
      this.save({
        ...this.state,
        active: undefined,
        accounts: this.state.accounts.map(a => (a.clientId === account.clientId ? { ...a, tokens: undefined } : a)),
      });
    }
    this.catalog = undefined;
    this.warning = undefined;
    if (refresh && account) {
      try {
        const disc = await fetch(`${OPENAI_ISSUER}/.well-known/openid-configuration`, {
          signal: AbortSignal.timeout(10_000),
          redirect: 'error',
        });
        if (disc.ok) {
          const { revocation_endpoint } = (await disc.json()) as { revocation_endpoint?: string };
          if (revocation_endpoint && new URL(revocation_endpoint).origin === OPENAI_ISSUER) {
            await fetch(revocation_endpoint, {
              method: 'POST',
              redirect: 'error',
              headers: { 'content-type': 'application/x-www-form-urlencoded' },
              body: new URLSearchParams({ token: refresh, token_type_hint: 'refresh_token', client_id: account.clientId }),
              signal: AbortSignal.timeout(10_000),
            });
          }
        }
      } catch {
        // Signed out locally regardless
      }
    }
    return this.status();
  }
}

export function findClaudeBinary(): string | undefined {
  const candidates = [
    process.env.CLAUDE_BIN,
    join(homedir(), '.local', 'bin', 'claude'),
    '/usr/local/bin/claude',
    '/opt/homebrew/bin/claude',
  ].filter((v): v is string => Boolean(v));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export class ClaudeLocalAuth {
  private enabled = false;
  private loginProc?: ChildProcess;
  private warning?: string;

  constructor(
    private readonly prefPath: string,
    readonly executable: string | undefined = findClaudeBinary(),
  ) {
    try {
      this.enabled = JSON.parse(readFileSync(prefPath, 'utf8')).enabled === true;
    } catch {
      this.enabled = false;
    }
  }

  private saveEnabled(enabled: boolean) {
    mkdirSync(dirname(this.prefPath), { recursive: true });
    writeFileSync(this.prefPath, JSON.stringify({ enabled }), { mode: 0o600 });
    this.enabled = enabled;
  }

  private run(args: string[], timeoutMs = 15_000): Promise<string> {
    if (!this.executable || !existsSync(this.executable)) {
      return Promise.reject(new Error('Claude CLI is not installed on this computer.'));
    }
    return new Promise((resolve, reject) => {
      execFile(
        this.executable!,
        args,
        { cwd: homedir(), timeout: timeoutMs, maxBuffer: 128 * 1024, windowsHide: true },
        (error, stdout) => {
          if (stdout.trim() && args[0] === 'auth' && args[1] === 'status') resolve(stdout);
          else if (error) reject(new Error('Claude CLI could not complete the request.'));
          else resolve(stdout);
        },
      );
    });
  }

  async status() {
    if (!this.executable) {
      return { available: false, connected: false, enabled: false, signingIn: false };
    }
    try {
      const parsed = JSON.parse(await this.run(['auth', 'status'])) as {
        loggedIn?: boolean;
        email?: string;
        authMethod?: string;
      };
      const connected = parsed.loggedIn === true;
      return {
        available: true,
        connected,
        enabled: connected && this.enabled,
        signingIn: Boolean(this.loginProc),
        email: parsed.email,
        authMethod: parsed.authMethod,
        ...(this.warning ? { warning: this.warning } : {}),
      };
    } catch {
      return {
        available: true,
        connected: false,
        enabled: false,
        signingIn: Boolean(this.loginProc),
        warning: 'Could not check Claude sign-in status.',
      };
    }
  }

  async startSignIn(): Promise<{ started: boolean }> {
    if (!this.executable) throw new Error('Claude CLI is not installed on this machine.');
    if (this.loginProc) return { started: true };
    this.warning = undefined;
    const child = spawn(this.executable, ['auth', 'login'], {
      cwd: homedir(),
      stdio: 'ignore',
      windowsHide: true,
    });
    this.loginProc = child;
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
    }, 5 * 60_000);
    timer.unref();
    child.once('error', () => {
      clearTimeout(timer);
      if (this.loginProc === child) this.loginProc = undefined;
      this.warning = 'Could not launch Claude sign-in. Run `claude auth login` in a terminal.';
    });
    child.once('exit', code => {
      clearTimeout(timer);
      if (this.loginProc === child) this.loginProc = undefined;
      if (code === 0) {
        this.saveEnabled(true);
        this.warning = undefined;
      } else {
        this.warning = 'Claude sign-in did not complete. Try again or run `claude auth login` in a terminal.';
      }
    });
    return { started: true };
  }

  async connect() {
    this.saveEnabled(true);
    this.warning = undefined;
    return this.status();
  }

  async disconnect() {
    if (this.loginProc) {
      try { this.loginProc.kill(); } catch { /* ignore */ }
      this.loginProc = undefined;
    }
    this.saveEnabled(false);
    this.warning = undefined;
    return this.status();
  }
}

export class ResearchAuthManager {
  readonly chatgpt: ChatGPTLocalAuth;
  readonly claude: ClaudeLocalAuth;

  constructor(cacheDirectory: string) {
    const dir = join(cacheDirectory, 'research-auth');
    this.chatgpt = new ChatGPTLocalAuth(join(dir, 'chatgpt.json'));
    this.claude = new ClaudeLocalAuth(join(dir, 'claude.json'));
  }

  async status(localAuthSupported: boolean): Promise<LocalAuthStatus> {
    if (!localAuthSupported) {
      return {
        localAuthSupported: false,
        chatgpt: { connected: false, signingIn: false, models: [] },
        claude: { available: false, connected: false, enabled: false, signingIn: false },
      };
    }
    const [chatgpt, claude] = await Promise.all([this.chatgpt.status(), this.claude.status()]);
    return { localAuthSupported: true, chatgpt, claude };
  }
}
