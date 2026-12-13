import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, ExternalLink, Minus, Plus, X } from 'lucide-react';
import { GlobalWorkerOptions, Util, getDocument, type PDFDocumentProxy } from 'pdfjs-dist';
import type { LocatePassageResponse } from '../../shared/research.ts';

GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).toString();

interface HighlightRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface PdfTextItemLike {
  str: string;
  transform: number[];
  width: number;
  height: number;
}

const MATCH_STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'with', 'this', 'from', 'are', 'was', 'were',
  'have', 'has', 'had', 'not', 'but', 'our', 'can', 'into', 'also', 'their',
  'these', 'those', 'which', 'where', 'when', 'than', 'then', 'such', 'using',
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/(\p{L})-\s+(?=\p{L})/gu, '$1')
    .split(/[^a-z0-9]+/)
    .filter(t => t.length >= 3 && !MATCH_STOPWORDS.has(t));
}

function mergeLineRects(rects: HighlightRect[]): HighlightRect[] {
  if (!rects.length) return [];
  const sorted = [...rects].sort((a, b) => Math.round(a.y / 6) - Math.round(b.y / 6) || a.x - b.x);
  const merged: HighlightRect[] = [];
  for (const r of sorted) {
    const prev = merged.at(-1);
    if (
      prev &&
      Math.abs(prev.y - r.y) <= Math.max(prev.h, r.h) * 0.55 &&
      r.x <= prev.x + prev.w + 14 &&
      r.x >= prev.x - 6
    ) {
      const right = Math.max(prev.x + prev.w, r.x + r.w);
      const bottom = Math.max(prev.y + prev.h, r.y + r.h);
      prev.x = Math.min(prev.x, r.x);
      prev.y = Math.min(prev.y, r.y);
      prev.w = right - prev.x;
      prev.h = bottom - prev.y;
    } else {
      merged.push({ ...r });
    }
  }
  return merged;
}

function computeHighlightRects(
  rawItems: unknown[],
  viewport: { transform: number[]; scale: number },
  quote: string,
  terms: string[],
): HighlightRect[] {
  const items = rawItems.filter(
    (item): item is PdfTextItemLike =>
      Boolean(item && typeof item === 'object' && 'str' in item && typeof (item as PdfTextItemLike).str === 'string' && (item as PdfTextItemLike).str.trim().length > 0 && Array.isArray((item as PdfTextItemLike).transform)),
  );
  if (!items.length) return [];

  const quoteTokens = new Set(tokenize(quote));
  const termTokens = new Set(terms.map(t => t.toLowerCase()).filter(t => t.length >= 3));
  const targetTokens = quoteTokens.size >= 3 ? quoteTokens : termTokens;
  if (!targetTokens.size) return [];

  const itemTokens = items.map(it => tokenize(it.str));

  // Find the highest-density contiguous passage window matching the quote
  let bestStart = -1;
  let bestEnd = -1;
  let bestScore = 0;

  if (quoteTokens.size >= 3) {
    const maxSpan = Math.min(items.length, 32);
    for (let start = 0; start < items.length; start++) {
      if (!itemTokens[start].some(t => quoteTokens.has(t))) continue;
      const seen = new Set<string>();
      let hits = 0;
      let totalWords = 0;
      let lastHitIdx = start;
      for (let end = start; end < Math.min(items.length, start + maxSpan); end++) {
        const toks = itemTokens[end];
        totalWords += Math.max(1, toks.length);
        let itemMatched = false;
        for (const t of toks) {
          if (quoteTokens.has(t)) {
            seen.add(t);
            hits++;
            itemMatched = true;
          }
        }
        if (itemMatched) lastHitIdx = end;
        if (seen.size >= 3) {
          const coverage = seen.size / Math.min(quoteTokens.size, 22);
          const density = hits / Math.max(1, totalWords);
          const score = seen.size * 2.2 + coverage * 12 + density * 6;
          if (score > bestScore) {
            bestScore = score;
            bestStart = start;
            bestEnd = lastHitIdx;
          }
        }
      }
    }
  }

  const chosenIndices: number[] = [];
  if (bestStart >= 0 && bestEnd >= bestStart && bestScore >= 7) {
    for (let i = bestStart; i <= bestEnd; i++) chosenIndices.push(i);
  } else {
    // Fallback: highlight items containing the key query terms
    for (let i = 0; i < items.length; i++) {
      if (itemTokens[i].some(t => targetTokens.has(t))) chosenIndices.push(i);
    }
  }

  const rects: HighlightRect[] = [];
  for (const idx of chosenIndices) {
    const item = items[idx];
    const tx = Util.transform(viewport.transform, item.transform);
    const fontHeight = Math.hypot(tx[2], tx[3]) || (item.height * viewport.scale) || 11;
    const w = Math.max(6, item.width * viewport.scale);
    const h = Math.max(10, fontHeight * 1.18);
    rects.push({
      x: tx[4] - 2,
      y: tx[5] - fontHeight * 0.9,
      w: w + 4,
      h,
    });
  }
  return mergeLineRects(rects);
}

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
  const firstHighlightRef = useRef<HTMLDivElement>(null);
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

      if (activeMatch && (activeMatch.quote || activeMatch.terms.length)) {
        const textContent = await page.getTextContent();
        if (cancelled) return;
        const rects = computeHighlightRects(textContent.items, viewport, activeMatch.quote, activeMatch.terms);
        setHighlights(rects);
        if (rects.length) {
          setTimeout(() => {
            firstHighlightRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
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
  }, [pdfReady, pageNumber, scale, activeMatch]);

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
              {highlights.length > 0 && (
                <button
                  type="button"
                  className="text-button"
                  style={{ fontSize: '11.5px', marginLeft: '6px' }}
                  onClick={() => firstHighlightRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })}
                >
                  Jump to highlight
                </button>
              )}
            </div>
            {activeMatch?.quote && (
              <div className="pdf-match-quote" title={activeMatch.quote}>
                “{activeMatch.quote.slice(0, 220)}{activeMatch.quote.length > 220 ? '…' : ''}”
              </div>
            )}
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
                {highlights.map((rect, idx) => (
                  <div
                    key={idx}
                    ref={idx === 0 ? firstHighlightRef : undefined}
                    className="pdf-highlight-mark"
                    style={{
                      left: `${rect.x}px`,
                      top: `${rect.y}px`,
                      width: `${rect.w}px`,
                      height: `${rect.h}px`,
                    }}
                  />
                ))}
              </div>
              {rendering && <div className="pdf-rendering-pill">Rendering page {pageNumber}...</div>}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
