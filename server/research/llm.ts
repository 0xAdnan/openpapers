import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ChatGPTLocalAuth, ClaudeLocalAuth } from './auth.ts';

const execFileAsync = promisify(execFile);

export type LlmBackend = 'chatgpt' | 'claude-cli' | 'gemini' | 'openai' | 'claude' | 'deepseek' | 'ollama' | 'none';

export interface LlmConfig {
  backend: LlmBackend;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  source?: 'env' | 'byok' | 'account';
  chatgptAuth?: ChatGPTLocalAuth;
  chatgptWeb?: {
    accessToken: () => Promise<{ access: string; accountId?: string; apiMode?: 'codex' | 'direct' }>;
  };
  claudeAuth?: ClaudeLocalAuth;
  claudeWeb?: {
    accessToken: () => Promise<string>;
  };
}

export interface LlmToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface LlmToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export type LlmMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: LlmToolCall[] }
  | { role: 'tool'; tool_call_id: string; name: string; content: string };

export interface LlmCompletionResult {
  content: string;
  toolCalls: LlmToolCall[];
  model: string;
}

export type LlmErrorCode = 'unconfigured' | 'insufficient_balance' | 'auth_error' | 'rate_limit' | 'timeout' | 'api_error';

export class LlmError extends Error {
  constructor(public readonly code: LlmErrorCode, message: string, public readonly status?: number) {
    super(message);
    this.name = 'LlmError';
  }
}

export const DEFAULT_MODELS: Record<Exclude<LlmBackend, 'none'>, string> = {
  chatgpt: 'gpt-5.1',
  'claude-cli': 'sonnet',
  gemini: 'gemini-3.8-flash',
  openai: 'gpt-4.1-mini',
  claude: 'claude-sonnet-4-6',
  deepseek: 'deepseek-flash',
  ollama: 'llama3.1',
};

const GEMINI_FREE_FALLBACK_CHAIN = [
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.7-flash',
] as const;

const geminiModelCooldown = new Map<string, number>();

function buildConfig(backend: LlmBackend, apiKey: string | undefined, model: string | undefined, env: NodeJS.ProcessEnv, source: 'env' | 'byok'): LlmConfig {
  if (backend === 'gemini' && apiKey) {
    return {
      backend: 'gemini',
      apiKey,
      baseUrl: (env.GEMINI_BASE_URL ?? 'https://generativelanguage.googleapis.com/v1beta/openai').replace(/\/$/, ''),
      model: model?.trim() || (env.GEMINI_MODEL ?? DEFAULT_MODELS.gemini).trim(),
      source,
    };
  }
  if (backend === 'openai' && apiKey) {
    return {
      backend: 'openai',
      apiKey,
      baseUrl: (env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/$/, ''),
      model: model?.trim() || (env.OPENAI_MODEL ?? DEFAULT_MODELS.openai).trim(),
      source,
    };
  }
  if (backend === 'claude' && apiKey) {
    return {
      backend: 'claude',
      apiKey,
      baseUrl: (env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com').replace(/\/$/, ''),
      model: model?.trim() || (env.ANTHROPIC_MODEL ?? DEFAULT_MODELS.claude).trim(),
      source,
    };
  }
  if (backend === 'deepseek' && apiKey) {
    return {
      backend: 'deepseek',
      apiKey,
      baseUrl: (env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com/v1').replace(/\/$/, ''),
      model: model?.trim() || (env.DEEPSEEK_MODEL ?? DEFAULT_MODELS.deepseek).trim(),
      source,
    };
  }
  if (backend === 'ollama' && env.OLLAMA_BASE_URL?.trim()) {
    return {
      backend: 'ollama',
      apiKey: 'ollama',
      baseUrl: `${env.OLLAMA_BASE_URL.trim().replace(/\/$/, '')}/v1`,
      model: model?.trim() || (env.OLLAMA_MODEL ?? DEFAULT_MODELS.ollama).trim(),
      source,
    };
  }
  return { backend: 'none' };
}

export function resolveLlmConfig(env: NodeJS.ProcessEnv = process.env): LlmConfig {
  const preferred = (env.RESEARCH_LLM_BACKEND ?? env.GRAPHIFY_BACKEND ?? '').trim().toLowerCase();
  const geminiKey = (env.GEMINI_API_KEY ?? env.GOOGLE_API_KEY ?? '').trim();
  const claudeKey = (env.ANTHROPIC_API_KEY ?? '').trim();
  const openaiKey = (env.OPENAI_API_KEY ?? '').trim();
  const deepseekKey = (env.DEEPSEEK_API_KEY ?? env.DEEPSKEEK_API_KEY ?? '').trim();
  const ollamaUrl = (env.OLLAMA_BASE_URL ?? '').trim();

  if (preferred === 'none') return { backend: 'none' };
  if (preferred === 'gemini' && geminiKey) return buildConfig('gemini', geminiKey, undefined, env, 'env');
  if (preferred === 'claude' && claudeKey) return buildConfig('claude', claudeKey, undefined, env, 'env');
  if (preferred === 'openai' && openaiKey) return buildConfig('openai', openaiKey, undefined, env, 'env');
  if (preferred === 'deepseek' && deepseekKey) return buildConfig('deepseek', deepseekKey, undefined, env, 'env');
  if (preferred === 'ollama' && ollamaUrl) return buildConfig('ollama', 'ollama', undefined, env, 'env');

  // Auto-detect priority: Gemini -> Claude -> OpenAI -> DeepSeek -> Ollama
  if (geminiKey) return buildConfig('gemini', geminiKey, undefined, env, 'env');
  if (claudeKey) return buildConfig('claude', claudeKey, undefined, env, 'env');
  if (openaiKey) return buildConfig('openai', openaiKey, undefined, env, 'env');
  if (deepseekKey) return buildConfig('deepseek', deepseekKey, undefined, env, 'env');
  if (ollamaUrl) return buildConfig('ollama', 'ollama', undefined, env, 'env');
  return { backend: 'none' };
}

/**
 * Resolve an optional per-request BYOK credential passed in request headers.
 * Keys live only in memory for the lifetime of this single request and are never logged or written to disk.
 */
export function resolveByokConfig(
  headers: { provider?: string; apiKey?: string; model?: string },
  env: NodeJS.ProcessEnv = process.env,
): LlmConfig | null {
  const provider = headers.provider?.trim().toLowerCase();
  const apiKey = headers.apiKey?.trim();
  const model = headers.model?.trim();
  if (!provider || !apiKey) return null;
  if (apiKey.length > 512 || /[\r\n\x00-\x1f]/.test(apiKey)) return null;
  if (model && (model.length > 120 || !/^[A-Za-z0-9._:/-]+$/.test(model))) return null;
  if (provider !== 'gemini' && provider !== 'openai' && provider !== 'claude' && provider !== 'deepseek') {
    return null;
  }
  return buildConfig(provider, apiKey, model, env, 'byok');
}

export function resolveAccountLlmConfig(
  provider: string | undefined,
  model: string | undefined,
  auth: { chatgpt: ChatGPTLocalAuth; claude: ClaudeLocalAuth },
  localAllowed: boolean,
): LlmConfig | null {
  if (!localAllowed) return null;
  const cleanProvider = provider?.trim().toLowerCase();
  const cleanModel = model?.trim();
  if (cleanModel && (cleanModel.length > 120 || !/^[A-Za-z0-9._:/-]+$/.test(cleanModel))) return null;

  if (cleanProvider === 'chatgpt' && auth.chatgpt.isConnected()) {
    return {
      backend: 'chatgpt',
      baseUrl: 'https://api.openai.com/v1',
      model: cleanModel || DEFAULT_MODELS.chatgpt,
      source: 'account',
      chatgptAuth: auth.chatgpt,
    };
  }
  if (cleanProvider === 'claude-cli' && auth.claude.executable) {
    return {
      backend: 'claude-cli',
      model: cleanModel || DEFAULT_MODELS['claude-cli'],
      source: 'account',
      claudeAuth: auth.claude,
    };
  }
  return null;
}

const CHATGPT_USAGE_CODES = new Set([
  'subscription_sharing_usage_limit_exceeded',
  'subscription_sharing_usage_unavailable',
  'subscription_sharing_workplace_individual_usage_limit_exceeded',
  'subscription_sharing_user_not_eligible',
  'subscription_sharing_unsupported_capability',
  'subscription_sharing_route_not_supported',
  'subscription_sharing_invalid_user',
  'chatpass_v2_scope_not_authorized',
  'chatpass_v2_invalid_authorization_context',
]);

async function chatChatGPTPlan(
  config: LlmConfig,
  input: {
    messages: LlmMessage[];
    tools?: LlmToolDefinition[];
    signal: AbortSignal;
  },
): Promise<LlmCompletionResult> {
  let response: Response;
  let directAccessToken: string | undefined;
  if (config.chatgptWeb) {
    const creds = await config.chatgptWeb.accessToken().catch(err => {
      throw new LlmError('auth_error', err instanceof Error ? err.message : 'ChatGPT session expired.');
    });
    if (creds.apiMode === 'direct') {
      directAccessToken = creds.access;
    } else {
      const systemParts: string[] = [];
      const codexInput: unknown[] = [];
      for (const msg of input.messages) {
        if (msg.role === 'system') {
          systemParts.push(msg.content);
        } else if (msg.role === 'user') {
          codexInput.push({ role: 'user', content: [{ type: 'input_text', text: msg.content }] });
        } else if (msg.role === 'assistant') {
          if (msg.content) codexInput.push({ role: 'assistant', content: [{ type: 'output_text', text: msg.content }] });
          for (const tc of msg.tool_calls ?? []) {
            codexInput.push({
              type: 'function_call',
              call_id: tc.id,
              name: tc.function.name,
              arguments: tc.function.arguments || '{}',
            });
          }
        } else if (msg.role === 'tool') {
          codexInput.push({
            type: 'function_call_output',
            call_id: msg.tool_call_id,
            output: msg.content,
          });
        }
      }
      const codexTools = input.tools?.map(t => ({
        type: 'function',
        name: t.function.name,
        description: t.function.description,
        parameters: t.function.parameters,
      }));
      const sendCodex = (modelId: string) =>
        fetch('https://chatgpt.com/backend-api/codex/responses', {
          method: 'POST',
          redirect: 'error',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
            Authorization: `Bearer ${creds.access}`,
            'OpenAI-Beta': 'responses=experimental',
            originator: 'codex_cli_rs',
            ...(creds.accountId ? { 'chatgpt-account-id': creds.accountId } : {}),
          },
          body: JSON.stringify({
            model: modelId,
            instructions: systemParts.join('\n\n') || 'You are Open Papers, a rigorous academic research assistant.',
            input: codexInput,
            ...(codexTools?.length ? { tools: codexTools } : {}),
            store: false,
            stream: true,
          }),
          signal: input.signal,
        });

      const requestedModel = config.model || 'gpt-6-luna';
      response = await sendCodex(requestedModel);
      if (response.status === 400 && requestedModel !== 'gpt-6-luna') {
        const peek = await response.clone().text().catch(() => '');
        if (/not supported when using Codex with a ChatGPT account|model_not_found/i.test(peek)) {
          response = await sendCodex('gpt-6-luna');
        }
      }
    }
  }
  if (!config.chatgptWeb || directAccessToken) {
    const accessToken = directAccessToken ?? (await (async () => {
      if (!config.chatgptAuth) throw new LlmError('unconfigured', 'ChatGPT account is not connected.');
      return config.chatgptAuth.accessToken().catch(err => {
        throw new LlmError('auth_error', err instanceof Error ? err.message : 'ChatGPT session expired.');
      });
    })());

    const items: unknown[] = [];
    if (input.tools?.length) {
      items.push({
        type: 'additional_tools',
        role: 'developer',
        tools: input.tools.map(t => ({
          type: 'function',
          name: t.function.name,
          description: t.function.description,
          parameters: t.function.parameters,
        })),
      });
    }

    for (const msg of input.messages) {
      if (msg.role === 'system') {
        items.push({ role: 'developer', content: msg.content });
      } else if (msg.role === 'user') {
        items.push({ role: 'user', content: msg.content });
      } else if (msg.role === 'assistant') {
        if (msg.content) items.push({ role: 'assistant', content: msg.content });
        for (const tc of msg.tool_calls ?? []) {
          items.push({
            type: 'function_call',
            call_id: tc.id,
            name: tc.function.name,
            arguments: tc.function.arguments || '{}',
          });
        }
      } else if (msg.role === 'tool') {
        items.push({
          type: 'function_call_output',
          call_id: msg.tool_call_id,
          output: msg.content,
        });
      }
    }

    response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        model: config.model || DEFAULT_MODELS.chatgpt,
        store: false,
        stream: true,
        input: items,
      }),
      signal: input.signal,
    });
  }
  response = response!;

  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { error?: { code?: string; message?: string } };
    if (CHATGPT_USAGE_CODES.has(body.error?.code ?? '')) {
      throw new LlmError('insufficient_balance', 'ChatGPT plan usage limit reached or unavailable. Check chatgpt.com/settings/usage.', response.status);
    }
    if (response.status === 401 || response.status === 403) {
      throw new LlmError('auth_error', 'ChatGPT sign-in expired. Sign in again under Model settings.', response.status);
    }
    throw new LlmError('api_error', body.error?.message || `ChatGPT returned HTTP ${response.status}.`, response.status);
  }

  const textParts: string[] = [];
  const toolCalls: LlmToolCall[] = [];
  const seenCallIds = new Set<string>();
  let usedModel = config.model || DEFAULT_MODELS.chatgpt;

  const reader = response.body?.getReader();
  if (reader) {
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
        const dataLines = chunk.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim());
        const raw = dataLines.join('\n');
        if (raw && raw !== '[DONE]') {
          try {
            const ev = JSON.parse(raw) as Record<string, unknown>;
            const type = String(ev.type ?? '');
            if (type === 'response.output_text.delta' && typeof ev.delta === 'string') {
              textParts.push(ev.delta);
            } else if (type === 'response.output_item.done' && ev.item && typeof ev.item === 'object') {
              const item = ev.item as Record<string, unknown>;
              if (item.type === 'function_call' && typeof item.name === 'string') {
                const callId = String(item.call_id || item.id || `call_${toolCalls.length + 1}`);
                if (!seenCallIds.has(callId)) {
                  seenCallIds.add(callId);
                  toolCalls.push({
                    id: callId,
                    type: 'function',
                    function: {
                      name: item.name,
                      arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
                    },
                  });
                }
              }
            } else if (type === 'response.completed' && ev.response && typeof ev.response === 'object') {
              const resp = ev.response as { model?: string };
              if (resp.model) usedModel = resp.model;
            } else if (type === 'error' || type === 'response.failed') {
              const code = String((ev.error as { code?: string } | undefined)?.code ?? ev.code ?? '');
              if (CHATGPT_USAGE_CODES.has(code)) {
                throw new LlmError('insufficient_balance', 'ChatGPT plan usage limit reached or unavailable.');
              }
              throw new LlmError('api_error', String((ev.error as { message?: string } | undefined)?.message ?? 'ChatGPT stream failed.'));
            }
          } catch (parseErr) {
            if (parseErr instanceof LlmError) throw parseErr;
          }
        }
        boundary = buffer.indexOf('\n\n');
      }
    }
  }

  return {
    content: textParts.join('').trim(),
    toolCalls,
    model: usedModel,
  };
}

async function chatClaudeCli(
  config: LlmConfig,
  input: { messages: LlmMessage[]; signal: AbortSignal },
): Promise<LlmCompletionResult> {
  const bin = config.claudeAuth?.executable;
  if (!bin) throw new LlmError('unconfigured', 'Claude CLI is not available on this computer.');

  const systemText = input.messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
  const convoText = input.messages
    .filter(m => m.role !== 'system')
    .map(m => `${m.role === 'user' ? 'User' : 'Assistant'}: ${'content' in m ? (m.content ?? '') : ''}`)
    .join('\n\n');

  const args = [
    '-p',
    '--output-format', 'text',
    '--no-session-persistence',
    '--tools', '',
    ...(config.model ? ['--model', config.model] : []),
    ...(systemText ? ['--system-prompt', systemText] : []),
  ];

  try {
    const { stdout } = await execFileAsync(bin, [...args, convoText], {
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024,
      signal: input.signal,
      windowsHide: true,
    });
    return {
      content: stdout.trim(),
      toolCalls: [],
      model: config.model || 'sonnet',
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Claude CLI request failed.';
    if (/not logged in|auth/i.test(msg)) {
      throw new LlmError('auth_error', 'Claude is not signed in. Click Sign in with Claude under Model settings.');
    }
    throw new LlmError('api_error', `Claude request failed: ${msg.slice(0, 180)}`);
  }
}

export interface LlmClient {
  readonly config: LlmConfig;
  chat(input: {
    messages: LlmMessage[];
    tools?: LlmToolDefinition[];
    temperature?: number;
    maxTokens?: number;
    signal?: AbortSignal;
  }): Promise<LlmCompletionResult>;
}

async function chatAnthropic(
  config: LlmConfig,
  input: {
    messages: LlmMessage[];
    tools?: LlmToolDefinition[];
    temperature: number;
    maxTokens: number;
    signal: AbortSignal;
  },
): Promise<LlmCompletionResult> {
  const systemParts: string[] = [];
  const anthropicMessages: Array<{ role: 'user' | 'assistant'; content: unknown }> = [];

  for (const msg of input.messages) {
    if (msg.role === 'system') {
      systemParts.push(msg.content);
    } else if (msg.role === 'user') {
      anthropicMessages.push({ role: 'user', content: msg.content });
    } else if (msg.role === 'assistant') {
      const blocks: unknown[] = [];
      if (msg.content) blocks.push({ type: 'text', text: msg.content });
      for (const tc of msg.tool_calls ?? []) {
        let parsed: Record<string, unknown> = {};
        try { parsed = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>; } catch { parsed = {}; }
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.function.name, input: parsed });
      }
      anthropicMessages.push({ role: 'assistant', content: blocks.length ? blocks : '' });
    } else if (msg.role === 'tool') {
      const resultBlock = { type: 'tool_result', tool_use_id: msg.tool_call_id, content: msg.content };
      const prev = anthropicMessages.at(-1);
      if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
        (prev.content as unknown[]).push(resultBlock);
      } else {
        anthropicMessages.push({ role: 'user', content: [resultBlock] });
      }
    }
  }

  const tools = input.tools?.map(t => ({
    name: t.function.name,
    description: t.function.description,
    input_schema: t.function.parameters,
  }));

  const authHeaders: Record<string, string> = config.claudeWeb
    ? {
        Authorization: `Bearer ${await config.claudeWeb.accessToken().catch(err => {
          throw new LlmError('auth_error', err instanceof Error ? err.message : 'Claude session expired.');
        })}`,
      }
    : { 'x-api-key': config.apiKey! };

  const response = await fetch(`${config.baseUrl}/v1/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: config.model,
      max_tokens: input.maxTokens,
      temperature: input.temperature,
      ...(systemParts.length ? { system: systemParts.join('\n\n') } : {}),
      messages: anthropicMessages,
      ...(tools?.length ? { tools } : {}),
    }),
    signal: input.signal,
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    if (response.status === 402 || /credit balance|insufficient/i.test(text)) {
      throw new LlmError('insufficient_balance', 'Anthropic API credit balance is insufficient.', response.status);
    }
    if (response.status === 401 || response.status === 403) {
      throw new LlmError('auth_error', `Anthropic API authentication failed (${response.status}).`, response.status);
    }
    if (response.status === 429) {
      throw new LlmError('rate_limit', 'Anthropic API rate limit exceeded.', 429);
    }
    throw new LlmError('api_error', `Anthropic API returned ${response.status}: ${text.slice(0, 180)}`, response.status);
  }

  const body = (await response.json()) as {
    model?: string;
    content?: Array<{ type: string; text?: string; id?: string; name?: string; input?: unknown }>;
  };
  const textParts: string[] = [];
  const toolCalls: LlmToolCall[] = [];
  for (const block of body.content ?? []) {
    if (block.type === 'text' && block.text) textParts.push(block.text);
    if (block.type === 'tool_use' && block.id && block.name) {
      toolCalls.push({
        id: block.id,
        type: 'function',
        function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
      });
    }
  }
  return {
    content: textParts.join('\n').trim(),
    toolCalls,
    model: body.model ?? config.model!,
  };
}

export function createLlmClient(config: LlmConfig = resolveLlmConfig()): LlmClient {
  return {
    config,
    async chat({ messages, tools, temperature = 0.2, maxTokens = 1600, signal }) {
      if (config.backend === 'none') {
        throw new LlmError('unconfigured', 'No LLM backend configured.');
      }
      const timeout = AbortSignal.timeout(60_000);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

      if (config.backend === 'chatgpt') {
        return chatChatGPTPlan(config, { messages, tools, signal: combined });
      }
      if (config.backend === 'claude-cli') {
        return chatClaudeCli(config, { messages, signal: combined });
      }
      if (!config.baseUrl || !config.model) {
        throw new LlmError('unconfigured', 'No LLM backend configured.');
      }

      if (config.backend === 'claude') {
        try {
          return await chatAnthropic(config, { messages, tools, temperature, maxTokens, signal: combined });
        } catch (err) {
          if (err instanceof LlmError) throw err;
          if (timeout.aborted) throw new LlmError('timeout', 'Anthropic request timed out.');
          throw new LlmError('api_error', err instanceof Error ? err.message : 'Anthropic request failed.');
        }
      }

      let response: Response;
      const sendCompletion = (modelId: string, attemptSignal: AbortSignal) =>
        fetch(`${config.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
          },
          body: JSON.stringify({
            model: modelId,
            messages,
            ...(tools?.length ? { tools, tool_choice: 'auto' } : {}),
            temperature,
            max_tokens: (config.backend === 'deepseek' || config.backend === 'gemini') ? Math.max(maxTokens, 4096) : maxTokens,
          }),
          signal: attemptSignal,
        });

      const useGeminiFallback = config.backend === 'gemini' && config.source === 'env';
      const now = Date.now();
      const orderedModels = useGeminiFallback
        ? (() => {
            const full = [config.model, ...GEMINI_FREE_FALLBACK_CHAIN.filter(m => m !== config.model)];
            const active = full.filter(m => (geminiModelCooldown.get(m) ?? 0) <= now);
            return active.length ? active : ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', ...full.filter(m => m !== 'gemini-3.5-flash-lite' && m !== 'gemini-3.1-flash-lite')];
          })()
        : [config.model];

      let lastErr: unknown;
      let responseOrNull: Response | null = null;
      for (let i = 0; i < orderedModels.length; i++) {
        const candidate = orderedModels[i];
        const hasMore = i < orderedModels.length - 1;
        // Keep early Flash attempts snappy so a slow/busy model fails over quickly to 3.6/3.5/3.5-flash-lite
        const perAttemptMs = useGeminiFallback && hasMore
          ? (candidate.includes('lite') ? 18_000 : 8_000)
          : 55_000;
        const attemptSignal = AbortSignal.any([combined, AbortSignal.timeout(perAttemptMs)]);
        try {
          const res = await sendCompletion(candidate, attemptSignal);
          if (useGeminiFallback && hasMore && (res.status === 429 || res.status === 404 || res.status >= 500)) {
            const cooldownMs = res.status === 429 ? 10 * 60_000 : res.status === 404 ? 60 * 60_000 : 2 * 60_000;
            geminiModelCooldown.set(candidate, Date.now() + cooldownMs);
            continue;
          }
          responseOrNull = res;
          break;
        } catch (err) {
          lastErr = err;
          if (signal?.aborted || timeout.aborted) break;
          if (useGeminiFallback && hasMore) {
            geminiModelCooldown.set(candidate, Date.now() + 2 * 60_000);
            continue;
          }
          break;
        }
      }

      if (!responseOrNull) {
        if (timeout.aborted) throw new LlmError('timeout', 'LLM request timed out.');
        throw new LlmError('api_error', lastErr instanceof Error ? lastErr.message : 'LLM request failed.');
      }
      response = responseOrNull;

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        if (response.status === 402 || /insufficient balance|quota|billing/i.test(text)) {
          throw new LlmError('insufficient_balance', `${config.backend} API returned ${response.status} (insufficient balance or quota).`, response.status);
        }
        if (response.status === 401 || response.status === 403) {
          throw new LlmError('auth_error', `${config.backend} API authentication failed (${response.status}).`, response.status);
        }
        if (response.status === 429) {
          throw new LlmError('rate_limit', 'Rate limit reached temporarily — wait a moment or add your own free Gemini API key under Models.', 429);
        }
        throw new LlmError('api_error', `${config.backend} API returned ${response.status}: ${text.slice(0, 200)}`, response.status);
      }

      const body = (await response.json()) as {
        model?: string;
        choices?: Array<{
          message?: {
            content?: string | null;
            tool_calls?: LlmToolCall[];
          };
        }>;
      };
      const message = body.choices?.[0]?.message;
      return {
        content: (message?.content ?? '').trim(),
        toolCalls: Array.isArray(message?.tool_calls) ? message.tool_calls : [],
        model: body.model ?? config.model,
      };
    },
  };
}
