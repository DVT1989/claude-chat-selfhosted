'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import { useTranslations } from '@/lib/i18n';
import { Toggle } from '@/components/settings/SettingRow';
import { claudeAuth, type ClaudeAccountInfo } from '@/lib/api';

const svgp = { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true } as const;
const Dots = () => <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden><circle cx="5" cy="12" r="1.7" /><circle cx="12" cy="12" r="1.7" /><circle cx="19" cy="12" r="1.7" /></svg>;
const Up = () => <svg {...svgp} width="16" height="16"><path d="m6 15 6-6 6 6" /></svg>;
const Down = () => <svg {...svgp} width="16" height="16"><path d="m6 9 6 6 6-6" /></svg>;
const Unlink = () => <svg {...svgp} width="16" height="16"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" /><path d="m4 4 16 16" /></svg>;

export const time = (iso: string | null | undefined): string => {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const t = d.toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Amsterdam' });
  if (d.getTime() - Date.now() < 20 * 3_600_000) return t;
  return `${d.toLocaleDateString('nl-NL', { weekday: 'short', timeZone: 'Europe/Amsterdam' })} ${t}`;
};

export function Bar({ label, pct, resetAt }: { label: string; pct: number | undefined; resetAt?: string | null }) {
  const p = Math.round(pct ?? 0);
  return (
    <div className="flex-1 min-w-0">
      <div className="flex items-baseline justify-between text-[12px] leading-4 text-(--muted)">
        <span>{label}</span><span className="tabular-nums text-(--text)">{pct === undefined ? '–' : `${p}%`}</span>
      </div>
      <div className="mt-1 h-1.5 rounded-full bg-(--border) overflow-hidden">
        <div className={clsx('h-full rounded-full', p >= 95 ? 'bg-(--bad)' : p >= 80 ? 'bg-(--warn)' : 'bg-(--ok)')}
          style={{ width: `${Math.min(100, Math.max(2, p))}%`, transition: 'width 400ms var(--ease-out), background-color 200ms ease' }} />
      </div>
      {resetAt && <p className="mt-1 text-[12px] leading-4 text-(--muted) tabular-nums">reset {time(resetAt)}</p>}
    </div>
  );
}

/** Reset moment with the day: "15:00" today, "morgen 03:00", or "ma 15:00". */
const until = (iso: string | null | undefined): string => {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const tz = { timeZone: 'Europe/Amsterdam' } as const;
  const day = (x: Date) => x.toLocaleDateString('en-CA', tz);
  const t = d.toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit', ...tz });
  if (day(d) === day(new Date())) return t;
  if (day(d) === day(new Date(Date.now() + 86_400_000))) return `morgen ${t}`;
  return `${d.toLocaleDateString('nl-NL', { weekday: 'short', ...tz })} ${t}`;
};

/** Slim usage bar for the account list: percentage, bar, and below it until when (red once full). */
function AccBar({ label, pct, resetAt }: { label: string; pct: number | undefined; resetAt?: string | null }) {
  const p = Math.round(pct ?? 0);
  const full = pct !== undefined && p >= 100;
  const rt = until(resetAt);
  const desc = `${label}: ${pct === undefined ? 'onbekend' : `${p}%`}${rt ? `, tot ${rt}` : ''}`;
  return (
    <div className="min-w-0" title={desc}>
      <div className="acc-ul"><span>{label}</span><em className={clsx(full && 'full')}>{pct === undefined ? '–' : `${p}%`}</em></div>
      <span className="acc-tr" role="progressbar" aria-label={desc} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, p)}>
        <s style={{ width: `${Math.min(100, Math.max(2, p))}%`, background: full ? 'var(--bad)' : p >= 80 ? '#e6b800' : 'var(--ok)' }} />
      </span>
      {rt && <span key={rt} className={clsx('acc-rt', full && 'full')} aria-hidden>tot {rt}</span>}
    </div>
  );
}

const reducedMotion = () => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Nearest scrolling ancestor (the page may scroll inside a container, not the window). */
function scrollParent(el: HTMLElement): HTMLElement {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if ((o === 'auto' || o === 'scroll') && p.scrollHeight > p.clientHeight) return p;
  }
  return (document.scrollingElement ?? document.documentElement) as HTMLElement;
}

interface Drag {
  slot: number; i0: number; pointerId: number; startY: number; y: number; startScroll: number; sp: HTMLElement;
  tops: number[]; hs: number[]; slots: number[]; target: number; moved: boolean; raf: number;
}

const moveSlot = (list: ClaudeAccountInfo[], from: number, to: number): ClaudeAccountInfo[] => {
  const n = [...list];
  n.splice(to, 0, n.splice(from, 1)[0]);
  return n;
};

/**
 * Claude accounts in one list: position 1 goes first, the next takes over at 95% (automatic switching).
 * Sortable by dragging (Pointer Events + FLIP), with the keyboard, or with the Up/Down buttons.
 */
export default function ClaudeAccounts({ onEmpty }: { onEmpty?: () => void }) {
  const t = useTranslations('ui');
  const [accounts, setAccounts] = useState<ClaudeAccountInfo[] | null>(null);
  const [auto, setAuto] = useState(true);
  const [excluded, setExcluded] = useState<number[]>([]);
  const [adding, setAdding] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [removing, setRemoving] = useState<number | null>(null);
  const [menu, setMenu] = useState<{ slot: number; out: boolean } | null>(null);
  const [dragSlot, setDragSlot] = useState<number | null>(null);
  const [preview, setPreview] = useState<number[] | null>(null);
  const [fresh, setFresh] = useState<number | null>(null);
  const [confirmSlot, setConfirmSlot] = useState<number | null>(null);
  const [live, setLive] = useState('');
  const [flip, setFlip] = useState(0);
  // expired logins: link a slot again (reauth=<slot> in the URL comes from the chat)
  const [re, setRe] = useState<{ slot: number; url: string } | null>(null);
  const [reCode, setReCode] = useState('');
  const [reDone, setReDone] = useState<number | null>(null);
  const [ring, setRing] = useState<number | null>(null);
  const [back, setBack] = useState<string | null>(null);
  const reqSlot = useRef<number | null>(null);

  const listRef = useRef<HTMLUListElement>(null);
  const rowEls = useRef(new Map<number, HTMLLIElement>());
  const snapRef = useRef<{ tops: Map<number, number>; focus: HTMLElement | null } | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const accRef = useRef<ClaudeAccountInfo[] | null>(null);
  const pending = useRef(0);
  const pre = useRef<{ slot: number; pointerId: number; ox: number; oy: number; y: number; timer: number } | null>(null);
  const mnRefs = useRef(new Map<number, HTMLButtonElement>());
  const popRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const known = useRef<Set<number> | null>(null);
  accRef.current = accounts;

  const load = useCallback(() => {
    if (pending.current || dragRef.current) return;
    claudeAuth.accounts().then((r) => {
      if (pending.current || dragRef.current) return;
      const slots = new Set(r.accounts.map((a) => a.slot));
      const added = known.current ? r.accounts.find((a) => !known.current!.has(a.slot)) : undefined;
      known.current = slots;
      if (added) setFresh(added.slot);
      setAccounts(r.accounts);
    }).catch((e: Error) => setError(e.message));
  }, []);
  useEffect(() => { load(); const i = setInterval(load, 60_000); return () => clearInterval(i); }, [load]);
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const r = q.get('reauth');
    if (r && /^\d+$/.test(r)) reqSlot.current = Number(r);
    setBack(q.get('terug'));
  }, []);
  useEffect(() => {
    const slot = reqSlot.current;
    if (slot === null || !accounts?.some((a) => a.slot === slot)) return;
    reqSlot.current = null;
    setRing(slot);
    rowEls.current.get(slot)?.scrollIntoView({ block: 'center', behavior: reducedMotion() ? 'auto' : 'smooth' });
    const id = setTimeout(() => setRing(null), 1600);
    return () => clearTimeout(id);
  }, [accounts]);
  useEffect(() => { claudeAuth.switching().then((v) => { setAuto(v.auto); setExcluded(v.excluded ?? []); }).catch(() => { /* optional */ }); }, []);

  // a freshly added row: highlight 1.5 s, scroll into view
  useEffect(() => {
    if (fresh === null) return;
    rowEls.current.get(fresh)?.scrollIntoView({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' });
    const id = setTimeout(() => setFresh(null), 1600);
    return () => clearTimeout(id);
  }, [fresh]);

  // ── FLIP: rows slide from their old place to the new one ──
  function snapshot() {
    const tops = new Map<number, number>();
    rowEls.current.forEach((el, s) => tops.set(s, el.getBoundingClientRect().top));
    snapRef.current = { tops, focus: document.activeElement instanceof HTMLElement ? document.activeElement : null };
  }
  useLayoutEffect(() => {
    const snap = snapRef.current;
    if (!snap) return;
    snapRef.current = null;
    const moved: HTMLLIElement[] = [];
    rowEls.current.forEach((el) => { el.classList.remove('is-flip'); el.style.transform = ''; });
    if (!reducedMotion()) {
      rowEls.current.forEach((el, s) => {
        const old = snap.tops.get(s);
        if (old === undefined) return;
        const d = old - el.getBoundingClientRect().top;
        if (Math.abs(d) < 1) return;
        el.style.transform = `translateY(${d}px)`;
        moved.push(el);
      });
      void listRef.current?.offsetHeight;
      for (const el of moved) {
        el.classList.add('is-flip');
        el.style.transform = '';
        const done = () => el.classList.remove('is-flip');
        el.addEventListener('transitionend', (e) => { if (e.propertyName === 'transform') done(); }, { once: true });
        setTimeout(done, 400);
      }
    }
    // moving a focused node can drop focus: give it back
    if (snap.focus && snap.focus.isConnected && document.activeElement !== snap.focus) snap.focus.focus({ preventScroll: true });
  }, [flip]);

  const visible = (accounts ?? []).filter((a) => a.slot !== removing);
  const order = preview ?? visible.map((a) => a.slot);
  const posOf = (slot: number) => order.indexOf(slot) + 1;
  const count = visible.length;
  const subtext = count <= 1 ? 'Je chats gebruiken dit account.'
    : 'Het bovenste account gaat eerst; bij 95% neemt het volgende over. Met de schakelaar bepaal je wie meedoet.';
  const taking = order.filter((s) => !excluded.includes(s));
  const nameOf = (a: ClaudeAccountInfo) => a.email ?? `Account ${posOf(a.slot)}`;

  async function persist(next: ClaudeAccountInfo[], prev: ClaudeAccountInfo[], nextAuto = auto, prevAuto = auto, nextEx = excluded, prevEx = excluded) {
    setError('');
    pending.current++;
    try {
      await claudeAuth.setSwitching({ auto: nextAuto, order: next.map((a) => a.slot), excluded: nextEx });
    } catch (e) {
      snapshot(); setAccounts(prev); setAuto(prevAuto); setExcluded(prevEx); setFlip((n) => n + 1);
      setError((e as Error).message || 'Opslaan mislukt');
    } finally { pending.current--; }
    load();
  }

  function reorder(list: ClaudeAccountInfo[], slot: number, to: number): ClaudeAccountInfo[] | null {
    const from = list.findIndex((a) => a.slot === slot);
    if (from < 0 || to < 0 || to >= list.length || from === to) return null;
    return moveSlot(list, from, to);
  }

  function announce(list: ClaudeAccountInfo[], slot: number) {
    const a = list.find((x) => x.slot === slot);
    if (a) setLive(`${a.email ?? 'Account'} staat nu op positie ${list.indexOf(a) + 1} van ${list.length}.`);
  }

  /** Up/Down buttons and keyboard: one step, saved at once (keyboard saves on drop). */
  function step(slot: number, delta: number, save: boolean) {
    const cur = accRef.current; if (!cur) return;
    const next = reorder(cur, slot, cur.findIndex((a) => a.slot === slot) + delta);
    if (!next) return;
    snapshot(); setAccounts(next); setFlip((n) => n + 1); announce(next, slot);
    if (save) void persist(next, cur);
  }

  function setAutoSwitch(v: boolean) {
    const cur = accRef.current ?? [];
    const prev = auto;
    setAuto(v);
    void persist(cur, cur, v, prev);
  }

  function setTakesPart(slot: number, on: boolean) {
    const cur = accRef.current ?? [];
    const prev = excluded;
    const next = on ? prev.filter((s) => s !== slot) : [...new Set([...prev, slot])];
    setExcluded(next);
    void persist(cur, cur, auto, auto, next, prev);
  }

  // ── Drag with a pointer (mouse and touch) ──
  function update(d: Drag) {
    const scroll = d.sp === document.scrollingElement ? window.scrollY : d.sp.scrollTop;
    const n = d.tops.length;
    const minDy = d.tops[0] - d.tops[d.i0];
    const maxDy = d.tops[n - 1] + d.hs[n - 1] - d.hs[d.i0] - d.tops[d.i0];
    const dy = Math.max(minDy, Math.min(maxDy, d.y - d.startY + scroll - d.startScroll));
    const reduce = reducedMotion();
    const el = rowEls.current.get(d.slot);
    if (el && !reduce) el.style.transform = `translateY(${dy}px) scale(1.02)`;
    const center = d.tops[d.i0] + dy + d.hs[d.i0] / 2;
    let target = 0;
    for (let j = 0; j < n; j++) if (j !== d.i0 && center > d.tops[j] + d.hs[j] / 2) target++;
    if (target === d.target) return;
    d.target = target;
    if (!reduce) {
      d.slots.forEach((s, j) => {
        if (j === d.i0) return;
        const shift = d.i0 < j && j <= target ? -d.hs[d.i0] : target <= j && j < d.i0 ? d.hs[d.i0] : 0;
        const r = rowEls.current.get(s);
        if (r) r.style.transform = shift ? `translateY(${shift}px)` : '';
      });
    }
    const slots = d.slots.filter((s) => s !== d.slot);
    slots.splice(target, 0, d.slot);
    setPreview(slots);
    setLive(`Positie ${target + 1} van ${n}.`);
  }

  function autoScroll(d: Drag) {
    const tick = () => {
      if (dragRef.current !== d) return;
      if (d.moved) {
        const isDoc = d.sp === document.scrollingElement;
        const r = isDoc ? { top: 0, bottom: window.innerHeight } : d.sp.getBoundingClientRect();
        const top = Math.max(0, r.top), bottom = Math.min(window.innerHeight, r.bottom);
        let v = 0;
        if (d.y < top + 56) v = -Math.ceil(Math.min(14, (top + 56 - d.y) / 4));
        else if (d.y > bottom - 56) v = Math.ceil(Math.min(14, (d.y - (bottom - 56)) / 4));
        if (v) { if (isDoc) window.scrollBy(0, v); else d.sp.scrollTop += v; update(d); }
      }
      d.raf = requestAnimationFrame(tick);
    };
    d.raf = requestAnimationFrame(tick);
  }

  function startDrag(el: HTMLElement, slot: number, pointerId: number, y: number, moved: boolean) {
    const list = accRef.current;
    if (!list || dragRef.current || !listRef.current) return;
    const slots = list.map((a) => a.slot);
    const els = slots.map((x) => rowEls.current.get(x));
    if (els.some((x) => !x)) return;
    const sp = scrollParent(listRef.current);
    const scroll = sp === document.scrollingElement ? window.scrollY : sp.scrollTop;
    const rects = els.map((x) => x!.getBoundingClientRect());
    const d: Drag = {
      slot, i0: slots.indexOf(slot), pointerId, startY: y, y, startScroll: scroll, sp,
      tops: rects.map((r) => r.top + scroll), hs: rects.map((r) => r.height), slots, target: slots.indexOf(slot), moved, raf: 0,
    };
    dragRef.current = d;
    try { el.setPointerCapture(pointerId); } catch { /* ignore */ }
    autoScroll(d);
    if (moved) { setDragSlot(slot); navigator.vibrate?.(8); update(d); }
  }

  /** Mouse: drag the row (4-5 px threshold). Touch: drag the badge at once, or press the row ~350 ms. */
  function onRowDown(e: React.PointerEvent<HTMLLIElement>, slot: number) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const tg = e.target as HTMLElement;
    if (tg.closest('button, [role="switch"], a, input')) return;
    if (menu || dragRef.current || pre.current || confirmSlot !== null) return;
    const el = e.currentTarget, pointerId = e.pointerId;
    if (e.pointerType === 'touch' && !tg.closest('.acc-badge')) {
      const p = { slot, pointerId, ox: e.clientX, oy: e.clientY, y: e.clientY, timer: 0 };
      p.timer = window.setTimeout(() => { pre.current = null; if (el.isConnected) startDrag(el, slot, pointerId, p.y, true); }, 350);
      pre.current = p;
      return;
    }
    startDrag(el, slot, pointerId, e.clientY, false);
  }

  function onRowMove(e: React.PointerEvent<HTMLLIElement>) {
    const p = pre.current;
    if (p && p.pointerId === e.pointerId) {
      p.y = e.clientY;
      if (Math.hypot(e.clientX - p.ox, e.clientY - p.oy) > 8) { clearTimeout(p.timer); pre.current = null; }
      return;
    }
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    d.y = e.clientY;
    if (!d.moved) {
      if (Math.abs(d.y - d.startY) < 5) return;
      d.moved = true;
      setDragSlot(d.slot);
      navigator.vibrate?.(8);
    }
    update(d);
  }

  function endDrag(e: React.PointerEvent<HTMLLIElement>, cancel: boolean) {
    const p = pre.current;
    if (p && p.pointerId === e.pointerId) { clearTimeout(p.timer); pre.current = null; return; }
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    cancelAnimationFrame(d.raf);
    dragRef.current = null;
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    if (!d.moved) return;
    const cur = accRef.current ?? [];
    const next = cancel ? null : reorder(cur, d.slot, d.target);
    snapshot();
    setDragSlot(null); setPreview(null);
    if (next) { setAccounts(next); announce(next, d.slot); }
    setFlip((n) => n + 1);
    if (next) void persist(next, cur);
  }

  // a long press may not scroll the page
  useEffect(() => {
    if (dragSlot === null) return;
    const stop = (e: TouchEvent) => { if (e.cancelable) e.preventDefault(); };
    window.addEventListener('touchmove', stop, { passive: false });
    return () => window.removeEventListener('touchmove', stop);
  }, [dragSlot]);

  // ── ⋯ menu (portal, fixed) ──
  function closeMenu(refocus = true) {
    const m = menu;
    if (!m || m.out) return;
    setMenu({ ...m, out: true });
    if (refocus) mnRefs.current.get(m.slot)?.focus({ preventScroll: true });
    setTimeout(() => setMenu((x) => (x && x.slot === m.slot ? null : x)), reducedMotion() ? 100 : 130);
  }
  function toggleMenu(slot: number) {
    if (dragRef.current) return;
    if (menu && !menu.out && menu.slot === slot) closeMenu(); else setMenu({ slot, out: false });
  }
  useLayoutEffect(() => {
    if (!menu || menu.out) return;
    const b = mnRefs.current.get(menu.slot), pop = popRef.current;
    if (!b || !pop) return;
    const r = b.getBoundingClientRect(), h = pop.offsetHeight;
    const up = r.bottom + 4 + h > window.innerHeight - 8 && r.top - 4 - h > 8;
    pop.classList.toggle('up', up);
    pop.style.top = `${up ? r.top - 4 - h : r.bottom + 4}px`;
    pop.style.right = `${Math.max(8, window.innerWidth - r.right - 2)}px`;
    pop.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
  }, [menu?.slot, menu?.out]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!menu || menu.out) return;
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (popRef.current?.contains(t) || mnRefs.current.get(menu.slot)?.contains(t)) return;
      closeMenu(false);
    };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); closeMenu(); } };
    const away = () => closeMenu(false);
    document.addEventListener('pointerdown', down, true);
    window.addEventListener('keydown', key);
    window.addEventListener('resize', away);
    window.addEventListener('scroll', away, true);
    return () => {
      document.removeEventListener('pointerdown', down, true);
      window.removeEventListener('keydown', key);
      window.removeEventListener('resize', away);
      window.removeEventListener('scroll', away, true);
    };
  }); // eslint-disable-line react-hooks/exhaustive-deps
  function onPopKey(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.key === 'Tab') { closeMenu(false); return; }
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
  }

  // confirmation in the row: focus Cancel, Escape cancels
  useEffect(() => {
    if (confirmSlot === null) return;
    const slot = confirmSlot;
    cancelRef.current?.focus({ preventScroll: true });
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { setConfirmSlot(null); mnRefs.current.get(slot)?.focus({ preventScroll: true }); } };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [confirmSlot]);

  // ── Add / remove ──
  async function startAdd() {
    setError(''); setBusy(true);
    try {
      const r = await claudeAuth.start(true);
      setUrl(r.url); setAdding(true);
      window.open(r.url, '_blank', 'noopener');
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  async function startRe(slot: number) {
    setError(''); setBusy(true);
    try {
      const r = await claudeAuth.start({ slot });
      setRe({ slot, url: r.url }); setReCode('');
      window.open(r.url, '_blank', 'noopener');
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  async function submitRe() {
    if (!re || !reCode.trim()) return;
    setError(''); setBusy(true);
    try {
      await claudeAuth.submitCode(reCode.trim());
      const slot = re.slot;
      setRe(null); setReCode(''); setReDone(slot);
      setLive('Account opnieuw gekoppeld');
      load();
      setTimeout(() => setReDone((cur) => (cur === slot ? null : cur)), 6000);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  async function submit() {
    if (!code.trim()) return;
    setError(''); setBusy(true);
    try {
      await claudeAuth.submitCode(code.trim());
      setAdding(false); setUrl(null); setCode('');
      load();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  async function remove(a: ClaudeAccountInfo) {
    setError('');
    try { await claudeAuth.removeAccount(a.slot); } catch (e) { setError((e as Error).message); return; }
    setConfirmSlot(null);
    setRemoving(a.slot);
    const left = (accRef.current ?? []).filter((x) => x.slot !== a.slot).length;
    setTimeout(() => {
      setAccounts((cur) => (cur ?? []).filter((x) => x.slot !== a.slot));
      known.current?.delete(a.slot);
      setRemoving(null);
      if (left === 0) onEmpty?.(); else load();
    }, reducedMotion() ? 120 : 270);
  }

  return (
    <section className="pf mt-2">
      <div className="mb-4">
        <h2 className="text-xl font-semibold text-(--text)">Claude-accounts</h2>
        <p key={subtext} className="pf-fade text-sm text-(--muted) mt-1" style={{ maxWidth: '68ch', minHeight: 20 }}>{accounts ? subtext : ''}</p>
      </div>

      {error && <p role="alert" className="text-sm text-(--bad) mb-3">{error}</p>}
      {back && reDone !== null && (
        <p className="text-sm mb-3"><a href={`/chat/${encodeURIComponent(back)}`} className="text-(--accent) underline">Terug naar de chat</a></p>
      )}

      {accounts === null ? (
        <div className="h-16 rounded-card bg-(--input) animate-pulse" />
      ) : (
        <div className="acc-card">
          <div className={clsx('ll-fold', count < 2 && 'is-shut')} inert={count < 2}>
            <div>
              <label className="acc-head">
                <span><b>Automatisch wisselen</b></span>
                <Toggle checked={auto} label="Automatisch wisselen in chats" onChange={setAutoSwitch} />
              </label>
            </div>
          </div>
          <ul ref={listRef} className={clsx('acc-list', dragSlot !== null && 'is-dragging')} aria-label="Claude-accounts in volgorde">
            {accounts.map((a) => {
              const pos = posOf(a.slot);
              const isEx = count > 1 && excluded.includes(a.slot);
              const lastOne = !isEx && taking.length <= 1;
              const lifted = dragSlot === a.slot;
              const conf = confirmSlot === a.slot;
              const name = a.email ?? `account ${pos}`;
              const mi = menu?.slot === a.slot && !menu.out;
              return (
                <li key={a.slot} ref={(el) => { if (el) rowEls.current.set(a.slot, el); else rowEls.current.delete(a.slot); }}
                  data-slot={a.slot} id={`acc-${a.slot}`}
                  onPointerDown={(e) => onRowDown(e, a.slot)} onPointerMove={onRowMove}
                  onPointerUp={(e) => endDrag(e, false)} onPointerCancel={(e) => endDrag(e, true)}
                  onContextMenu={(e) => { if (!(e.target as HTMLElement).closest('input')) e.preventDefault(); }}
                  className={clsx('acc-li', removing === a.slot && 'is-shut', lifted && 'is-lifted', isEx && 'is-skip', a.active && 'is-use', fresh === a.slot && 'is-new', ring === a.slot && 'is-ring')}>
                  <div className="acc-in">
                    <div className="acc-r">
                      <div className={clsx('acc-stack', conf && 'is-conf')}>
                        <div className="acc-main" inert={conf}>
                          <div className={clsx('acc-t', count < 2 && 'solo')}>
                            <span className="acc-badge" role="img" aria-label={`Positie ${pos}${a.active ? ', in gebruik' : ''}`}><span key={pos} className="acc-num">{pos}</span></span>
                            <p className="acc-email" title={a.email ?? undefined}>{nameOf(a)}</p>
                            {a.needsReauth && <span className="acc-pill">Verlopen</span>}
                            {!a.needsReauth && reDone === a.slot && <span className="acc-pill is-ok" role="status">Gekoppeld</span>}
                            {a.needsReauth && <button type="button" className="acc-re" disabled={busy} onClick={() => void startRe(a.slot)}>Opnieuw koppelen</button>}
                            {count > 1 && <Toggle checked={!isEx} disabled={lastOne || !auto} label={`Meedoen met wisselen: ${name}`} onChange={(v) => setTakesPart(a.slot, v)} />}
                            <button type="button" className="acc-mn" ref={(el) => { if (el) mnRefs.current.set(a.slot, el); else mnRefs.current.delete(a.slot); }}
                              aria-label={`Meer acties voor ${name}`} aria-haspopup="menu" aria-expanded={mi}
                              onClick={() => toggleMenu(a.slot)}><Dots /></button>
                          </div>
                          <div className="acc-use">
                            <AccBar label={t('session')} pct={a.usage?.session?.pct} resetAt={a.usage?.session?.resetAt} />
                            <AccBar label={t('week')} pct={a.usage?.weekly?.pct} resetAt={a.usage?.weekly?.resetAt} />
                          </div>
                        </div>
                        <div className="acc-cf" role="group" aria-label="Account ontkoppelen" inert={!conf}>
                          <p>Account ontkoppelen? Gesprekken blijven bewaard.</p>
                          <div>
                            <button type="button" ref={conf ? cancelRef : undefined} onClick={() => { setConfirmSlot(null); mnRefs.current.get(a.slot)?.focus({ preventScroll: true }); }}>Annuleren</button>
                            <button type="button" className="dng" onClick={() => void remove(a)}>Ontkoppelen</button>
                          </div>
                        </div>
                      </div>
                    </div>
                    <div className={clsx('ll-fold', re?.slot !== a.slot && 'is-shut')} inert={re?.slot !== a.slot} onPointerDown={(e) => e.stopPropagation()}>
                      <div>
                        <div className="acc-reopen space-y-3">
                          <p className="text-sm text-(--text)">
                            Log in met <strong>{a.email ?? 'dit account'}</strong> in het venster dat net openging
                            {re?.slot === a.slot && <> (<a href={re.url} target="_blank" rel="noreferrer" className="text-(--accent) underline">opnieuw openen</a>)</>}.
                            Kopieer daarna de code en plak die hier.
                          </p>
                          <div className="flex flex-col gap-2 sm:flex-row">
                            <input value={reCode} onChange={(e) => setReCode(e.target.value)} placeholder="Code#state…" autoComplete="off" spellCheck={false}
                              aria-label={`Inlogcode voor ${name}`}
                              className="flex-1 min-w-0 px-3.5 py-2.5 rounded-control bg-(--bg) border border-(--border) text-(--text) text-base sm:text-sm font-mono outline-none focus:border-(--accent)" />
                            <button onClick={() => void submitRe()} disabled={busy || !reCode.trim()}
                              className="px-4 py-2 min-h-11 rounded-control bg-(--accent-strong) text-white text-sm font-medium disabled:opacity-50">
                              {busy ? 'Koppelen…' : 'Koppelen'}
                            </button>
                            <button onClick={() => { setRe(null); setReCode(''); }} className="pf-btn pf-t32">Annuleren</button>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {menu && typeof document !== 'undefined' && (() => {
        const a = (accounts ?? []).find((x) => x.slot === menu.slot);
        if (!a) return null;
        const pos = posOf(a.slot);
        return createPortal(
          <div ref={popRef} role="menu" aria-label={`Acties voor ${a.email ?? `account ${pos}`}`} className={clsx('acc-pop', menu.out && 'is-out')} style={{ top: -999, right: 8 }} onKeyDown={onPopKey}>
            {a.plan && <small>{a.plan}-abonnement</small>}
            <button type="button" role="menuitem" disabled={pos <= 1} onClick={() => { closeMenu(); step(a.slot, -1, true); }}><Up />Omhoog</button>
            <button type="button" role="menuitem" disabled={pos >= count} onClick={() => { closeMenu(); step(a.slot, 1, true); }}><Down />Omlaag</button>
            {a.needsReauth && <button type="button" role="menuitem" onClick={() => { closeMenu(false); void startRe(a.slot); }}>Opnieuw koppelen</button>}
            <hr />
            <button type="button" role="menuitem" className="d" onClick={() => { closeMenu(false); setConfirmSlot(a.slot); }}><Unlink />Ontkoppelen…</button>
          </div>, document.body);
      })()}
      <div className="sr-only" aria-live="polite">{live}</div>

      <button type="button" className="acc-add" onClick={() => { if (!adding) void startAdd(); }} disabled={busy && !adding}>
        + Account toevoegen
      </button>

      <div className={clsx('ll-fold', !adding && 'is-shut')} inert={!adding}>
        <div>
          <div className="rounded-card border border-(--border) bg-(--input) p-5 mt-3 space-y-3">
            <p className="text-sm text-(--text)">
              Log in met het <strong>andere</strong> Claude-account in het venster dat net openging
              {url && <> (<a href={url} target="_blank" rel="noreferrer" className="text-(--accent) underline">opnieuw openen</a>)</>}.
              Kopieer daarna de code en plak die hier.
            </p>
            <div className="flex flex-col gap-2 sm:flex-row">
              <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="Code#state…" autoComplete="off" spellCheck={false}
                aria-label="Inlogcode van het account"
                className="flex-1 min-w-0 px-3.5 py-2.5 rounded-control bg-(--bg) border border-(--border) text-(--text) text-base sm:text-sm font-mono outline-none focus:border-(--accent)" />
              <button onClick={() => void submit()} disabled={busy || !code.trim()}
                className="px-4 py-2 min-h-11 rounded-control bg-(--accent-strong) text-white text-sm font-medium disabled:opacity-50">
                {busy ? 'Koppelen…' : 'Koppelen'}
              </button>
              <button onClick={() => { setAdding(false); setUrl(null); setCode(''); }} className="pf-btn pf-t32">Annuleren</button>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
