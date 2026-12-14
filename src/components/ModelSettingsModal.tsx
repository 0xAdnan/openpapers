import { useEffect, useState } from 'react';
import { Check, ChevronDown, ExternalLink, Eye, EyeOff, KeyRound, X } from 'lucide-react';

function ProviderLogo({ provider, size = 18 }: { provider: 'openai' | 'claude' | 'gemini' | 'deepseek'; size?: number }) {
  if (provider === 'openai') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M22.282 9.821a5.985 5.985 0 0 0-.516-4.91 6.046 6.046 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a5.985 5.985 0 0 0-3.998 2.9 6.046 6.046 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.051 6.051 0 0 0 6.515 2.9A5.985 5.985 0 0 0 13.26 24a6.056 6.056 0 0 0 5.772-4.206 5.99 5.99 0 0 0 3.997-2.9 6.056 6.056 0 0 0-.747-7.073zM13.26 22.43a4.476 4.476 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.795.795 0 0 0 .392-.681v-6.737l2.02 1.168a.071.071 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494zM3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.771.771 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646zM2.34 7.896a4.485 4.485 0 0 1 2.366-1.973V11.6a.766.766 0 0 0 .388.676l5.815 3.355-2.02 1.168a.076.076 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855l-5.833-3.387L15.119 7.2a.076.076 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667zm2.01-3.023l-.141-.085-4.774-2.782a.776.776 0 0 0-.785 0L9.409 9.23V6.897a.066.066 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135l-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.795.795 0 0 0-.393.681zm1.097-2.365l2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5z" />
      </svg>
    );
  }
  if (provider === 'claude') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M17.304 3.541h-3.672l6.696 16.918H24Zm-10.608 0L0 20.459h3.744l1.37-3.553h7.005l1.369 3.553h3.744L10.536 3.541Zm-.371 10.223L8.616 7.82l2.291 5.945Z" />
      </svg>
    );
  }
  if (provider === 'gemini') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M12 1.5c.46 5.28 5.22 10.04 10.5 10.5-5.28.46-10.04 5.22-10.5 10.5-.46-5.28-5.22-10.04-10.5-10.5C6.78 11.54 11.54 6.78 12 1.5Z" />
      </svg>
    );
  }
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M19.8 6.4c-.7-.3-1.6.1-2.2.8-.6.6-1.2.9-1.8.8-1.4-.3-2.9-1.4-4.9-1.4-3.7 0-6.9 2.9-7.4 6.7-.3 2.1.3 4.2 1.8 5.6 1.6 1.5 3.9 2.2 6.6 2 3.8-.3 6.9-2.8 8.2-6.2.6-1.6 1.1-3.3 1.4-5 .2-1.4-.4-2.8-1.7-3.3Zm-10.7 7.1a1.2 1.2 0 1 1 0-2.4 1.2 1.2 0 0 1 0 2.4Z" />
    </svg>
  );
}

export type ApiKeyProvider = 'gemini' | 'openai' | 'claude' | 'deepseek';
export type ActiveProvider = ApiKeyProvider | 'server';

export interface StoredModelPrefs {
  active: ActiveProvider;
  models: Partial<Record<ApiKeyProvider, string>>;
  keys: Partial<Record<ApiKeyProvider, string>>;
}

export const MODEL_PREFS_STORAGE_KEY = 'open-papers-model-prefs-v2';

export const API_PROVIDER_CATALOG: Record<
  ApiKeyProvider,
  { label: string; keyUrl: string; keyHost: string; placeholder: string; models: Array<{ id: string; label: string }> }
> = {
  gemini: {
    label: 'Gemini',
    keyUrl: 'https://aistudio.google.com/apikey',
    keyHost: 'aistudio.google.com (Free)',
    placeholder: 'AIza... or AQ....',
    models: [
      { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite' },
      { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
      { id: 'gemini-flash-lite-latest', label: 'Gemini Flash Lite (Latest)' },
    ],
  },
  openai: {
    label: 'OpenAI',
    keyUrl: 'https://platform.openai.com/api-keys',
    keyHost: 'platform.openai.com',
    placeholder: 'sk-...',
    models: [
      { id: 'gpt-4.1-mini', label: 'GPT-4.1 mini' },
      { id: 'gpt-4.1', label: 'GPT-4.1' },
      { id: 'gpt-4o-mini', label: 'GPT-4o mini' },
    ],
  },
  claude: {
    label: 'Claude',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    keyHost: 'console.anthropic.com',
    placeholder: 'sk-ant-...',
    models: [
      { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
      { id: 'claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5' },
      { id: 'claude-opus-4-6', label: 'Claude Opus 4.6' },
    ],
  },
  deepseek: {
    label: 'DeepSeek',
    keyUrl: 'https://platform.deepseek.com/api_keys',
    keyHost: 'platform.deepseek.com',
    placeholder: 'sk-...',
    models: [
      { id: 'deepseek-flash', label: 'DeepSeek-V4.1-Flash' },
      { id: 'deepseek-v4-pro', label: 'DeepSeek-V4-Pro' },
    ],
  },
};

function isApiKeyProvider(value: unknown): value is ApiKeyProvider {
  return typeof value === 'string' && value in API_PROVIDER_CATALOG;
}

export function loadModelPrefs(): StoredModelPrefs {
  try {
    const raw = JSON.parse(localStorage.getItem(MODEL_PREFS_STORAGE_KEY) ?? 'null') as {
      active?: unknown;
      models?: Record<string, string>;
      keys?: Record<string, string>;
    } | null;
    if (raw && typeof raw === 'object') {
      const keys: Partial<Record<ApiKeyProvider, string>> = {};
      const models: Partial<Record<ApiKeyProvider, string>> = {};
      for (const p of Object.keys(API_PROVIDER_CATALOG) as ApiKeyProvider[]) {
        if (typeof raw.keys?.[p] === 'string' && raw.keys[p].trim()) keys[p] = raw.keys[p].trim();
        if (typeof raw.models?.[p] === 'string' && raw.models[p].trim()) models[p] = raw.models[p].trim();
      }
      const active: ActiveProvider = isApiKeyProvider(raw.active) && keys[raw.active] ? raw.active : 'server';
      return { active, models, keys };
    }
    const legacy = JSON.parse(localStorage.getItem('open-papers-llm-byok') ?? 'null') as { provider?: ApiKeyProvider; apiKey?: string; model?: string } | null;
    if (isApiKeyProvider(legacy?.provider) && legacy?.apiKey?.trim()) {
      return {
        active: legacy.provider,
        models: legacy.model?.trim() ? { [legacy.provider]: legacy.model.trim() } : {},
        keys: { [legacy.provider]: legacy.apiKey.trim() },
      };
    }
  } catch {
    // Ignore storage errors
  }
  return { active: 'server', models: {}, keys: {} };
}

export function saveModelPrefs(prefs: StoredModelPrefs) {
  try {
    localStorage.setItem(MODEL_PREFS_STORAGE_KEY, JSON.stringify(prefs));
    localStorage.removeItem('open-papers-llm-byok');
  } catch {
    // Ignore storage errors
  }
}

export function buildModelHeaders(prefs: StoredModelPrefs): Record<string, string> {
  if (isApiKeyProvider(prefs.active)) {
    const key = prefs.keys[prefs.active]?.trim();
    if (key) {
      const model = prefs.models[prefs.active]?.trim() || API_PROVIDER_CATALOG[prefs.active].models[0].id;
      return {
        'x-llm-provider': prefs.active,
        'x-llm-api-key': key,
        'x-llm-model': model,
      };
    }
  }
  return {};
}

export function activeModelBadge(prefs: StoredModelPrefs): { label: string; connected: boolean } {
  if (isApiKeyProvider(prefs.active) && prefs.keys[prefs.active]?.trim()) {
    return { label: API_PROVIDER_CATALOG[prefs.active].label, connected: true };
  }
  return { label: 'Models', connected: false };
}

export interface ModelSettingsModalProps {
  prefs: StoredModelPrefs;
  onChangePrefs: (next: StoredModelPrefs) => void;
  onClose: () => void;
}

export default function ModelSettingsModal({
  prefs,
  onChangePrefs,
  onClose,
}: ModelSettingsModalProps) {
  const [selectedKeyTab, setSelectedKeyTab] = useState<ApiKeyProvider>(
    isApiKeyProvider(prefs.active) ? prefs.active : 'gemini',
  );
  const [draftKey, setDraftKey] = useState(prefs.keys[selectedKeyTab] ?? '');
  const [showKey, setShowKey] = useState(false);
  const [liveModels, setLiveModels] = useState<Partial<Record<ApiKeyProvider, Array<{ id: string; label: string }>>>>({});
  const [loadingModels, setLoadingModels] = useState(false);
  const [modelsError, setModelsError] = useState('');

  useEffect(() => {
    setDraftKey(prefs.keys[selectedKeyTab] ?? '');
    setShowKey(false);
    setModelsError('');
  }, [selectedKeyTab, prefs.keys]);

  // Dynamically fetch the live models unlocked by the entered/saved API key
  useEffect(() => {
    const key = draftKey.trim();
    if (key.length < 12) {
      setLoadingModels(false);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      setLoadingModels(true);
      setModelsError('');
      fetch('/api/research/models', {
        method: 'POST',
        headers: { 'x-llm-provider': selectedKeyTab, 'x-llm-api-key': key },
        signal: controller.signal,
      })
        .then(async res => {
          const body = (await res.json().catch(() => ({}))) as { models?: Array<{ id: string; label: string }>; error?: string };
          if (!res.ok) throw new Error(body.error || 'Invalid API key.');
          return body.models ?? [];
        })
        .then(models => {
          if (controller.signal.aborted) return;
          if (models.length) {
            setLiveModels(prev => ({ ...prev, [selectedKeyTab]: models }));
            const currentModel = prefs.models[selectedKeyTab];
            if (!currentModel || !models.some(m => m.id === currentModel)) {
              onChangePrefs({ ...prefs, models: { ...prefs.models, [selectedKeyTab]: models[0].id } });
            }
          }
        })
        .catch(err => {
          if (!controller.signal.aborted) {
            setModelsError(err instanceof Error ? err.message : 'Could not fetch models.');
          }
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoadingModels(false);
        });
    }, 450);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey, selectedKeyTab]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  function saveApiKey() {
    const cleaned = draftKey.trim();
    const nextKeys = { ...prefs.keys };
    if (cleaned) {
      nextKeys[selectedKeyTab] = cleaned;
      onChangePrefs({ ...prefs, active: selectedKeyTab, keys: nextKeys });
    } else {
      delete nextKeys[selectedKeyTab];
      onChangePrefs({
        ...prefs,
        active: prefs.active === selectedKeyTab ? 'server' : prefs.active,
        keys: nextKeys,
      });
    }
  }

  const catalog = API_PROVIDER_CATALOG[selectedKeyTab];
  const availableModels = liveModels[selectedKeyTab] ?? [];
  const savedKeyForTab = prefs.keys[selectedKeyTab] ?? '';
  const isTabActive = prefs.active === selectedKeyTab && Boolean(savedKeyForTab.trim());

  return (
    <div
      className="model-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="API keys and models"
      onClick={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="model-modal">
        <div className="model-modal-head">
          <h2 style={{ display: 'inline-flex', alignItems: 'center', gap: '7px' }}>
            <KeyRound size={15} />
            Models &amp; API keys
          </h2>
          <button type="button" className="model-close-btn" aria-label="Close" onClick={onClose}>
            <X size={17} />
          </button>
        </div>

        <div className="model-modal-body">
          <div className="model-section">
            <div className="model-provider-tabs" role="tablist" aria-label="Providers">
              {(['gemini', 'openai', 'claude', 'deepseek'] as const).map(providerId => {
                const hasKey = Boolean(prefs.keys[providerId]?.trim());
                const selected = selectedKeyTab === providerId;
                return (
                  <button
                    key={providerId}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className={`model-provider-tab${selected ? ' active' : ''}`}
                    onClick={() => setSelectedKeyTab(providerId)}
                  >
                    <ProviderLogo provider={providerId} size={13} />
                    {API_PROVIDER_CATALOG[providerId].label}
                    {hasKey && <span className="model-dot" aria-hidden="true" />}
                  </button>
                );
              })}
            </div>

            <div className="model-key-card">
              <div className="model-key-card-head">
                <strong style={{ display: 'inline-flex', alignItems: 'center', gap: '7px' }}>
                  <ProviderLogo provider={selectedKeyTab} size={15} />
                  {catalog.label}
                </strong>
                <a href={catalog.keyUrl} target="_blank" rel="noreferrer">
                  {catalog.keyHost} <ExternalLink size={11} style={{ verticalAlign: '-1px' }} />
                </a>
              </div>

              <div className="model-input-wrap">
                <input
                  type={showKey ? 'text' : 'password'}
                  value={draftKey}
                  onChange={e => setDraftKey(e.target.value)}
                  placeholder={catalog.placeholder}
                  autoComplete="off"
                  aria-label={`${catalog.label} API key`}
                />
                <button
                  type="button"
                  className="model-eye-btn"
                  aria-label={showKey ? 'Hide key' : 'Show key'}
                  onClick={() => setShowKey(v => !v)}
                >
                  {showKey ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
              </div>

              {modelsError && <div className="model-card-warning">{modelsError}</div>}

              <div className="model-key-footer">
                {loadingModels ? (
                  <span style={{ fontSize: '12px', color: '#6b7f8a' }}>Loading models…</span>
                ) : availableModels.length > 0 ? (
                  <div className="model-select-wrap">
                    <select
                      aria-label={`${catalog.label} model`}
                      value={prefs.models[selectedKeyTab] || availableModels[0].id}
                      onChange={e =>
                        onChangePrefs({
                          ...prefs,
                          models: { ...prefs.models, [selectedKeyTab]: e.target.value },
                        })
                      }
                    >
                      {availableModels.map(m => (
                        <option key={m.id} value={m.id}>{m.label}</option>
                      ))}
                    </select>
                    <ChevronDown size={13} className="model-select-caret" aria-hidden="true" />
                  </div>
                ) : (
                  <span style={{ fontSize: '12px', color: '#7a8e99' }}>
                    {draftKey.trim() ? 'Waiting for models…' : 'Keys stay in your browser only'}
                  </span>
                )}

                <div className="model-account-actions">
                  {savedKeyForTab.trim() && (
                    <button
                      type="button"
                      className="model-ghost-btn"
                      onClick={() => {
                        setDraftKey('');
                        const nextKeys = { ...prefs.keys };
                        delete nextKeys[selectedKeyTab];
                        onChangePrefs({
                          ...prefs,
                          active: prefs.active === selectedKeyTab ? 'server' : prefs.active,
                          keys: nextKeys,
                        });
                      }}
                    >
                      Remove
                    </button>
                  )}
                  <button
                    type="button"
                    className="model-primary-btn"
                    disabled={!draftKey.trim() && !savedKeyForTab.trim()}
                    onClick={saveApiKey}
                  >
                    {isTabActive && draftKey.trim() === savedKeyForTab.trim() ? (
                      <><Check size={13} /> Active</>
                    ) : (
                      `Use ${catalog.label}`
                    )}
                  </button>
                </div>
              </div>
            </div>

            {prefs.active !== 'server' && (
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '10px', fontSize: '12px', color: '#5c727e' }}>
                <span>Using your {API_PROVIDER_CATALOG[prefs.active].label} API key.</span>
                <button
                  type="button"
                  className="model-ghost-btn"
                  onClick={() => onChangePrefs({ ...prefs, active: 'server' })}
                >
                  Switch to free built-in model
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
