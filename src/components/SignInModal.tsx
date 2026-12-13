import { useEffect } from 'react';
import { KeyRound, X } from 'lucide-react';

export interface SignInModalProps {
  googleEnabled: boolean;
  googleDisabledReason?: string | null;
  error?: string;
  reason?: string;
  freeDailyLimit?: number;
  onGoogleSignIn: () => void;
  onUseApiKey: () => void;
  onClose: () => void;
}

export default function SignInModal({
  googleEnabled,
  googleDisabledReason,
  error,
  reason,
  freeDailyLimit = 0,
  onGoogleSignIn,
  onUseApiKey,
  onClose,
}: SignInModalProps) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div
      className="model-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Sign in to Open Papers"
      onClick={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="signin-modal">
        <div className="signin-art" aria-hidden="true">
          <svg viewBox="0 0 260 280" className="signin-art-svg">
            <g fill="none" stroke="#9eb8c7" strokeWidth="1.2" strokeOpacity="0.55">
              <path d="M58 192 Q 95 130 132 74" />
              <path d="M132 74 Q 175 118 202 174" />
              <path d="M58 192 Q 130 198 202 174" />
              <path d="M132 74 Q 112 135 128 158" />
              <path d="M128 158 Q 168 155 202 174" />
              <path d="M58 192 Q 90 170 128 158" />
              <path d="M132 74 Q 166 72 194 94" />
              <path d="M58 192 Q 46 146 66 112" />
              <path d="M66 112 Q 96 90 132 74" />
              <path d="M128 158 Q 124 202 146 226" />
              <path d="M146 226 Q 178 206 202 174" />
            </g>
            <circle cx="132" cy="74" r="14" fill="#267f83" fillOpacity="0.88" />
            <circle cx="58" cy="192" r="17" fill="#005082" fillOpacity="0.9" />
            <circle cx="202" cy="174" r="12" fill="#339b9e" fillOpacity="0.88" />
            <circle cx="128" cy="158" r="9.5" fill="#7a306c" fillOpacity="0.82" />
            <circle cx="66" cy="112" r="7" fill="#73babc" />
            <circle cx="194" cy="94" r="6.5" fill="#73babc" />
            <circle cx="146" cy="226" r="7.5" fill="#4f7a92" />
          </svg>
        </div>

        <div className="signin-panel">
          <button
            type="button"
            className="signin-close"
            aria-label="Close sign in"
            onClick={onClose}
          >
            <X size={17} />
          </button>

          <div className="signin-brand">
            <svg viewBox="0 0 36 38" width="26" height="28" aria-hidden="true">
              <path d="M7 29L22 8L29 25L7 29" fill="none" stroke="#005082" strokeWidth="1.6" />
              <circle cx="7" cy="29" r="5.5" fill="#339b9e" />
              <circle cx="22" cy="8" r="4.5" fill="#73babc" />
              <circle cx="29" cy="25" r="4" fill="#267f83" />
            </svg>
            <span>OPEN PAPERS</span>
          </div>

          {reason && <p className="signin-reason">{reason}</p>}

          <div className="signin-actions">
            <button
              type="button"
              className="signin-google-btn"
              disabled={!googleEnabled}
              onClick={onGoogleSignIn}
            >
              <svg width="17" height="17" viewBox="0 0 24 24" aria-hidden="true">
                <path fill="#4285F4" d="M23.49 12.27c0-.79-.07-1.54-.2-2.27H12v4.3h6.45a5.52 5.52 0 0 1-2.39 3.62v3h3.87c2.26-2.09 3.56-5.16 3.56-8.65z" />
                <path fill="#34A853" d="M12 24c3.24 0 5.95-1.07 7.93-2.91l-3.87-3c-1.07.72-2.45 1.15-4.06 1.15-3.12 0-5.77-2.11-6.72-4.95H1.28v3.09A12 12 0 0 0 12 24z" />
                <path fill="#FBBC05" d="M5.28 14.29A7.18 7.18 0 0 1 4.9 12c0-.79.14-1.56.38-2.29V6.62H1.28A12 12 0 0 0 0 12c0 1.94.46 3.77 1.28 5.38l4-3.09z" />
                <path fill="#EA4335" d="M12 4.76c1.76 0 3.34.61 4.58 1.8l3.44-3.44C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.28 6.62l4 3.09C6.23 6.87 8.88 4.76 12 4.76z" />
              </svg>
              <span>Continue with Google</span>
            </button>

            {error ? (
              <div className="signin-error" role="alert">{error}</div>
            ) : !googleEnabled && googleDisabledReason ? (
              <div className="signin-note" role="status">{googleDisabledReason}</div>
            ) : (
              <div className="signin-meta">
                {freeDailyLimit > 0 ? `${freeDailyLimit} free messages/day · synced history` : 'Free to use · synced history'}
              </div>
            )}

            <div className="signin-divider"><span>or</span></div>

            <button
              type="button"
              className="signin-key-btn"
              onClick={onUseApiKey}
            >
              <KeyRound size={15} />
              <span>Use your own API key</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
