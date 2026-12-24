'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { teamsApi } from '@/lib/api';
import { useLocale, useTranslations } from '@/lib/i18n';
import { NavIcons } from '@/components/navItems';
import { ConfirmInline } from '@/components/settings/ui';
import type { Team } from '@/types';
import type { TeamFilesState } from './TeamFiles';

const svg = { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, className: 'kn-i' } as const;
const IcLink = <svg {...svg}><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" /></svg>;
const IcInfo = <svg {...svg}><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></svg>;

/** "**bold**" in a translation becomes <b>. */
function rich(s: string): ReactNode[] {
  return s.split('**').map((p, i) => (i % 2 ? <b key={i}>{p}</b> : p));
}
const ms = (v: number | string) => (typeof v === 'number' ? v : Date.parse(v));
const mmss = (left: number) => { const s = Math.max(0, Math.ceil(left / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

/**
 * Microsoft 365 link of a team, one component for Koppelingen (variant 'card') and Bestanden (variant 'empty').
 * Both use the same status (useTeamFiles from TeamView), so an unlink in one tab shows up in the other at once.
 */
export default function M365Connect({ team, fs, variant }: { team: Team; fs: TeamFilesState; variant: 'card' | 'empty' }) {
  const t = useTranslations('teams.links');
  const tf = useTranslations('teams.files');
  const { locale } = useLocale();
  const { status, reload } = fs;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [started, setStarted] = useState(false);          // a login was started from this screen (stale server-side errors stay hidden)
  const [dismissed, setDismissed] = useState<string | null>(null); // user code the user cancelled in the UI
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const copyTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const lg = status?.login ?? null;
  const hidden = !!lg && dismissed === lg.userCode;
  const left = lg ? ms(lg.expiresAt) - now : 0;
  const pending = !!lg && lg.status === 'pending' && left > 0 && !hidden;
  const failed = started && !!lg && !hidden && (lg.status === 'error' || (lg.status === 'pending' && left <= 0));
  const expired = failed && (lg?.status === 'pending' || /verlopen/i.test(lg?.message ?? ''));
  const flow = pending || failed;
  const linked = !!status?.linked;
  const manage = !!status?.canManage;
  const other = linked && flow;

  // poll the login every 3 s and tick the countdown every second, only while a code is open
  useEffect(() => {
    if (!pending) return;
    const p = setInterval(() => { void reload(); }, 3000);
    const c = setInterval(() => setNow(Date.now()), 1000);
    setNow(Date.now());
    return () => { clearInterval(p); clearInterval(c); };
  }, [pending, reload]);
  useEffect(() => () => clearTimeout(copyTimer.current), []);

  const login = useCallback(async () => {
    setBusy(true); setErr('');
    try { await teamsApi.files.login(team.id); setStarted(true); setDismissed(null); setNow(Date.now()); await reload(); }
    catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  }, [team.id, reload]);
  async function unlink() {
    setErr('');
    try { await teamsApi.files.unlink(team.id); await reload(); } catch (e) { setErr((e as Error).message || tf('unlinkBusy')); }
  }
  function copy(code: string) {
    void navigator.clipboard?.writeText(code);
    setCopied(true); clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => setCopied(false), 1500);
  }

  if (!status) return <div className="tm-card kn-m3" aria-busy />;

  const steps = (
    <div className="tm-fade kn-flow">
      {other && <p className="kn-note kn-box">{IcInfo}<span>{rich(t('keepNote', { account: status.account ?? '' }))}</span></p>}
      {pending && lg && (
        <>
          <ol className="kn-steps">
            <li className="kn-step">
              <span className="kn-num" aria-hidden>1</span>
              <div>
                <p>{t('step1')} <span>{lg.verificationUri.replace(/^https?:\/\//, '')}</span></p>
                <a className="kn-btn kn-btn-s" href={lg.verificationUri} target="_blank" rel="noopener noreferrer">{t('openPage')}</a>
              </div>
            </li>
            <li className="kn-step">
              <span className="kn-num" aria-hidden>2</span>
              <div>
                <p>{t('step2')}</p>
                <div className="tf-code" role="status">
                  <span className="tf-code-val">{lg.userCode}</span>
                  <button type="button" className="kn-btn kn-btn-s" onClick={() => copy(lg.userCode)}>{copied ? t('copied') : t('copy')}</button>
                  <span className="sr-only" aria-live="polite">{copied ? t('copied') : ''}</span>
                </div>
              </div>
            </li>
            <li className="kn-step">
              <span className="kn-num" aria-hidden>3</span>
              <div><p>{other ? rich(t('step3other')) : t('step3')}</p></div>
            </li>
          </ol>
          <div className="kn-wait" role="status">
            <span className="kn-wait-txt"><span className="kn-spin" aria-hidden /><span>{t('waiting')} {t('validPre')} <b>{mmss(left)}</b>{t('validPost') && <> {t('validPost')}</>}</span></span>
            <button type="button" className="kn-btn kn-btn-s kn-btn-quiet" onClick={() => { setDismissed(lg.userCode); setStarted(false); }}>{t('cancel')}</button>
          </div>
        </>
      )}
      {failed && (
        <div className="kn-failed">
          <p role="alert" className="kn-err">{expired ? t('expired') : lg?.message || t('failed')}</p>
          <button type="button" className="kn-btn kn-btn-s" onClick={login} disabled={busy}>{expired ? t('newCode') : t('retry')}</button>
        </div>
      )}
    </div>
  );
  const errLine = err && <p role="alert" className="tm-fade kn-err">{err}</p>;
  const connectBtn = (
    <button type="button" className="kn-btn kn-btn-p" onClick={login} disabled={busy}>{IcLink}{t('connect')}</button>
  );

  // ── no link ──
  if (!linked) {
    const title = variant === 'empty' ? tf('emptyTitle') : t('emptyTitle');
    const text = variant === 'empty' ? tf('emptyText') : t('emptyText');
    const inner = (
      <div className="kn-empty">
        <span className={variant === 'empty' ? 'kn-tile kn-tile-lg kn-tile-n' : 'kn-tile kn-tile-lg'} aria-hidden>{variant === 'empty' ? NavIcons.folder('w-6 h-6') : NavIcons.m365('w-6 h-6')}</span>
        <p className="kn-empty-t">{title}</p>
        <p className="kn-empty-p">{text}</p>
        {manage ? (flow ? steps : <div key="b" className="tm-fade kn-empty-act">{connectBtn}{variant === 'empty' && <Link className="kn-linkto" href={`/teams/${team.id}?tab=links`}>{tf('allLinks')}</Link>}</div>)
          : <p className="kn-empty-p">{t('ownerOnly')}</p>}
        {errLine}
      </div>
    );
    return variant === 'empty'
      ? <div className="tf-empty tm-fade">{inner}</div>
      : <div className="tm-card kn-m3 tm-fade">{inner}</div>;
  }

  // ── linked card ──
  const date = status.linkedAt
    ? new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(status.linkedAt))
    : '';
  return (
    <div className="tm-card kn-m3 tm-fade">
      <div className="kn-mh">
        <span className="kn-tile" aria-hidden>{NavIcons.m365('w-5 h-5')}</span>
        <div className="kn-mt">
          <b>{t('m365Title')}</b>
          <small>{t('m365Sub', { tenant: status.tenantName ?? '' })}</small>
        </div>
        <span className="kn-pill"><i aria-hidden />{t('pillLinked')}</span>
      </div>
      {flow ? steps : (
        <div className="tm-fade kn-flow">
          <dl className="kn-dl">
            <dt>{t('dtAccount')}</dt><dd>{status.account || '-'}</dd>
            <dt>{t('dtOrg')}</dt><dd>{status.tenantName || '-'}</dd>
            <dt>{t('dtRights')}</dt><dd>{status.write ? t('rw') : t('ro')}<small>{status.write ? t('rwNote') : t('roNote')}</small></dd>
            <dt>{t('dtBy')}</dt><dd>{status.linkedBy || '-'}{date && <small>{date}</small>}</dd>
          </dl>
          <p className="kn-note kn-box">{IcInfo}<span>{rich(status.write ? t('shareNoteRw') : t('shareNoteRo'))}</span></p>
          {manage && (
            <div className="kn-acts">
              <button type="button" className="kn-btn" onClick={login} disabled={busy}>{NavIcons.profile('kn-i')}{t('other')}</button>
              <span className="kn-sp" />
              <ConfirmInline prompt={t('unlinkSure')} yes={t('yes')} no={t('no')} onConfirm={unlink}
                trigger={(open) => <button type="button" className="kn-btn kn-btn-d" onClick={open}>{t('unlink')}</button>} />
            </div>
          )}
        </div>
      )}
      {errLine}
    </div>
  );
}
