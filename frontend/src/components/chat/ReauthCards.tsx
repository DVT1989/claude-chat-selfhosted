'use client';

import { useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useTranslations } from '@/lib/i18n';

/** Where the user re-links an expired Claude account (ClaudeAccounts reads reauth, terug and the #acc-<slot> anchor). */
export const reauthHref = (slot: number, conversationId: string) =>
  `/settings/claude?reauth=${slot}&terug=${encodeURIComponent(conversationId)}#acc-${slot}`;

/** Keeps its children mounted for the 200 ms collapse after `show` goes false (grid rows + fade, see .rx-fold). */
export function ReauthFold({ show, children }: { show: boolean; children: ReactNode }) {
  const [mounted, setMounted] = useState(show);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (show) {
      setMounted(true);
      const id = requestAnimationFrame(() => requestAnimationFrame(() => setOpen(true)));
      return () => cancelAnimationFrame(id);
    }
    setOpen(false);
    const id = setTimeout(() => setMounted(false), 220);
    return () => clearTimeout(id);
  }, [show]);
  if (!mounted) return null;
  return <div className={open ? 'rx-fold is-open' : 'rx-fold'}><div>{children}</div></div>;
}

const WarnIcon = () => (
  <svg className="rx-ico" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M12 9v4m0 4h.01M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
  </svg>
);

/** Replaces the red error card when the run failed on an expired Claude login. */
export function ReauthCard({ show, slot, email, conversationId, onGo, onLater }: {
  show: boolean; slot: number; email: string | null; conversationId: string; onGo: () => void; onLater: () => void;
}) {
  const tr = useTranslations('chat');
  return (
    <ReauthFold show={show}>
      <div className="rx-card" role="alert">
        <WarnIcon />
        <div className="rx-txt">
          <p className="rx-title">{tr('reauthTitle')}</p>
          <p className="rx-body">{email ? tr('reauthBody', { email }) : tr('reauthBodyNoMail')}</p>
          <div className="rx-actions">
            <Link href={reauthHref(slot, conversationId)} onClick={onGo} className="rx-btn rx-primary">{tr('reauthAction')}</Link>
            <button type="button" onClick={onLater} className="rx-btn rx-ghost">{tr('reauthLater')}</button>
          </div>
        </div>
      </div>
    </ReauthFold>
  );
}

/** Compact version above the composer: every account in use has an expired login. */
export function ReauthBanner({ show, slot, email, conversationId, onGo }: {
  show: boolean; slot: number; email: string | null; conversationId: string; onGo: () => void;
}) {
  const tr = useTranslations('chat');
  return (
    <ReauthFold show={show}>
      <div className="rx-card rx-compact mb-2">
        <WarnIcon />
        <p className="rx-body rx-grow">{email ? tr('reauthBannerBody', { email }) : tr('reauthTitle')}</p>
        <Link href={reauthHref(slot, conversationId)} onClick={onGo} className="rx-btn rx-primary">{tr('reauthAction')}</Link>
      </div>
    </ReauthFold>
  );
}

/** Back from the settings with a working login: offer to send the text again. */
export function ReauthDone({ show, onResend, onClose }: { show: boolean; onResend: () => void; onClose: () => void }) {
  const tr = useTranslations('chat');
  return (
    <ReauthFold show={show}>
      <div className="rx-card rx-compact rx-ok mb-2" role="status">
        <svg className="rx-ico" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="m5 12 5 5 9-10" /></svg>
        <p className="rx-body rx-grow">{tr('reauthDone')}</p>
        <button type="button" onClick={onResend} className="rx-btn rx-primary">{tr('reauthResend')}</button>
        <button type="button" onClick={onClose} className="rx-btn rx-ghost">{tr('reauthLater')}</button>
      </div>
    </ReauthFold>
  );
}
