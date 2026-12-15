import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, ExternalLink, Minus, Plus, X } from 'lucide-react';
import { GlobalWorkerOptions, Util, getDocument, type PDFDocumentProxy } from 'pdfjs-dist';
import type { LocatePassageResponse, LocatePassageSpan } from '../../shared/research.ts';
import { computeMultiSpanHighlightRects, type HighlightRect } from '../../shared/pdf-highlight.ts';

GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).toString();

export interface PaperPdfViewerProps {
  loading: boolean;
  error: string;
  title: string;
  externalUrl: string | null;
  data: LocatePassageResponse | null;
  onClose: () => void;
}

export default function PaperPdfViewer({
  loading,
  error,
  title,
  externalUrl,
  data,
  onClose,
}: PaperPdfViewerProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const spanRefs = useRef<Record<number, HTMLDivElement | null>>({});
  const pdfDocRef = useRef<PDFDocumentProxy | null>(null);

  const [pdfReady, setPdfReady] = useState(false);
  const [pdfError, setPdfError] = useState('');
  const [numPages, setNumPages] = useState(0);
  const [pageNumber, setPageNumber] = useState(1);
  const [scale, setScale] = useState(1.25);
  const [pageSize, setPageSize] = useState({ width: 0, height: 0 });
  const [highlights, setHighlights] = useState<HighlightRect[]>([]);
  const [rendering, setRendering] = useState(false);

  const activeMatch = useMemo(() => {
    if (!data) return null;
    return data.matches.find(m => m.page === pageNumber) ?? (pageNumber === data.page ? { page: data.page, quote: data.quote, terms: data.terms, score: 1 } : null);
  }, [data, pageNumber]);

  const activeSpans = useMemo<LocatePassageSpan[]>(() => {
    if (!activeMatch) return [];
    if (activeMatch.spans?.length) return activeMatch.spans;
    if (activeMatch.quote || activeMatch.terms.length) {
      return [{ role: 'primary', label: 'Evidence', quote: activeMatch.quote, terms: activeMatch.terms }];
    }
    return [];
  }, [activeMatch]);

  const highlightedSpanIndices = useMemo(
    () => [...new Set(highlights.map(h => h.spanIndex))].sort((a, b) => a - b),
    [highlights],
  );

  // Close on Escape
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Load PDF document when located (always reset stale page counts on new/failed load)
  useEffect(() => {
    if (!data?.ok || !data.pdfApiUrl) {
      setPdfReady(false);
      setNumPages(0);
      setPageNumber(1);
      setHighlights([]);
      setPdfError('');
      return;
    }
    let cancelled = false;
    setPdfReady(false);
    setNumPages(0);
    setPdfError('');
    setPageNumber(data.page || 1);

    const task = getDocument({ url: data.pdfApiUrl });
    task.promise
      .then(doc => {
        if (cancelled) {
          void doc.cleanup();
          return;
        }
        void pdfDocRef.current?.cleanup();
        pdfDocRef.current = doc;
        setNumPages(doc.numPages);
        setPageNumber(Math.max(1, Math.min(doc.numPages, data.page || 1)));
        setPdfReady(true);
      })
      .catch(err => {
        if (!cancelled) {
          setPdfError(err instanceof Error ? err.message : 'Could not render this PDF.');
        }
      });

    return () => {
      cancelled = true;
      void task.destroy();
    };
  }, [data]);

  useEffect(() => () => {
    void pdfDocRef.current?.cleanup();
    pdfDocRef.current = null;
  }, []);

  // Render current page + compute yellow highlight boxes
  useEffect(() => {
    const doc = pdfDocRef.current;
    const canvas = canvasRef.current;
    if (!pdfReady || !doc || !canvas) return;
    let cancelled = false;
    let renderTask: { cancel: () => void; promise: Promise<void> } | null = null;

    setRendering(true);
    setHighlights([]);
    spanRefs.current = {};

    doc.getPage(pageNumber).then(async page => {
      if (cancelled) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const viewport = page.getViewport({ scale });
      setPageSize({ width: viewport.width, height: viewport.height });

      canvas.width = Math.floor(viewport.width * dpr);
      canvas.height = Math.floor(viewport.height * dpr);
      canvas.style.width = `${viewport.width}px`;
      canvas.style.height = `${viewport.height}px`;

      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      renderTask = page.render({ canvasContext: ctx, canvas, viewport });
      await renderTask.promise;
      if (cancelled) return;

      if (activeSpans.length) {
        const textContent = await page.getTextContent();
        if (cancelled) return;
        const rects = computeMultiSpanHighlightRects(
          textContent.items,
          { scale: viewport.scale, transformItem: itemTransform => Util.transform(viewport.transform, itemTransform) },
          activeSpans,
        );
        setHighlights(rects);
        if (rects.length) {
          setTimeout(() => {
            spanRefs.current[0]?.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }, 50);
        }
      }
      setRendering(false);
    }).catch(() => {
      if (!cancelled) setRendering(false);
    });

    return () => {
      cancelled = true;
      try { renderTask?.cancel(); } catch { /* ignore */ }
    };
  }, [pdfReady, pageNumber, scale, activeSpans]);

  const effectiveExternal = data?.externalPdfUrl ?? externalUrl;

  return (
    <div
      className="pdf-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`Paper reader: ${data?.title || title}`}
      onClick={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="pdf-modal">
        <div className="pdf-modal-header">
          <div className="pdf-modal-title">
            <strong title={data?.title || title}>{data?.title || title}</strong>
            {numPages > 0 && (
              <span>Page {pageNumber} of {numPages}</span>
            )}
          </div>

          <div className="pdf-modal-controls">
            {numPages > 0 && (
              <>
                <button
                  type="button"
                  className="research-inline-btn"
                  disabled={pageNumber <= 1}
                  aria-label="Previous page"
                  onClick={() => setPageNumber(p => Math.max(1, p - 1))}
                >
                  <ChevronLeft size={14} />
                </button>
                <button
                  type="button"
                  className="research-inline-btn"
                  disabled={pageNumber >= numPages}
                  aria-label="Next page"
                  onClick={() => setPageNumber(p => Math.min(numPages, p + 1))}
                >
                  <ChevronRight size={14} />
                </button>
                <button
                  type="button"
                  className="research-inline-btn"
                  aria-label="Zoom out"
                  onClick={() => setScale(s => Math.max(0.75, Number((s - 0.2).toFixed(2))))}
                >
                  <Minus size={13} />
                </button>
                <span className="pdf-zoom-label">{Math.round(scale * 100)}%</span>
                <button
                  type="button"
                  className="research-inline-btn"
                  aria-label="Zoom in"
                  onClick={() => setScale(s => Math.min(2.4, Number((s + 0.2).toFixed(2))))}
                >
                  <Plus size={13} />
                </button>
              </>
            )}
            {effectiveExternal && (
              <a
                href={effectiveExternal}
                target="_blank"
                rel="noreferrer"
                className="research-inline-btn"
              >
                Original PDF <ExternalLink size={12} />
              </a>
            )}
            <button type="button" className="icon-button" aria-label="Close paper reader" onClick={onClose}>
              <X size={18} />
            </button>
          </div>
        </div>

        {data?.ok && data.matches.length > 0 && (
          <div className="pdf-match-bar">
            <div className="pdf-match-pages">
              <span>Matched pages:</span>
              {data.matches.map(m => (
                <button
                  key={m.page}
                  type="button"
                  className={`research-action-pill${pageNumber === m.page ? ' active' : ''}`}
                  onClick={() => setPageNumber(m.page)}
                >
                  p. {m.page}
                </button>
              ))}
              {highlightedSpanIndices.length === 1 && (
                <button
                  type="button"
                  className="text-button"
                  style={{ fontSize: '11.5px', marginLeft: '6px' }}
                  onClick={() => spanRefs.current[highlightedSpanIndices[0]]?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
                >
                  Jump to highlight
                </button>
              )}
              {highlightedSpanIndices.length > 1 && (
                <span className="pdf-match-jumps">
                  <span>Highlighted on page:</span>
                  {highlightedSpanIndices.map(spanIdx => {
                    const sp = activeSpans[spanIdx];
                    const label = sp?.label || (sp?.role === 'footnote' ? 'Footnote' : sp?.role === 'caveat' ? 'Caveat' : spanIdx === 0 ? 'Evidence' : `Match ${spanIdx + 1}`);
                    return (
                      <button
                        key={spanIdx}
                        type="button"
                        className={`pdf-jump-pill${sp?.role === 'footnote' || sp?.role === 'caveat' ? ' is-qualifier' : ''}`}
                        onClick={() => spanRefs.current[spanIdx]?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
                      >
                        {label}
                      </button>
                    );
                  })}
                </span>
              )}
            </div>
            {activeMatch?.quote && (
              <div className="pdf-match-quote" title={activeMatch.quote}>
                “{activeMatch.quote.slice(0, 220)}{activeMatch.quote.length > 220 ? '…' : ''}”
              </div>
            )}
            {activeSpans.slice(1).map((sp, i) => (
              <div key={i} className="pdf-match-qualifier" title={sp.quote}>
                <span className="pdf-match-qualifier-tag">
                  {sp.label || (sp.role === 'footnote' ? 'Footnote' : sp.role === 'caveat' ? 'Caveat' : 'Related')}
                </span>
                <span>“{sp.quote.slice(0, 200)}{sp.quote.length > 200 ? '…' : ''}”</span>
              </div>
            ))}
          </div>
        )}

        <div className="pdf-modal-body" ref={scrollRef}>
          {loading && (
            <div className="pdf-modal-state">Loading paper PDF and locating matching passage...</div>
          )}
          {!loading && (error || pdfError || (data && !data.ok)) && (
            <div className="pdf-modal-state pdf-modal-error">
              <p>{error || pdfError || data?.reason || 'Could not open this paper PDF.'}</p>
              {effectiveExternal && (
                <a href={effectiveExternal} target="_blank" rel="noreferrer" className="secondary small" style={{ marginTop: '10px' }}>
                  Open original PDF in new tab <ExternalLink size={14} />
                </a>
              )}
            </div>
          )}
          {!loading && data?.ok && !pdfError && (
            <div
              className="pdf-page-frame"
              style={{
                width: pageSize.width || undefined,
                height: pageSize.height || undefined,
              }}
            >
              <canvas ref={canvasRef} className="pdf-page-canvas" />
              <div className="pdf-highlight-layer" aria-hidden="true">
                {(() => {
                  const seenSpans = new Set<number>();
                  return highlights.map((rect, idx) => {
                    const isFirstForSpan = !seenSpans.has(rect.spanIndex);
                    if (isFirstForSpan) seenSpans.add(rect.spanIndex);
                    const isQualifier = rect.role === 'footnote' || rect.role === 'caveat';
                    return (
                      <div
                        key={idx}
                        ref={isFirstForSpan ? el => { spanRefs.current[rect.spanIndex] = el; } : undefined}
                        className={`pdf-highlight-mark${isQualifier ? ' pdf-highlight-mark--qualifier' : ''}`}
                        data-span-role={rect.role}
                        style={{
                          left: `${rect.x}px`,
                          top: `${rect.y}px`,
                          width: `${rect.w}px`,
                          height: `${rect.h}px`,
                        }}
                      />
                    );
                  });
                })()}
              </div>
              {rendering && <div className="pdf-rendering-pill">Rendering page {pageNumber}...</div>}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
