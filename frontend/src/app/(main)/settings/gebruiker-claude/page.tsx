'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import clsx from 'clsx';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useAuthStore } from '@/lib/store';
import UserAvatar from '@/components/UserAvatar';
import { adminUserFiles, type AdminFileUser, type UserFileData, type UserFileVersion } from '@/lib/api';

type Kind = 'user' | 'soul';
const NAME: Record<Kind, string> = { user: 'USER.md', soul: 'SOUL.md' };
const when = (d: string | null) => (d ? new Date(d).toLocaleString('nl-NL', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '-');
const by = (b: string | null) => (b === 'claude' ? 'Claude' : b === 'admin' ? 'beheerder' : 'gebruiker');
const nf = (n: number) => n.toLocaleString('nl-NL');

const btn = 'min-h-10 pointer-coarse:min-h-11 px-3.5 rounded-control border border-(--border) text-sm font-medium text-(--text) transition-colors duration-200 motion-reduce:transition-none hover:border-(--accent)/60 disabled:opacity-50';

/** Animated expand/collapse (grid rows 0fr to 1fr), content stays mounted so it also animates out. */
function Collapse({ open, children }: { open: boolean; children: ReactNode }) {
  return (
    <div aria-hidden={!open} className={clsx('grid transition-[grid-template-rows,opacity] duration-250 ease-out motion-reduce:transition-none', open ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0')}>
      <div className={clsx('overflow-hidden', !open && 'invisible')}>{children}</div>
    </div>
  );
}

function Chip({ label, v }: { label: string; v: number }) {
  return (
    <span className={clsx('rounded-full px-[7px] py-1 font-mono text-[11px] leading-none whitespace-nowrap', v > 0 ? 'bg-(--accent)/16 font-semibold text-[#9F4425] dark:text-[#E08A6C]' : 'bg-(--input) font-medium text-(--muted)')}>
      {v > 0 ? `${label} v${v}` : `${label} leeg`}
    </span>
  );
}

function Doc({ text, max = 300 }: { text: string; max?: number }) {
  return (
    <div className="relative rounded-2xl border border-(--border) bg-(--input)">
      <div className="overflow-auto px-4 pt-4 pb-7 [mask-image:linear-gradient(to_bottom,#000_calc(100%-28px),transparent)]" style={{ maxHeight: max }}>
        {text.trim()
          ? <div className="md-doc"><ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown></div>
          : <p className="text-sm text-(--muted) pb-4">Nog niets vastgelegd</p>}
      </div>
    </div>
  );
}

/** Admin: look at the USER.md / SOUL.md of a user, browse their history, restore an old version. */
export default function UserClaudePage() {
  const router = useRouter();
  const me = useAuthStore((s) => s.user);
  const [users, setUsers] = useState<AdminFileUser[]>([]);
  const [uid, setUid] = useState('');
  const [kind, setKind] = useState<Kind>('user');
  const [file, setFile] = useState<UserFileData | null>(null);
  const [hist, setHist] = useState<UserFileVersion[]>([]);
  const [cache, setCache] = useState<Record<number, string>>({});
  const [openV, setOpenV] = useState<number | null>(null);
  const [confirmV, setConfirmV] = useState<number | null>(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [mobileDetail, setMobileDetail] = useState(false);
  const [listHidden, setListHidden] = useState(false);
  const [backAnim, setBackAnim] = useState(false);
  const rowRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const backRef = useRef<HTMLButtonElement>(null);
  const sel = users.find((u) => u.id === uid);

  useEffect(() => { if (me && me.role !== 'admin') router.replace('/settings'); }, [me, router]);
  useEffect(() => { if (me?.role === 'admin') adminUserFiles.users().then((r) => {
    setUsers(r.users);
    if (r.users.length && window.matchMedia('(min-width: 768px)').matches) setUid((cur) => cur || r.users[0].id);
  }).catch((e) => setMsg(e.message)).finally(() => setLoaded(true)); }, [me]);

  function pick(id: string) {
    setUid(id);
    if (window.matchMedia('(min-width: 768px)').matches) return;
    setBackAnim(false); setMobileDetail(true);
    setTimeout(() => { setListHidden(true); backRef.current?.focus({ preventScroll: true }); }, 170);
  }
  function back() {
    const id = uid;
    setListHidden(false); setBackAnim(true); setMobileDetail(false);
    setTimeout(() => rowRefs.current[id]?.focus({ preventScroll: true }), 30);
  }

  const load = useCallback(async () => {
    if (!uid) return;
    setMsg(''); setOpenV(null); setConfirmV(null); setCache({}); setLoading(true);
    try {
      const [f, h] = await Promise.all([adminUserFiles.files(uid), adminUserFiles.history(uid, kind)]);
      setFile(f.files.find((x) => x.kind === (kind === 'user' ? 'user_md' : 'soul_md')) ?? null);
      setHist(h.history);
    } catch (e) { setMsg((e as Error).message); }
    setLoading(false);
  }, [uid, kind]);
  useEffect(() => { void load(); }, [load]);

  if (!me || me.role !== 'admin') return null;

  async function toggle(v: number) {
    if (openV === v) { setOpenV(null); setConfirmV(null); return; }
    setConfirmV(null);
    if (cache[v] === undefined) {
      try { const r = await adminUserFiles.version(uid, kind, v); setCache((c) => ({ ...c, [v]: r.content })); }
      catch (e) { setMsg((e as Error).message); return; }
    }
    setOpenV(v);
  }
  async function revert(v: number) {
    setBusy(true);
    try { await adminUserFiles.revert(uid, kind, v); await load(); setMsg(`Teruggezet naar versie ${v}.`); } catch (e) { setMsg((e as Error).message); }
    setBusy(false);
  }

  return (
    <div className="w-full space-y-4">
      <div>
        <h1 className="text-xl font-semibold text-(--text)">Claude per gebruiker</h1>
        <p className="text-sm text-(--muted) mt-1">USER.md en SOUL.md van een gebruiker bekijken en herstellen.</p>
      </div>

      <div className="grid gap-4 md:grid-cols-[320px_1fr] md:items-start">
        <div className={clsx(listHidden && 'max-md:hidden', mobileDetail && !listHidden && 'gc-out', backAnim && !mobileDetail && 'gc-back')}>
          <div className="rounded-card border border-(--border) bg-(--input) overflow-hidden" aria-label="Gebruikers" aria-busy={!loaded}>
            {!loaded && [0, 1, 2].map((i) => (
              <div key={i} className="gc-skel flex items-center gap-3 min-h-16 px-3.5 py-2.5 border-t first:border-t-0 border-(--border)">
                <span className="w-10 h-10 rounded-full bg-(--border) shrink-0" />
                <span className="flex-1 grid gap-2"><i className="h-3.5 w-32 rounded-full bg-(--border)" /><i className="h-3 w-40 rounded-full bg-(--border)" /></span>
              </div>
            ))}
            {loaded && users.map((u) => (
              <button key={u.id} ref={(el) => { rowRefs.current[u.id] = el; }} aria-current={uid === u.id ? 'true' : undefined} onClick={() => pick(u.id)}
                className={clsx('relative flex w-full items-center gap-3 min-h-16 px-3.5 py-2.5 text-left border-t first:border-t-0 border-(--border) transition-colors duration-200 motion-reduce:transition-none',
                  uid === u.id ? 'bg-(--accent)/12 before:content-[""] before:absolute before:left-0 before:top-3 before:bottom-3 before:w-[3px] before:rounded-r-[3px] before:bg-(--accent)' : 'hover:bg-(--input)')}>
                <span className="shrink-0 [&>div]:!mt-0 [&>div]:!w-10 [&>div]:!h-10 [&>div]:!text-sm [&>div]:!font-semibold"><UserAvatar size="md" user={{ avatar: null, name: u.name, email: u.email }} /></span>
                <span className="min-w-0 flex-1">
                  <b className="block text-[15px] font-semibold text-(--text) truncate">{u.name}</b>
                  <span className="mt-1 flex gap-1.5"><Chip label="USER" v={u.user_version} /><Chip label="SOUL" v={u.soul_version} /></span>
                </span>
                <svg aria-hidden className="w-[18px] h-[18px] shrink-0 text-(--muted)" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" /></svg>
              </button>
            ))}
            {loaded && !users.length && <p className="p-4 text-sm text-(--muted)">Geen gebruikers gevonden.</p>}
          </div>
          <p className="mt-3 mx-1 flex gap-1.5 items-center text-xs text-(--muted)">
            <svg aria-hidden className="w-3.5 h-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="9" rx="2" /><path strokeLinecap="round" d="M8 11V8a4 4 0 018 0v3" /></svg>
            Inzage en terugzetten komen in het auditlog.
          </p>
        </div>

        <div className={clsx('min-w-0', !mobileDetail && 'max-md:hidden', mobileDetail && 'gc-in')}>
          <div className="md:hidden -mt-1 mb-2 -ml-2">
            <button ref={backRef} onClick={back} className="inline-flex items-center gap-1 min-h-11 min-w-11 pr-3 rounded-full text-sm font-medium text-(--text)" aria-label="Terug naar gebruikers">
              <svg aria-hidden className="w-[22px] h-[22px]" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" /></svg>Gebruikers
            </button>
          </div>
          {uid && (
            <div key={uid} className="md-up bg-(--input) border border-(--border) rounded-card p-4 sm:p-5 space-y-4">
              {sel && (
                <div className="flex items-center gap-3">
                  <span className="shrink-0 [&>div]:!mt-0 [&>div]:!w-10 [&>div]:!h-10 [&>div]:!text-sm [&>div]:!font-semibold"><UserAvatar size="md" user={{ avatar: null, name: sel.name, email: sel.email }} /></span>
                  <span className="min-w-0"><b className="block text-[17px] font-semibold text-(--text) truncate">{sel.name}</b><small className="block text-xs text-(--muted) truncate">{sel.email}</small></span>
                </div>
              )}
              <div role="tablist" aria-label="Bestand" className="relative inline-grid grid-cols-2 rounded-full border border-(--border) p-[3px]">
                <i aria-hidden className="absolute top-[3px] bottom-[3px] left-[3px] w-[calc(50%-3px)] rounded-full bg-(--accent-strong) transition-transform duration-250 ease-[cubic-bezier(.23,1,.32,1)] motion-reduce:transition-none"
                  style={{ transform: kind === 'soul' ? 'translateX(100%)' : 'translateX(0)' }} />
                {(['user', 'soul'] as Kind[]).map((k) => (
                  <button key={k} role="tab" aria-selected={kind === k} onClick={() => setKind(k)}
                    className={clsx('relative z-10 min-h-10 pointer-coarse:min-h-11 px-[18px] font-mono text-[13px] font-medium transition-colors duration-250 motion-reduce:transition-none', kind === k ? 'text-white' : 'text-(--muted)')}>{NAME[k]}</button>
                ))}
              </div>

              <div className={clsx('space-y-4 transition-opacity duration-200 motion-reduce:transition-none', loading ? 'opacity-50' : 'opacity-100')}>
                {file && (
                  <div className="flex flex-wrap gap-1.5 text-xs text-(--muted)">
                    {[<>Versie <b className="text-(--text)">{file.version}</b></>, <>door <b className="text-(--text)">{by(file.updated_by)}</b></>, when(file.updated_at), `${nf(file.content?.length ?? 0)} tekens`].map((p, i) => (
                      <span key={i} className="rounded-full border border-(--border) px-2.5 py-0.5">{p}</span>
                    ))}
                  </div>
                )}
                {file && <Doc key={`${uid}${kind}`} text={file.content || ''} />}

                <div className="flex items-baseline justify-between pt-1">
                  <h2 className="text-[15px] font-semibold text-(--text)">Geschiedenis</h2>
                  <small className="text-xs text-(--muted)">{hist.length} eerdere {hist.length === 1 ? 'versie' : 'versies'}</small>
                </div>

                <ol className="relative grid gap-2 pl-[22px] before:content-[''] before:absolute before:left-1.5 before:top-2 before:bottom-2 before:w-0.5 before:bg-(--border)">
                  {file && (
                    <li className="relative rounded-2xl border border-(--border) p-2.5 px-3 before:content-[''] before:absolute before:-left-5 before:top-4 before:w-2.5 before:h-2.5 before:rounded-full before:border-2 before:border-(--accent) before:bg-(--accent)">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-sm text-(--text)"><b>Versie {file.version}</b> · huidig<br /><small className="text-xs text-(--muted)">{by(file.updated_by)} · {when(file.updated_at)} · {nf(file.content?.length ?? 0)} tekens</small></span>
                      </div>
                    </li>
                  )}
                  {hist.map((h) => {
                    const open = openV === h.version;
                    return (
                      <li key={h.version} className="md-up relative rounded-2xl border border-(--border) p-2.5 px-3 before:content-[''] before:absolute before:-left-5 before:top-4 before:w-2.5 before:h-2.5 before:rounded-full before:bg-(--muted)">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-sm text-(--text)"><b>Versie {h.version}</b><br /><small className="text-xs text-(--muted)">{by(h.updated_by)} · {when(h.created_at)} · {nf(h.length)} tekens</small></span>
                          <span className="flex gap-1.5">
                            <button className={btn} aria-expanded={open} onClick={() => toggle(h.version)}>{open ? 'Verberg' : 'Bekijk'}</button>
                            <button className={clsx(btn, 'text-(--warn) border-(--warn)/40')} disabled={busy} onClick={() => { setConfirmV(confirmV === h.version ? null : h.version); }}>Terugzetten</button>
                          </span>
                        </div>
                        <Collapse open={open}>
                          <div className="pt-2 mt-2 border-t border-dashed border-(--border)"><Doc text={cache[h.version] ?? ''} max={160} /></div>
                        </Collapse>
                        <Collapse open={confirmV === h.version}>
                          <div role="alertdialog" className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-(--warn)/12 px-2.5 py-2 text-[13px] text-(--warn)">
                            <span>Terugzetten naar v{h.version}? De huidige versie blijft bewaard en de gebruiker krijgt een melding.</span>
                            <span className="flex gap-1.5">
                              <button className={btn} tabIndex={confirmV === h.version ? 0 : -1} onClick={() => setConfirmV(null)}>Annuleer</button>
                              <button className="min-h-10 pointer-coarse:min-h-11 px-3.5 rounded-control bg-(--accent-strong) text-white text-sm font-medium disabled:opacity-50" tabIndex={confirmV === h.version ? 0 : -1} disabled={busy}
                                onClick={() => { setConfirmV(null); void revert(h.version); }}>Ja, terugzetten</button>
                            </span>
                          </div>
                        </Collapse>
                      </li>
                    );
                  })}
                </ol>
                {!hist.length && !loading && (
                  <p className="text-center text-sm text-(--muted) py-4 rounded-2xl border border-dashed border-(--border)">Nog geen eerdere versies.</p>
                )}
              </div>
            </div>
          )}
          <p role="status" className={clsx('mt-3 text-sm text-(--muted) transition-opacity duration-200 motion-reduce:transition-none', msg ? 'opacity-100' : 'opacity-0')}>{msg || ' '}</p>
        </div>
      </div>
    </div>
  );
}
