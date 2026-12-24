'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { projectsApi, teamsApi } from '@/lib/api';
import { useAuthStore } from '@/lib/store';
import { useTranslations } from '@/lib/i18n';
import { NavIcons } from '@/components/navItems';
import UserAvatar from '@/components/UserAvatar';
import { Ico, ConfirmInline } from '@/components/settings/ui';
import type { Team, TeamKind, TeamKnowledge } from '@/types';

type Filter = 'all' | TeamKind | 'sources';
const KINDS: TeamKind[] = ['fact', 'werkwijze', 'klant'];
const KIND_COLOR: Record<TeamKind, string> = { fact: '#A78BFA', werkwijze: '#22D3EE', klant: '#F472B6' };
const MAX_DOC = 15 * 1024 * 1024;
const kindOf = (k?: TeamKind): TeamKind => (k && KINDS.includes(k) ? k : 'fact');

function size(n: number) { return n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} kB`; }

/** Kennis tab: team memory (facts, procedures, customers), documents as a source Claude searches, and one profile line per member. */
export default function TeamKnowledgeTab({ team, tp }: { team: Team; tp?: string | null }) {
  const t = useTranslations('teams.knowledge');
  const me = useAuthStore((s) => s.user?.id);
  const [data, setData] = useState<TeamKnowledge | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState('');
  const [draftKind, setDraftKind] = useState<TeamKind>('fact');
  const [editId, setEditId] = useState<string | null>(null);
  const [editText, setEditText] = useState('');
  const [editProfile, setEditProfile] = useState<string | null>(null);
  const [profileText, setProfileText] = useState('');
  const [uploading, setUploading] = useState(0);
  const [err, setErr] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const [learn, setLearn] = useState<{ enabled: boolean; log: Array<{ id: string; source: string; added: number; created_at: string }> } | null>(null);
  const [learnBusy, setLearnBusy] = useState(false);
  const [learnMsg, setLearnMsg] = useState('');
  const [learnOk, setLearnOk] = useState(false);
  const manage = team.role === 'owner' || team.role === 'admin';

  const load = useCallback(async () => {
    try { setData(await teamsApi.knowledge.get(team.id, tp)); setErr(''); } catch (e) { setErr((e as Error).message); }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [team.id, tp]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { projectsApi.learn.status(team.id).then(setLearn).catch(() => setLearn(null)); }, [team.id]);

  async function learnMine() {
    setLearnBusy(true); setLearnMsg(''); setErr('');
    try {
      const r = await projectsApi.learn.mine(team.id, tp);
      setLearnOk(!r.waiting && !!r.added);
      setLearnMsg(r.waiting ? t('learnWaiting', { r: r.waiting }) : r.added ? t('learnAdded', { n: String(r.added), c: String(r.chats) }) : t('learnNone'));
      await load(); setLearn(await projectsApi.learn.status(team.id));
    } catch (e) { setErr((e as Error).message); } finally { setLearnBusy(false); }
  }

  async function act(fn: () => Promise<unknown>) {
    setErr('');
    try { await fn(); await load(); } catch (e) { setErr((e as Error).message); }
  }
  const memories = data?.memories ?? [];
  const docs = data?.docs ?? [];
  const count = (k: Filter) => (k === 'all' ? memories.length : k === 'sources' ? docs.length : memories.filter((m) => kindOf(m.kind) === k).length);
  const shown = filter === 'sources' ? [] : memories.filter((m) => filter === 'all' || kindOf(m.kind) === filter);
  const showDocs = filter === 'all' || filter === 'sources';
  const label = (k: TeamKind) => t(k === 'fact' ? 'kindFact' : k === 'werkwijze' ? 'kindWerkwijze' : 'kindKlant');
  const chipLabel = (f: Filter) => t(f === 'all' ? 'chipAll' : f === 'fact' ? 'chipFact' : f === 'werkwijze' ? 'chipWerkwijze' : f === 'klant' ? 'chipKlant' : 'chipSources');

  async function save() {
    const text = draft.trim();
    if (text.length < 3) return;
    await act(async () => { await projectsApi.addMemory(team.id, { content: text, kind: draftKind, topic: draftKind === 'fact' ? undefined : draftKind }, tp); setDraft(''); setAdding(false); });
  }
  async function saveEdit(id: string) {
    const text = editText.trim();
    if (text.length < 3) return;
    await act(async () => { await projectsApi.updateMemory(team.id, id, { content: text }, tp); setEditId(null); });
  }
  async function upload(files: FileList | null) {
    if (!files?.length) return;
    setErr('');
    for (const f of Array.from(files)) {
      if (f.size > MAX_DOC) { setErr(`${f.name}: ${t('tooBig')}`); continue; }
      setUploading((n) => n + 1);
      try { await teamsApi.knowledge.addDoc(team.id, f, tp); } catch (e) { setErr((e as Error).message); } finally { setUploading((n) => n - 1); }
    }
    if (fileRef.current) fileRef.current.value = '';
    await load();
  }
  async function saveProfile(userId: string) {
    await act(async () => { await teamsApi.knowledge.setProfile(team.id, userId, profileText); setEditProfile(null); });
  }

  return (
    <div className="flex-1 min-h-0 overflow-y-auto">
      <div className="tm-wrap">
        <div className="kn-chips" role="group" aria-label={t('secKnowledge')}>
          {(['all', ...KINDS, 'sources'] as Filter[]).map((f) => (
            <button key={f} onClick={() => setFilter(f)} aria-pressed={filter === f} className={clsx('tm-chip', filter === f && 'tm-chip-on')}>
              {chipLabel(f)}<small className="kn-count">{count(f)}</small>
            </button>
          ))}
        </div>
        {err && <p role="alert" className="tm-fade text-[13px] text-red-400 mb-3">{err}</p>}

        <div className="kn-two">
          <div className="min-w-0 space-y-3">
            {filter !== 'sources' && (
              <>
                <div className="flex items-center gap-2">
                  <h2 className="kn-sec flex-1">{t('secKnowledge')}</h2>
                  <button className="pd-btn" onClick={() => setAdding((a) => !a)} aria-expanded={adding}>{Ico.plus}{t('add')}</button>
                </div>
                <div className={clsx('kn-collapse', adding && 'kn-collapse-open')} aria-hidden={!adding}>
                  <div>
                    <form className="tm-card space-y-3" onSubmit={(e) => { e.preventDefault(); void save(); }}>
                      <textarea value={draft} onChange={(e) => setDraft(e.target.value)} rows={3} maxLength={4000} placeholder={t('placeholder')} aria-label={t('placeholder')} tabIndex={adding ? 0 : -1}
                        className="kn-input w-full" />
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-[13px] text-(--muted)">{t('kindLabel')}</span>
                        {KINDS.map((k) => (
                          <button type="button" key={k} tabIndex={adding ? 0 : -1} onClick={() => setDraftKind(k)} aria-pressed={draftKind === k} className={clsx('tm-chip !h-8 !px-3 !text-[13px]', draftKind === k && 'tm-chip-on')}>{label(k)}</button>
                        ))}
                        <span className="flex-1" />
                        <button type="button" className="pd-btn" tabIndex={adding ? 0 : -1} onClick={() => { setAdding(false); setDraft(''); }}>{t('cancel')}</button>
                        <button type="submit" className="pd-btn pd-btn-primary" tabIndex={adding ? 0 : -1} disabled={draft.trim().length < 3}>{t('save')}</button>
                      </div>
                    </form>
                  </div>
                </div>

                {data && shown.length === 0 && <p className="tm-fade text-(--muted) text-[13.5px] text-center py-6">{memories.length === 0 ? t('empty') : t('emptyFilter')}</p>}
                {shown.length > 0 && (
                  <ul className="tm-card !p-0 overflow-hidden">
                    {shown.map((m, i) => {
                      const k = kindOf(m.kind);
                      const viaClaude = m.added_via === 'claude';
                      return (
                        <li key={m.id} className="kn-item tm-fade" style={{ '--c': KIND_COLOR[k], '--i': Math.min(i, 12) } as React.CSSProperties}>
                          <span className="kn-bar" aria-hidden />
                          <div className="min-w-0 flex-1">
                            {editId === m.id ? (
                              <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); void saveEdit(m.id); }}>
                                <textarea autoFocus value={editText} onChange={(e) => setEditText(e.target.value)} rows={3} maxLength={4000} aria-label={t('edit')} className="kn-input w-full" />
                                <div className="flex gap-2 justify-end">
                                  <button type="button" className="pd-btn" onClick={() => setEditId(null)}>{t('cancel')}</button>
                                  <button type="submit" className="pd-btn pd-btn-primary" disabled={editText.trim().length < 3}>{t('save')}</button>
                                </div>
                              </form>
                            ) : <p className="kn-text">{m.content}</p>}
                            <div className="kn-meta">
                              <span className="kn-tag">{label(k)}</span>
                              {m.pinned && <span className="kn-pin" title={t('pinned')}>{t('pinned')}</span>}
                              {viaClaude
                                ? <span className="inline-flex items-center gap-1"><img src="/icons/icon.svg" alt="" width={14} height={14} className="rounded-[4px]" />{t('byClaude')}</span>
                                : m.added_by_name && <span>{m.added_by_name}</span>}
                              <span>· {new Date(m.updated_at).toLocaleDateString()}</span>
                            </div>
                          </div>
                          {editId !== m.id && (
                            <div className="kn-actions">
                              <button className={clsx('pv-icon-btn', m.pinned && 'kn-pinon')} title={m.pinned ? t('unpin') : t('pin')} aria-label={m.pinned ? t('unpin') : t('pin')} aria-pressed={m.pinned}
                                onClick={() => act(() => projectsApi.updateMemory(team.id, m.id, { pinned: !m.pinned }, tp))}><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M9 4h6l-1 6 3 3v2H7v-2l3-3-1-6Z" /><path d="M12 15v5" /></svg></button>
                              <button className="pv-icon-btn" title={t('edit')} aria-label={t('edit')} onClick={() => { setEditId(m.id); setEditText(m.content); }}>{Ico.edit}</button>
                              <ConfirmInline prompt={t('sure')} yes={t('yes')} no={t('no')} onConfirm={() => act(() => projectsApi.deleteMemory(team.id, m.id, tp))}
                                trigger={(open) => <button className="pv-icon-btn" title={t('remove')} aria-label={t('remove')} onClick={open}>{NavIcons.trash('w-4 h-4')}</button>} />
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </>
            )}

            {showDocs && (
              <>
                <div className="flex items-center gap-2 pt-1">
                  <h2 className="kn-sec flex-1">{t('secSources')}</h2>
                  <input ref={fileRef} type="file" multiple hidden onChange={(e) => void upload(e.target.files)} aria-label={t('upload')}
                    accept=".txt,.md,.csv,.json,.html,.htm,.xml,.log,.pdf,.docx,.xlsx,.pptx,.yml,.yaml,.sql" />
                  <button className="pd-btn" onClick={() => fileRef.current?.click()} disabled={uploading > 0}>{Ico.plus}{uploading > 0 ? t('uploading') : t('upload')}</button>
                </div>
                <p className="text-[12.5px] text-(--muted) -mt-1">{t('uploadHint')}</p>
                {data && docs.length === 0 && uploading === 0 && <p className="tm-fade text-(--muted) text-[13.5px] text-center py-4">{t('noDocs')}</p>}
                {(docs.length > 0 || uploading > 0) && (
                  <ul className="tm-card !p-0 overflow-hidden">
                    {docs.map((d, i) => (
                      <li key={d.id} className="kn-doc tm-fade" style={{ '--i': Math.min(i, 12) } as React.CSSProperties}>
                        <span className="kn-docicon" aria-hidden>{NavIcons.folder('w-4 h-4')}</span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[14px] font-medium text-(--text)">{d.name}</span>
                          <span className="block truncate text-[12px] text-(--muted)">{size(d.size)}{d.by ? ` · ${t('docBy')} ${d.by}` : ''}</span>
                        </span>
                        <span className={clsx('kn-status', d.status === 'indexed' ? 'kn-status-ok' : 'kn-status-off')}><i aria-hidden />{d.status === 'indexed' ? t('indexed') : t('unreadable')}</span>
                        {(manage || d.created_by === me) && (
                          <ConfirmInline prompt={t('sure')} yes={t('yes')} no={t('no')} onConfirm={() => act(() => teamsApi.knowledge.removeDoc(team.id, d.id, tp))}
                            trigger={(open) => <button className="pv-icon-btn" title={t('docRemove')} aria-label={`${t('docRemove')}: ${d.name}`} onClick={open}>{NavIcons.trash('w-4 h-4')}</button>} />
                        )}
                      </li>
                    ))}
                    {uploading > 0 && <li className="kn-doc tm-fade"><span className="kn-spin" aria-hidden /><span className="text-[13.5px] text-(--muted)">{t('uploading')}…</span></li>}
                  </ul>
                )}
              </>
            )}
          </div>

          <aside className="min-w-0 space-y-3">
            <h2 className="kn-sec">{t('learnTitle')}</h2>
            <div className="tm-card space-y-3">
              {manage && (
                <label className="flex items-start gap-2 text-[13.5px] cursor-pointer min-h-11 py-1.5 -my-1.5">
                  <input type="checkbox" className="w-[18px] h-[18px] accent-(--accent-strong) shrink-0 mt-0.5 focus-visible:outline-2 focus-visible:outline-(--accent)" checked={!!learn?.enabled} disabled={!learn}
                    onChange={(e) => void act(async () => setLearn(await projectsApi.learn.setEnabled(team.id, e.target.checked)))} />
                  <span><span className="block font-medium text-(--text)">{t('learnAuto')}</span><span className="block text-[12.5px] text-(--muted)">{t('learnAutoHint')}</span></span>
                </label>
              )}
              <div>
                <button className="pd-btn w-full inline-flex items-center justify-center gap-2" aria-busy={learnBusy} onClick={() => void learnMine()} disabled={learnBusy}>
                  {learnBusy && <span aria-hidden className="w-3.5 h-3.5 shrink-0 rounded-full border-[1.5px] border-current/25 border-t-current animate-spin" />}
                  {learnBusy ? t('learnBusy') : t('learnMine')}
                </button>
                <p className="text-[12.5px] text-(--muted) mt-1.5">{t('learnMineHint')}</p>
                {learnMsg && (
                  <p key={learnMsg} role="status" className="kn-msg flex items-center gap-1.5 text-[13px] text-(--text) mt-1.5">
                    {learnOk && <svg aria-hidden className="w-4 h-4 shrink-0 text-(--accent)" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>}
                    <span>{learnMsg}</span>
                  </p>
                )}
              </div>
              {manage && learn?.log[0] && (
                <div className="border-t border-(--border) pt-3 flex items-center justify-between gap-2 flex-wrap text-[12.5px] text-(--muted)">
                  <span>{t('learnLast')}: {new Date(learn.log[0].created_at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })} · {t('learnPoints', { n: learn.log[0].added })} · {learn.log[0].source === 'auto' ? t('learnAutoSrc') : t('learnManualSrc')}</span>
                  <ConfirmInline prompt={t('sure')} yes={t('yes')} no={t('no')} onConfirm={() => act(async () => { await projectsApi.learn.undo(team.id); setLearn(await projectsApi.learn.status(team.id)); })}
                    trigger={(open) => <button className="h-9 px-1 text-(--muted) hover:text-(--text) underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-(--accent)" onClick={open}>{t('learnUndo')}</button>} />
                </div>
              )}
            </div>
            <h2 className="kn-sec">{t('secProfiles')}</h2>
            <ul className="tm-card !p-0 overflow-hidden">
              {(data?.profiles ?? []).map((p, i) => {
                const mine = p.user_id === me;
                const can = mine || manage;
                const editing = editProfile === p.user_id;
                return (
                  <li key={p.user_id} className="kn-prof tm-fade" style={{ '--i': Math.min(i, 12) } as React.CSSProperties}>
                    <UserAvatar size="md" user={{ avatar: p.avatar, name: p.name, email: p.user_id }} />
                    <div className="min-w-0 flex-1">
                      <b className="block truncate text-[14.5px] text-(--text)">{p.name}{mine && <span className="text-(--muted) font-normal"> ({t('you')})</span>}</b>
                      {editing ? (
                        <form className="flex gap-2 mt-1" onSubmit={(e) => { e.preventDefault(); void saveProfile(p.user_id); }}>
                          <input autoFocus value={profileText} onChange={(e) => setProfileText(e.target.value)} maxLength={data?.profile_max ?? 300} placeholder={t('profilePlaceholder')} aria-label={t('profileEdit')}
                            className="kn-input min-w-0 flex-1 !h-9" onKeyDown={(e) => { if (e.key === 'Escape') setEditProfile(null); }} />
                          <button type="submit" className="pd-btn pd-btn-primary">{t('profileSave')}</button>
                        </form>
                      ) : <p className={clsx('text-[13.5px]', p.profile ? 'text-(--text)' : 'text-(--muted)')}>{p.profile || t('profileNone')}</p>}
                    </div>
                    {can && !editing && (
                      <button className="pv-icon-btn" title={t('profileEdit')} aria-label={`${t('profileEdit')}: ${p.name}`} onClick={() => { setEditProfile(p.user_id); setProfileText(p.profile); }}>{Ico.edit}</button>
                    )}
                  </li>
                );
              })}
            </ul>
            <p className="kn-note">{NavIcons.knowledge('w-4 h-4 shrink-0')}<span>{t('note')}</span></p>
          </aside>
        </div>
      </div>
    </div>
  );
}
