import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, AtSign, ChevronDown, Square, X } from 'lucide-react';
import type { ResearchCommunity, ResearchPaper } from '../../shared/research.ts';

export interface ComposerAttachment {
  id: string;
  kind: 'paper' | 'theme';
  label: string;
  subtitle?: string;
  searchText?: string;
}

export interface ResearchComposerProps {
  value: string;
  onChange: (next: string) => void;
  onSubmit: (attachments: ComposerAttachment[]) => void;
  onStop: () => void;
  busy: boolean;
  papers: ResearchPaper[];
  communities: ResearchCommunity[];
  selectedPaper: ResearchPaper | null;
  reasoning: 'quick' | 'balanced' | 'deep';
  onChangeReasoning: (next: 'quick' | 'balanced' | 'deep') => void;
  modelLabel: string;
  modelConnected: boolean;
  onOpenModels: () => void;
}

function shortAuthor(paper: ResearchPaper): string {
  const first = paper.authors[0]?.trim();
  if (!first) return 'Paper';
  const surname = first.includes(',') ? first.split(',')[0].trim() : (first.split(/\s+/).at(-1) ?? first);
  return `${surname} ${paper.year ?? 'n.d.'}`;
}

function findAtTrigger(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const idx = before.lastIndexOf('@');
  if (idx < 0) return null;
  if (idx > 0 && !/\s/.test(before[idx - 1])) return null;
  const query = before.slice(idx + 1);
  if (/\s{2,}|\n/.test(query) || query.length > 40) return null;
  return { start: idx, query };
}

export default function ResearchComposer({
  value,
  onChange,
  onSubmit,
  onStop,
  busy,
  papers,
  communities,
  selectedPaper,
  reasoning,
  onChangeReasoning,
  modelLabel,
  modelConnected,
  onOpenModels,
}: ResearchComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [dismissedSelectedId, setDismissedSelectedId] = useState<string | null>(null);
  const [caret, setCaret] = useState(0);
  const [pickerOpenManual, setPickerOpenManual] = useState(false);
  const [dismissedAtStart, setDismissedAtStart] = useState<number | null>(null);
  const [highlightIdx, setHighlightIdx] = useState(0);

  // Reset dismissal when the user picks a different paper on the map
  useEffect(() => {
    setDismissedSelectedId(null);
  }, [selectedPaper?.id]);

  // Auto-resize textarea cleanly
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(180, Math.max(44, el.scrollHeight))}px`;
  }, [value]);

  const mentionableItems = useMemo<ComposerAttachment[]>(() => {
    const paperItems: ComposerAttachment[] = papers.map(p => ({
      id: p.id,
      kind: 'paper',
      label: shortAuthor(p),
      subtitle: p.title,
      searchText: `${shortAuthor(p)} ${p.authors.join(' ')} ${p.year ?? ''} ${p.title} ${p.id}`.toLowerCase(),
    }));
    const themeItems: ComposerAttachment[] = communities.slice(0, 16).map(c => ({
      id: `theme:${c.id}`,
      kind: 'theme',
      label: c.label,
      subtitle: `${c.paperIds.length} papers`,
      searchText: `${c.label} ${c.topLabels.join(' ')}`.toLowerCase(),
    }));
    return [...paperItems, ...themeItems];
  }, [papers, communities]);

  const atMatch = findAtTrigger(value, caret);
  const activeMention = atMatch && atMatch.start !== dismissedAtStart ? atMatch : null;
  const showMenu = Boolean(activeMention) || pickerOpenManual;
  const searchNeedle = (activeMention?.query ?? '').trim().toLowerCase();

  const filteredItems = useMemo(() => {
    const attachedIds = new Set(attachments.map(a => a.id));
    return mentionableItems
      .filter(item => !attachedIds.has(item.id))
      .filter(item => !searchNeedle || (item.searchText ?? `${item.label} ${item.subtitle ?? ''}`.toLowerCase()).includes(searchNeedle))
      .slice(0, 40);
  }, [mentionableItems, attachments, searchNeedle]);

  useEffect(() => {
    setHighlightIdx(0);
  }, [searchNeedle, showMenu]);

  const activeAnchorChip: ComposerAttachment | null =
    selectedPaper &&
    selectedPaper.id !== dismissedSelectedId &&
    !attachments.some(a => a.id === selectedPaper.id)
      ? { id: selectedPaper.id, kind: 'paper', label: shortAuthor(selectedPaper), subtitle: selectedPaper.title }
      : null;

  const effectiveAttachments = activeAnchorChip ? [activeAnchorChip, ...attachments] : attachments;

  function pickItem(item: ComposerAttachment) {
    setAttachments(prev => (prev.some(a => a.id === item.id) ? prev : [...prev, item]));
    if (activeMention) {
      const before = value.slice(0, activeMention.start);
      const after = value.slice(caret);
      const inserted = `@${item.label} `;
      const nextText = `${before}${inserted}${after}`;
      onChange(nextText);
      const nextPos = before.length + inserted.length;
      setCaret(nextPos);
      setTimeout(() => {
        textareaRef.current?.focus();
        textareaRef.current?.setSelectionRange(nextPos, nextPos);
      }, 0);
    } else {
      setPickerOpenManual(false);
      textareaRef.current?.focus();
    }
  }

  function removeAttachment(item: ComposerAttachment) {
    if (activeAnchorChip && item.id === activeAnchorChip.id) {
      setDismissedSelectedId(selectedPaper?.id ?? null);
    } else {
      setAttachments(prev => prev.filter(a => a.id !== item.id));
    }
  }

  function triggerSend() {
    if (busy || value.trim().length < 2) return;
    const toSend = effectiveAttachments;
    setAttachments([]);
    setPickerOpenManual(false);
    onSubmit(toSend);
  }

  const canSend = value.trim().length >= 2 && !busy;

  return (
    <div className="composer-wrap">
      {showMenu && (
        <div className="composer-mention-menu" role="listbox" aria-label="Mention a paper or theme">
          <div className="composer-mention-head">
            <span>Reference a paper or theme</span>
            {pickerOpenManual && (
              <button type="button" aria-label="Close picker" onClick={() => setPickerOpenManual(false)}>
                <X size={13} />
              </button>
            )}
          </div>
          {filteredItems.length === 0 ? (
            <div className="composer-mention-empty">No matching paper or theme.</div>
          ) : (
            filteredItems.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={idx === highlightIdx}
                className={`composer-mention-item${idx === highlightIdx ? ' active' : ''}`}
                onMouseDown={e => {
                  e.preventDefault();
                  pickItem(item);
                }}
                onMouseEnter={() => setHighlightIdx(idx)}
              >
                <span className="composer-mention-kind">{item.kind === 'paper' ? 'Paper' : 'Theme'}</span>
                <span className="composer-mention-text">
                  <strong>{item.label}</strong>
                  {item.subtitle && <small>{item.subtitle}</small>}
                </span>
              </button>
            ))
          )}
        </div>
      )}

      <div className="composer-card">
        {effectiveAttachments.length > 0 && (
          <div className="composer-chips">
            {effectiveAttachments.map(item => (
              <span
                key={item.id}
                className={`composer-chip${activeAnchorChip?.id === item.id ? ' anchored' : ''}`}
                title={item.subtitle || item.label}
              >
                <span>{item.kind === 'paper' ? `@${item.label}` : item.label}</span>
                <button
                  type="button"
                  aria-label={`Remove ${item.label}`}
                  onClick={() => removeAttachment(item)}
                >
                  <X size={11} />
                </button>
              </span>
            ))}
          </div>
        )}

        <textarea
          ref={textareaRef}
          rows={1}
          value={value}
          onChange={e => {
            onChange(e.target.value);
            setCaret(e.target.selectionStart ?? e.target.value.length);
            setDismissedAtStart(null);
          }}
          onSelect={e => setCaret(e.currentTarget.selectionStart ?? value.length)}
          onKeyDown={e => {
            if (showMenu && filteredItems.length > 0) {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setHighlightIdx(i => (i + 1) % filteredItems.length);
                return;
              }
              if (e.key === 'ArrowUp') {
                e.preventDefault();
                setHighlightIdx(i => (i - 1 + filteredItems.length) % filteredItems.length);
                return;
              }
              if (e.key === 'Enter' || e.key === 'Tab') {
                e.preventDefault();
                pickItem(filteredItems[highlightIdx]);
                return;
              }
              if (e.key === 'Escape') {
                e.preventDefault();
                setPickerOpenManual(false);
                if (activeMention) setDismissedAtStart(activeMention.start);
                return;
              }
            }
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              triggerSend();
            }
          }}
          placeholder={
            activeAnchorChip
              ? `Ask about ${activeAnchorChip.label}, or type @ to compare papers...`
              : 'Ask about this topic, or type @ to mention a paper...'
          }
          aria-label="Ask a question about this topic"
          maxLength={800}
          className="composer-textarea"
        />

        <div className="composer-bar">
          <div className="composer-bar-left">
            <button
              type="button"
              className={`composer-icon-pill${pickerOpenManual ? ' active' : ''}`}
              title="Mention a paper or theme (@)"
              aria-label="Mention a paper or theme"
              onClick={() => setPickerOpenManual(v => !v)}
            >
              <AtSign size={14} />
            </button>
            <label className="op-home-subtle-select" title="Reasoning depth and PDF inspection">
              <select
                aria-label="Reasoning level"
                value={reasoning}
                onChange={e => onChangeReasoning(e.target.value as 'quick' | 'balanced' | 'deep')}
              >
                <option value="quick">Quick</option>
                <option value="balanced">Balanced</option>
                <option value="deep">Deep</option>
              </select>
            </label>
          </div>

          <div className="composer-bar-right">
            <button
              type="button"
              className="composer-model-btn"
              onClick={onOpenModels}
              title="Choose model or sign in"
            >
              {modelConnected && <span className="model-dot" aria-hidden="true" />}
              <span>{modelLabel}</span>
              <ChevronDown size={12} />
            </button>

            {busy ? (
              <button
                type="button"
                className="composer-stop-btn"
                onClick={onStop}
                aria-label="Stop response"
                title="Stop"
              >
                <Square size={12} fill="currentColor" />
              </button>
            ) : (
              <button
                type="button"
                className="composer-send-btn"
                disabled={!canSend}
                onClick={triggerSend}
                aria-label="Send question"
                title="Send (Enter)"
              >
                <ArrowUp size={15} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
