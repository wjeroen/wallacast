import { useState } from 'react';
import { Check, Copy, ExternalLink } from 'lucide-react';
import { browserButton } from '../page-saver';

// The app installed on Android opens every link inside itself, in a window without Chrome's
// address bar and bookmarks (checked 2026-12-26 with Chrome 133), so the browser button cannot
// be tapped there. The link is copied instead.
const inAndroidApp = () =>
  window.matchMedia('(display-mode: standalone)').matches && /Android/i.test(navigator.userAgent);

/** Copies the browser button (page-saver.ts), and says what to do with it once it is copied.
 *  In Settings, and with `archiveUrl` in the Add tab after a save that failed. */
export function BrowserButton({ archiveUrl }: { archiveUrl?: string }) {
  const [copied, setCopied] = useState<'button' | 'link' | null>(null);

  const copy = async (what: 'button' | 'link', text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(what);
    } catch (err) {
      console.error('Failed to copy:', err);
      alert('Could not copy.');
    }
  };
  const label = (what: 'button' | 'link', text: string) =>
    copied === what ? <><Check size={14} /> Copied</> : <><Copy size={14} /> {text}</>;

  return (
    <div className="browser-button">
      <div className="browser-button-row">
        {archiveUrl && (inAndroidApp() ? (
          <button type="button" onClick={() => copy('link', archiveUrl)}>{label('link', 'Copy archive link')}</button>
        ) : (
          <a href={archiveUrl} target="_blank" rel="noopener noreferrer"><ExternalLink size={14} /> Open archived copy</a>
        ))}
        <button type="button" onClick={() => copy('button', browserButton(window.location.origin))}>
          {label('button', archiveUrl ? 'Copy browser button' : 'Copy')}
        </button>
      </div>
      {copied === 'button' && <p>Paste it as the address of a new browser bookmark, then tap it on the article.</p>}
      {copied === 'link' && <p>Open it in Chrome and tap your browser button.</p>}
    </div>
  );
}
