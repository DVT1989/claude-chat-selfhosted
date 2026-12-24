'use client';

import { useCallback, useEffect, useState } from 'react';
import { useLocale, useTranslations } from '@/lib/i18n';
import { DocViewer } from './DocViewer';
import { PdfViewer } from './PdfViewer';
import { downloadFile } from '@/lib/downloadFile';
import { isCodeFile, useCodePanel } from './CodePanel';
import { SharePointDialog } from './SharePointDialog';
import { sharepointApi, type SpTenant } from '@/lib/api';

interface Info { size: number; version: number; office: boolean }

const OFFICE = new Set(['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp', 'csv', 'doc', 'xls', 'ppt', 'rtf', 'odg', 'pdf']);
/** pdf opens in our own pdf.js viewer (PdfViewer), view only; Collabora and the browser plugin are unreliable on mobile */
const VIEW_ONLY = new Set(['pdf']);
const KNOWN = new Set(['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp', 'csv', 'pdf', 'zip']);
const infoCache = new Map<string, Promise<Info | null>>();
const loadInfo = (cid: string, aid: string, fresh = false) => {
  const k = `${cid}/${aid}`;
  if (fresh || !infoCache.has(k)) {
    infoCache.set(k, fetch(`/api/conversations/${cid}/attachments/${aid}/info`, { credentials: 'include' })
      .then(r => (r.ok ? (r.json() as Promise<Info>) : null)).catch(() => null));
  }
  return infoCache.get(k)!;
};

let tenantsOnce: Promise<SpTenant[]> | null = null;
const loadTenants = () => (tenantsOnce ??= sharepointApi.tenants().catch(() => { tenantsOnce = null; return [] as SpTenant[]; }));

function fmtSize(n: number, locale: string): string {
  const f = (v: number, d: number) => new Intl.NumberFormat(locale, { maximumFractionDigits: d }).format(v);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${f(n / 1024, 0)} kB`;
  return `${f(n / 1024 / 1024, n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

/** Download card for a file shared in the chat; Office files also get View and Edit (Collabora, full screen). */
export function FileCard({ href, name }: { href: string; name: string }) {
  const t = useTranslations('chat.file');
  const { locale } = useLocale();
  const m = href.match(/^\/api\/conversations\/([\w-]+)\/attachments\/([\w-]+)\/content$/)!;
  const [cid, aid] = [m[1], m[2]];
  const ext = (name.split('.').pop() ?? '').toLowerCase();
  const panel = useCodePanel();
  const code = !!panel && isCodeFile(name);
  const kind = KNOWN.has(ext) ? ext : 'other';
  const ver = code ? panel!.versionOf(name, aid) : null;
  const [info, setInfo] = useState<Info | null>(null);
  const [open, setOpen] = useState<'view' | 'edit' | null>(null);
  const [dlErr, setDlErr] = useState('');
  const [tenants, setTenants] = useState<SpTenant[]>([]);
  const [spOpen, setSpOpen] = useState(false);
  const dlHref = `${href}?download=1`;

  useEffect(() => { let dead = false; void loadInfo(cid, aid).then(i => { if (!dead) setInfo(i); }); return () => { dead = true; }; }, [cid, aid]);
  useEffect(() => { let dead = false; void loadTenants().then((x) => { if (!dead) setTenants(x); }); return () => { dead = true; }; }, []);
  const closed = useCallback((saved: boolean) => {
    setOpen(null);
    if (saved) void loadInfo(cid, aid, true).then(setInfo);
  }, [cid, aid]);

  const canOpen = ext === 'pdf' || (OFFICE.has(ext) && (info?.office ?? true));
  const meta = [t(`type.${kind}`), info ? fmtSize(info.size, locale) : null, info && info.version > 1 ? t('version', { n: info.version }) : null, ver && ver.total > 1 ? `v${ver.n}` : null].filter(Boolean).join(' · ');
  const label = (kind === 'other' ? ext.slice(0, 4) || 'BEST' : kind).toUpperCase();
  // code files: a click on the row opens the side panel; the download arrow keeps downloading
  const openRow = (e: React.MouseEvent) => {
    if (!code || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || (e.target as HTMLElement).closest('.fc-dl')) return;
    e.preventDefault(); panel!.open(name, aid);
  };
  // real save (attachment): in a standalone PWA a plain link would open the file inside the app, without a back button
  const save = (e: React.MouseEvent) => {
    if (code && !(e.target as HTMLElement).closest('.fc-dl')) return openRow(e);
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
    e.preventDefault(); setDlErr('');
    void downloadFile(dlHref).then(er => { if (er) setDlErr(t(er === 'denied' ? 'dlDenied' : er === 'missing' ? 'dlMissing' : 'dlFailed')); });
  };

  return (
    <span className={`fc ${kind} ${code ? 'code' : ''} ${code && panel!.activeAid === aid ? 'cp-active' : ''} not-prose`}>
      <a className="fc-row" href={dlHref} download={name || true} onClick={save}>
        <span className="fc-tile" aria-hidden="true">{label}</span>
        <span className="fc-body">
          <span className="fc-name">{name}</span>
          <span className="fc-meta"><span className="fc-copy">{t('copy')}</span>{meta}</span>
        </span>
        <span className="fc-dl" role="img" aria-label={t('download')} title={t('download')}>
          <svg fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24" strokeLinecap="round" strokeLinejoin="round"><path d="M12 4v11m0 0l-4-4m4 4l4-4M5 20h14" /></svg>
        </span>
      </a>
      {(canOpen || tenants.length > 0) && (
        <span className="fc-foot">
          {canOpen && <button type="button" className="fc-btn" onClick={() => setOpen('view')}>
            <svg fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24" strokeLinecap="round" strokeLinejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" /></svg>
            {t('view')}
          </button>}
          {canOpen && !VIEW_ONLY.has(ext) && <button type="button" className="fc-btn" title={t('editCopyHint')} onClick={() => setOpen('edit')}>
            <svg fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24" strokeLinecap="round" strokeLinejoin="round"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4 12.5-12.5z" /></svg>
            {t('edit')}
          </button>}
          {tenants.length > 0 && <button type="button" className="fc-btn" onClick={() => setSpOpen(true)}>
            <svg fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24" strokeLinecap="round" strokeLinejoin="round"><path d="M12 16V4m0 0L8 8m4-4l4 4M5 20h14" /></svg>
            {t('sp.button')}
          </button>}
        </span>
      )}
      {dlErr && <span role="alert" style={{ display: 'block', color: 'var(--bad)', fontSize: 12, padding: '4px 12px 8px' }}>{dlErr}</span>}
      {spOpen && <SharePointDialog convId={cid} attId={aid} name={name} tenants={tenants} onClose={() => setSpOpen(false)} />}
      {open && ext === 'pdf' && <PdfViewer src={href} name={name} downloadUrl={dlHref} onClose={() => setOpen(null)} />}
      {open && ext !== 'pdf' && <DocViewer convId={cid} attId={aid} name={name} mode={open} onClose={closed} />}
    </span>
  );
}

interface LiveInfo { name: string; size: number; modified: string | null; write: boolean; gone: boolean }
const liveCache = new Map<string, Promise<LiveInfo>>();
const loadLive = (teamId: string, driveId: string, itemId: string, fresh = false) => {
  const k = `${teamId}/${driveId}/${itemId}`;
  if (fresh || !liveCache.has(k)) {
    const q = `driveId=${encodeURIComponent(driveId)}&itemId=${encodeURIComponent(itemId)}`;
    liveCache.set(k, Promise.all([
      fetch(`/api/teams/${teamId}/files/item?${q}`, { credentials: 'include' }).then(r => (r.ok ? r.json() : null)).catch(() => null),
      fetch(`/api/teams/${teamId}/files/status`, { credentials: 'include' }).then(r => (r.ok ? r.json() : null)).catch(() => null),
    ]).then(([it, st]) => ({
      name: it?.item?.name ?? '', size: it?.item?.size ?? 0, modified: it?.item?.modified ?? null, write: !!st?.write, gone: !it,
    })));
  }
  return liveCache.get(k)!;
};

/** Live card for a SharePoint/OneDrive file of the team link: View and Edit open the real item (Graph-WOPI), no copy. */
export function LiveFileCard({ teamId, driveId, itemId, href, name }: { teamId: string; driveId: string; itemId: string; href: string; name: string }) {
  const t = useTranslations('chat.file');
  const { locale } = useLocale();
  const [info, setInfo] = useState<LiveInfo | null>(null);
  const [open, setOpen] = useState<'view' | 'edit' | null>(null);
  useEffect(() => { let dead = false; void loadLive(teamId, driveId, itemId).then(i => { if (!dead) setInfo(i); }); return () => { dead = true; }; }, [teamId, driveId, itemId]);
  const closed = useCallback((saved: boolean) => {
    setOpen(null);
    if (saved) void loadLive(teamId, driveId, itemId, true).then(setInfo);
  }, [teamId, driveId, itemId]);

  const shown = info?.name || name;
  const ext = (shown.split('.').pop() ?? '').toLowerCase();
  const kind = KNOWN.has(ext) ? ext : 'other';
  const label = (kind === 'other' ? ext.slice(0, 4) || 'BEST' : kind).toUpperCase();
  const mod = info?.modified ? new Date(info.modified) : null;
  const date = mod ? new Intl.DateTimeFormat(locale, mod.getFullYear() === new Date().getFullYear()
    ? { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }
    : { dateStyle: 'medium', timeStyle: 'short' }).format(mod) : null;
  const metaParts = info?.gone ? [t('liveGone')] : [info && info.size ? fmtSize(info.size, locale) : null, date ? t('liveModified', { date }) : null].filter(Boolean) as string[];
  const canOpen = OFFICE.has(ext) && !info?.gone;
  const canEdit = !!info?.write && !VIEW_ONLY.has(ext);
  // like Teams: a click opens the file (edit when allowed); the download icon keeps its own click (copy)
  const openRow = (e: React.MouseEvent) => { if (!canOpen || (e.target as HTMLElement).closest('.fc-dl')) return; e.preventDefault(); setOpen(canEdit ? 'edit' : 'view'); };

  return (
    <span className={`fc ${kind} live not-prose`}>
      <span className="fc-src">
        <svg fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M7 18a4.5 4.5 0 01-.6-8.96A6 6 0 0118 9.5a4 4 0 01-.5 8.5H7z" /></svg>
        <span>{t('liveSource')}</span><span className="lv">· {t('liveBadge')}</span><span className="dot" aria-hidden="true" />
      </span>
      <a className="fc-row" href={href} download={shown || true} onClick={openRow}>
        <span className="fc-tile" aria-hidden="true">{label}</span>
        <span className="fc-body">
          <span className="fc-name">{shown}</span>
          <span className="fc-meta">{metaParts.map((x, i) => <span key={i} style={{ whiteSpace: 'nowrap' }}>{i > 0 ? ' · ' : ''}{x}</span>)}</span>
        </span>
        <span className="fc-dl" role="img" aria-label={t('downloadCopy')} title={t('downloadCopy')}>
          <svg fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24" strokeLinecap="round" strokeLinejoin="round"><path d="M12 4v11m0 0l-4-4m4 4l4-4M5 20h14" /></svg>
        </span>
      </a>
      {open && <DocViewer attId={itemId} name={shown} mode={open} onClose={closed} source={{ url: `/teams/${teamId}/files/wopi`, body: { driveId, itemId } }} />}
    </span>
  );
}
