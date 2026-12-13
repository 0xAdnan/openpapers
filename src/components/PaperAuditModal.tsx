import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  AlertTriangle,
  Check,
  Code2,
  ExternalLink,
  FileText,
  HelpCircle,
  RefreshCw,
  Unplug,
  Upload,
  X,
} from 'lucide-react';
import type { AuditCategory, AuditVerdict, PaperAuditResponse } from '../../shared/research.ts';

const VERDICT_META: Record<AuditVerdict, { label: string; tone: string }> = {
  matched: { label: 'Matched in code', tone: 'matched' },
  differs: { label: 'Differs from paper', tone: 'differs' },
  unwired: { label: 'Unwired / stubbed', tone: 'unwired' },
  not_found: { label: 'Not found in repo', tone: 'not-found' },
  unverifiable: { label: 'Requires running code', tone: 'unverifiable' },
};

const CATEGORY_LABELS: Record<AuditCategory, string> = {
  architecture: 'Architecture',
  algorithm: 'Algorithm',
  hyperparameters: 'Hyperparameters',
  benchmarks: 'Benchmarks',
  data_weights: 'Data & models',
};

export interface PaperAuditModalProps {
  loading: boolean;
  error: string;
  paperTitle: string;
  data: PaperAuditResponse | null;
  hasPdf: boolean;
  onRunAudit: (options: { repoUrl?: string; refresh?: boolean }) => void;
  onUploadZip: (file: File) => void;
  onOpenPaperPage: (query: string, page?: number) => void;
  onClose: () => void;
}

export default function PaperAuditModal({
  loading,
  error,
  paperTitle,
  data,
  hasPdf,
  onRunAudit,
  onUploadZip,
  onOpenPaperPage,
  onClose,
}: PaperAuditModalProps) {
  const [repoInput, setRepoInput] = useState(data?.repo?.url ?? '');
  const [categoryFilter, setCategoryFilter] = useState<AuditCategory | 'all'>('all');
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (data?.repo?.url) setRepoInput(data.repo.url);
  }, [data?.repo?.url]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const filteredClaims = useMemo(() => {
    if (!data?.claims) return [];
    if (categoryFilter === 'all') return data.claims;
    return data.claims.filter(c => c.category === categoryFilter);
  }, [data, categoryFilter]);

  function handleRepoSubmit(event: FormEvent) {
    event.preventDefault();
    if (!repoInput.trim() || loading) return;
    onRunAudit({ repoUrl: repoInput.trim(), refresh: true });
  }

  return (
    <div
      className="pdf-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`Code verification for ${data?.paperTitle || paperTitle}`}
      onClick={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="audit-modal">
        <div className="audit-modal-head">
          <div className="audit-modal-title">
            <div className="eyebrow">PAPER VS. CODE VERIFICATION</div>
            <h2 title={data?.paperTitle || paperTitle}>{data?.paperTitle || paperTitle}</h2>
          </div>
          <div className="audit-head-actions">
            {data?.repo?.url && (
              <a href={data.repo.url} target="_blank" rel="noreferrer" className="research-pill-secondary">
                <Code2 size={13} />
                {data.repo.fullName}
                <ExternalLink size={11} />
              </a>
            )}
            {data?.repo?.url && (
              <button
                type="button"
                className="research-pill-secondary"
                disabled={loading}
                onClick={() => onRunAudit({ repoUrl: data.repo!.url, refresh: true })}
              >
                <RefreshCw size={12} />
                Re-run
              </button>
            )}
            <button type="button" className="icon-button" aria-label="Close code audit" onClick={onClose}>
              <X size={18} />
            </button>
          </div>
        </div>

        {/* Repository / Artifact URL or ZIP upload bar */}
        <form className="audit-repo-bar" onSubmit={handleRepoSubmit}>
          <input
            type="text"
            value={repoInput}
            onChange={e => setRepoInput(e.target.value)}
            placeholder="Paste GitHub, GitLab, Zenodo, project page, or .zip URL..."
            aria-label="Code repository or artifact URL"
            disabled={loading}
          />
          <button
            type="submit"
            className="research-pill-primary"
            style={{ minHeight: '34px', padding: '0 15px', fontSize: '12.5px' }}
            disabled={loading || !repoInput.trim()}
          >
            {loading ? 'Inspecting...' : 'Run audit'}
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".zip,application/zip"
            style={{ display: 'none' }}
            onChange={e => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) onUploadZip(file);
            }}
          />
          <button
            type="button"
            className="research-pill-secondary"
            disabled={loading}
            title="Upload a downloaded code .zip archive (e.g. from Figshare or local disk)"
            onClick={() => fileInputRef.current?.click()}
          >
            <Upload size={13} />
            Upload .zip
          </button>
        </form>

        {data?.discoveredRepos && data.discoveredRepos.length > 0 && (
          <div className="audit-discovered-row">
            <span>Links found in paper:</span>
            {data.discoveredRepos.slice(0, 5).map(url => (
              <div key={url} style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                <button
                  type="button"
                  className="research-action-pill"
                  disabled={loading}
                  onClick={() => {
                    setRepoInput(url);
                    onRunAudit({ repoUrl: url, refresh: true });
                  }}
                >
                  {url.replace(/^https?:\/\/(?:www\.)?/i, '').slice(0, 42)}
                </button>
                <a href={url} target="_blank" rel="noreferrer" aria-label={`Open ${url}`} style={{ color: 'var(--muted)' }}>
                  <ExternalLink size={11} />
                </a>
              </div>
            ))}
          </div>
        )}

        <div className="audit-modal-body">
          {loading && (
            <div className="audit-state-card">
              Reading paper claims, fetching repository files, and checking implementation against claims…
            </div>
          )}

          {!loading && error && (
            <div className="research-error-bar" style={{ marginTop: 0 }}>{error}</div>
          )}

          {!loading && data && !data.ok && (
            <div className="audit-state-card">
              <p>{data.overview}</p>
            </div>
          )}

          {!loading && data && data.ok && data.repo && (
            <>
              {data.warning && (
                <div className="research-entry-warning">{data.warning}</div>
              )}

              {/* Summary strip */}
              <div className="audit-summary-card">
                <div className="audit-counts">
                  <span className="audit-count-pill matched"><Check size={12} /> {data.summary.matched} Matched</span>
                  <span className="audit-count-pill differs"><AlertTriangle size={12} /> {data.summary.differs} Differs</span>
                  <span className="audit-count-pill unwired"><Unplug size={12} /> {data.summary.unwired} Unwired</span>
                  <span className="audit-count-pill not-found"><HelpCircle size={12} /> {data.summary.notFound} Not found</span>
                  {data.summary.unverifiable > 0 && (
                    <span className="audit-count-pill unverifiable">{data.summary.unverifiable} Needs execution</span>
                  )}
                </div>
                <p className="audit-overview">{data.overview}</p>
                <div className="audit-stats-line">
                  <span>{data.repo.filesInspected} of {data.repo.totalRepoFiles} files inspected</span>
                  <span>·</span>
                  <span>{data.repo.symbolsMapped} code symbols mapped</span>
                  {data.repo.languages.length > 0 && (
                    <>
                      <span>·</span>
                      <span>{data.repo.languages.slice(0, 4).join(', ')}</span>
                    </>
                  )}
                  <span>·</span>
                  <span>{data.paperSource === 'pdf' ? `${data.pdfPages}-page PDF` : 'Abstract only'}</span>
                </div>
              </div>

              {/* Category filters */}
              <div className="audit-filters">
                <div className="research-segmented" role="group" aria-label="Filter claims by category">
                  <button
                    type="button"
                    className={`research-filter-pill${categoryFilter === 'all' ? ' active' : ''}`}
                    onClick={() => setCategoryFilter('all')}
                  >
                    All ({data.claims.length})
                  </button>
                  {(['architecture', 'algorithm', 'hyperparameters', 'benchmarks', 'data_weights'] as const).map(cat => {
                    const count = data.claims.filter(c => c.category === cat).length;
                    if (!count) return null;
                    return (
                      <button
                        key={cat}
                        type="button"
                        className={`research-filter-pill${categoryFilter === cat ? ' active' : ''}`}
                        onClick={() => setCategoryFilter(cat)}
                      >
                        {CATEGORY_LABELS[cat]} ({count})
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Claim-by-claim cards */}
              <div className="audit-claims-list">
                {filteredClaims.map(claim => {
                  const meta = VERDICT_META[claim.verdict];
                  return (
                    <article key={claim.id} className="audit-claim-card">
                      <div className="audit-claim-col">
                        <div className="audit-claim-meta">
                          <span className="audit-cat-pill">{CATEGORY_LABELS[claim.category]}</span>
                          {claim.paperPage && (
                            hasPdf ? (
                              <button
                                type="button"
                                className="research-cite-btn"
                                onClick={() => onOpenPaperPage(claim.paperQuote || claim.claim, claim.paperPage ?? undefined)}
                              >
                                <FileText size={10} style={{ marginRight: '3px', verticalAlign: '-1px' }} />
                                Paper p. {claim.paperPage}
                              </button>
                            ) : (
                              <span className="audit-page-tag">Paper p. {claim.paperPage}</span>
                            )
                          )}
                        </div>
                        <div className="audit-claim-text">{claim.claim}</div>
                        {claim.paperQuote && (
                          <blockquote className="audit-paper-quote">“{claim.paperQuote}”</blockquote>
                        )}
                      </div>

                      <div className="audit-evidence-col">
                        <div className="audit-claim-meta">
                          <span className={`audit-verdict-pill ${meta.tone}`}>{meta.label}</span>
                        </div>
                        <p className="audit-explanation">{claim.explanation}</p>
                        {claim.evidence.length > 0 && (
                          <div className="audit-code-list">
                            {claim.evidence.map((ev, idx) => (
                              <div key={idx} className="audit-code-box">
                                <div className="audit-code-header">
                                  {ev.githubUrl ? (
                                    <a href={ev.githubUrl} target="_blank" rel="noreferrer">
                                      {ev.file}{ev.line ? `:${ev.line}` : ''}{ev.symbol ? ` · ${ev.symbol}` : ''}
                                      <ExternalLink size={11} style={{ marginLeft: '4px', verticalAlign: '-1px' }} />
                                    </a>
                                  ) : (
                                    <span>{ev.file}{ev.line ? `:${ev.line}` : ''}</span>
                                  )}
                                </div>
                                {ev.snippet && <pre className="audit-code-snippet">{ev.snippet}</pre>}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>

              {/* Inspected inventory disclosure */}
              {(data.entryPoints.length > 0 || data.configFiles.length > 0 || data.stubs.length > 0) && (
                <details className="research-trace">
                  <summary>
                    Repository inventory ({data.entryPoints.length} entry points · {data.configFiles.length} configs · {data.stubs.length} TODO/stub markers)
                  </summary>
                  <div className="audit-inventory-body">
                    {data.entryPoints.length > 0 && (
                      <div>
                        <strong>Entry points:</strong> {data.entryPoints.join(', ')}
                      </div>
                    )}
                    {data.configFiles.length > 0 && (
                      <div>
                        <strong>Configuration files:</strong> {data.configFiles.join(', ')}
                      </div>
                    )}
                    {data.stubs.length > 0 && (
                      <div>
                        <strong>TODO / NotImplemented markers:</strong>
                        <ul>
                          {data.stubs.slice(0, 8).map((s, idx) => (
                            <li key={idx}><code>{s.file}:{s.line}</code> — {s.text}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                </details>
              )}

              <p className="model-privacy-note">{data.limitations}</p>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
