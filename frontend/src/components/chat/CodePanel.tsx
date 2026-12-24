'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import { useLocale, useTranslations } from '@/lib/i18n';
import { readCache, useMigrateCache, useSavePref, useServerPref } from '@/lib/uiPrefs';
import type { Message } from '@/types';
import { ImagePanelView, imgUrl, type PanelImage } from './ImagePanel';
import './codepanel.css';

/* ---------- talen ---------- */
interface Lang { hl: string; label: string; load: () => Promise<{ default: unknown }> }
const L: Record<string, Lang> = {
  powershell: { hl: 'powershell', label: 'PowerShell', load: () => import('highlight.js/lib/languages/powershell') },
  bash: { hl: 'bash', label: 'Shell', load: () => import('highlight.js/lib/languages/bash') },
  python: { hl: 'python', label: 'Python', load: () => import('highlight.js/lib/languages/python') },
  javascript: { hl: 'javascript', label: 'JavaScript', load: () => import('highlight.js/lib/languages/javascript') },
  typescript: { hl: 'typescript', label: 'TypeScript', load: () => import('highlight.js/lib/languages/typescript') },
  json: { hl: 'json', label: 'JSON', load: () => import('highlight.js/lib/languages/json') },
  yaml: { hl: 'yaml', label: 'YAML', load: () => import('highlight.js/lib/languages/yaml') },
  xml: { hl: 'xml', label: 'XML', load: () => import('highlight.js/lib/languages/xml') },
  sql: { hl: 'sql', label: 'SQL', load: () => import('highlight.js/lib/languages/sql') },
  dos: { hl: 'dos', label: 'Batch', load: () => import('highlight.js/lib/languages/dos') },
  php: { hl: 'php', label: 'PHP', load: () => import('highlight.js/lib/languages/php') },
  go: { hl: 'go', label: 'Go', load: () => import('highlight.js/lib/languages/go') },
  rust: { hl: 'rust', label: 'Rust', load: () => import('highlight.js/lib/languages/rust') },
  java: { hl: 'java', label: 'Java', load: () => import('highlight.js/lib/languages/java') },
  csharp: { hl: 'csharp', label: 'C#', load: () => import('highlight.js/lib/languages/csharp') },
  cpp: { hl: 'cpp', label: 'C/C++', load: () => import('highlight.js/lib/languages/cpp') },
  ruby: { hl: 'ruby', label: 'Ruby', load: () => import('highlight.js/lib/languages/ruby') },
  css: { hl: 'css', label: 'CSS', load: () => import('highlight.js/lib/languages/css') },
  ini: { hl: 'ini', label: 'INI', load: () => import('highlight.js/lib/languages/ini') },
  vbscript: { hl: 'vbscript', label: 'VBScript', load: () => import('highlight.js/lib/languages/vbscript') },
  lua: { hl: 'lua', label: 'Lua', load: () => import('highlight.js/lib/languages/lua') },
  perl: { hl: 'perl', label: 'Perl', load: () => import('highlight.js/lib/languages/perl') },
};
const EXT: Record<string, string> = {
  ps1: 'powershell', psm1: 'powershell', psd1: 'powershell', sh: 'bash', bash: 'bash', zsh: 'bash', py: 'python',
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript',
  json: 'json', yaml: 'yaml', yml: 'yaml', xml: 'xml', xsd: 'xml', xaml: 'xml', plist: 'xml', csproj: 'xml', html: 'xml', htm: 'xml',
  sql: 'sql', bat: 'dos', cmd: 'dos', php: 'php', go: 'go', rs: 'rust', java: 'java', cs: 'csharp', c: 'cpp', cpp: 'cpp', h: 'cpp',
  rb: 'ruby', css: 'css', ini: 'ini', conf: 'ini', cfg: 'ini', toml: 'ini', reg: 'ini', vbs: 'vbscript', lua: 'lua', pl: 'perl',
};
const extOf = (name: string) => (name.split('.').pop() ?? '').toLowerCase();
export const isCodeFile = (name: string) => extOf(name) in EXT;

type Hljs = { registerLanguage: (n: string, l: unknown) => void; getLanguage: (n: string) => unknown; highlight: (c: string, o: { language: string; ignoreIllegals?: boolean }) => { value: string } };
let hljsP: Promise<Hljs> | null = null;
const loaded = new Set<string>();
async function highlighter(lang: string): Promise<Hljs> {
  hljsP ??= import('highlight.js/lib/core').then(m => m.default as unknown as Hljs);
  const h = await hljsP;
  if (!loaded.has(lang)) { h.registerLanguage(lang, (await L[lang].load()).default); loaded.add(lang); }
  return h;
}
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** highlight.js geeft een string met spans die over regels heen lopen (blokcommentaar); hier per regel afgesloten en heropend. */
function splitHtmlLines(html: string): string[] {
  const out: string[] = []; const stack: string[] = []; let cur = '';
  for (const m of html.matchAll(/(<span[^>]*>)|(<\/span>)|(\n)|([^<\n]+)/g)) {
    if (m[1]) { stack.push(m[1]); cur += m[1]; }
    else if (m[2]) { stack.pop(); cur += m[2]; }
    else if (m[3]) { cur += '</span>'.repeat(stack.length); out.push(cur); cur = stack.join(''); }
    else cur += m[4];
  }
  out.push(cur);
  return out;
}
const MAX_LINES = 5000;
async function highlightLines(text: string, lang: string): Promise<string[]> {
  const raw = text.split(/\r?\n/);
  if (raw.length > MAX_LINES) raw.length = MAX_LINES;
  const src = raw.join('\n');
  try {
    const h = await highlighter(lang);
    let html = h.highlight(src, { language: lang, ignoreIllegals: true }).value;
    // PowerShell: highlight.js tags [string] and cmdlets alike as built_in; without a hyphen it is a type (VS Code colours it teal)
    if (lang === 'powershell') html = html.replace(/<span class="hljs-built_in">([A-Za-z.]+)<\/span>/g, '<span class="hljs-type">$1</span>');
    return splitHtmlLines(html);
  } catch { return raw.map(esc); }
}

/* ---------- bestand ophalen ---------- */
interface Loaded { text: string; size: number }
const fileCache = new Map<string, Promise<Loaded>>();
const loadFile = (cid: string, aid: string) => {
  const k = `${cid}/${aid}`;
  if (!fileCache.has(k)) {
    const p = fetch(`/api/conversations/${cid}/attachments/${aid}/content`, { credentials: 'include' })
      .then(async r => { if (!r.ok) throw new Error(String(r.status)); const b = await r.blob(); return { text: await b.text(), size: b.size }; });
    p.catch(() => fileCache.delete(k));
    fileCache.set(k, p);
  }
  return fileCache.get(k)!;
};
function fmtSize(n: number, locale: string): string {
  const f = (v: number, d: number) => new Intl.NumberFormat(locale, { maximumFractionDigits: d }).format(v);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${f(n / 1024, n < 10 * 1024 ? 1 : 0)} kB`;
  return `${f(n / 1024 / 1024, 1)} MB`;
}

/* ---------- inhoud analyseren ---------- */
interface Fn { name: string; line: number }
function findFunctions(lines: string[], lang: string): Fn[] {
  const res: Fn[] = [];
  const pats: RegExp[] = {
    powershell: [/^\s*(?:function|filter)\s+([\w\-:.]+)/i],
    bash: [/^\s*function\s+([\w\-:.]+)/, /^\s*([\w\-:.]+)\s*\(\)\s*\{?/],
    python: [/^\s*(?:async\s+)?def\s+(\w+)/, /^\s*class\s+(\w+)/],
    javascript: [/^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\*?\s+(\w+)/, /^\s*(?:export\s+)?(?:const|let)\s+(\w+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*=>/],
    typescript: [/^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\*?\s+(\w+)/, /^\s*(?:export\s+)?(?:const|let)\s+(\w+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*(?::[^=]+)?=>/],
    go: [/^func\s+(?:\([^)]*\)\s*)?(\w+)/],
    php: [/^\s*(?:(?:public|private|protected|static)\s+)*function\s+(\w+)/],
    sql: [/^\s*create\s+(?:or\s+replace\s+)?(?:function|procedure)\s+([\w.\[\]"]+)/i],
    rust: [/^\s*(?:pub\s+)?(?:async\s+)?fn\s+(\w+)/],
    ruby: [/^\s*def\s+([\w.?!]+)/],
    lua: [/^\s*(?:local\s+)?function\s+([\w.:]+)/],
    perl: [/^\s*sub\s+(\w+)/],
    vbscript: [/^\s*(?:Public\s+|Private\s+)?(?:Function|Sub)\s+(\w+)/i],
  }[lang] ?? [];
  if (!pats.length) return res;
  lines.forEach((l, i) => { for (const p of pats) { const m = l.match(p); if (m) { res.push({ name: m[1], line: i + 1 }); break; } } });
  return res;
}
const SYSTEM_RE = /\.IsSystem\b|NT AUTHORITY\\+SYSTEM|S-1-5-18|\b(?:als|as) SYSTEM\b/i;

/* ---------- diff ---------- */
interface Op { t: 'eq' | 'add' | 'del'; a: number; b: number }
function diffLines(a: string[], b: string[]): Op[] {
  let s = 0; while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length, eb = b.length; while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  const ops: Op[] = [];
  for (let i = 0; i < s; i++) ops.push({ t: 'eq', a: i, b: i });
  const n = ea - s, m = eb - s;
  if (n * m > 4_000_000) {
    for (let i = 0; i < n; i++) ops.push({ t: 'del', a: s + i, b: -1 });
    for (let j = 0; j < m; j++) ops.push({ t: 'add', a: -1, b: s + j });
  } else {
    const w = m + 1; const T = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
      T[i * w + j] = a[s + i] === b[s + j] ? T[(i + 1) * w + j + 1] + 1 : Math.max(T[(i + 1) * w + j], T[i * w + j + 1]);
    let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a[s + i] === b[s + j]) { ops.push({ t: 'eq', a: s + i, b: s + j }); i++; j++; }
      else if (i < n && (j >= m || T[(i + 1) * w + j] >= T[i * w + j + 1])) { ops.push({ t: 'del', a: s + i, b: -1 }); i++; }
      else { ops.push({ t: 'add', a: -1, b: s + j }); j++; }
    }
  }
  for (let i = ea, j = eb; i < a.length; i++, j++) ops.push({ t: 'eq', a: i, b: j });
  return ops;
}

/* ---------- context ---------- */
interface Ctx {
  open: (name: string, aid: string) => void; activeAid: string | null; versionOf: (name: string, aid: string) => { n: number; total: number } | null;
  /** image panel: shares the slot with the code panel */
  openImage: (src: string, alt: string) => void; openLatestImage: () => void; imageCount: number; imageOpen: boolean;
}
const CodePanelCtx = createContext<Ctx | null>(null);
export const useCodePanel = () => useContext(CodePanelCtx);

const MIN = 30, MAX = 50, DEF = 40;
function usePanelPct() {
  const [pct, setPct] = useState(DEF);
  const [dragging, setDragging] = useState(false);
  const server = useServerPref('cp_w');
  const savePref = useSavePref();
  const valid = useCallback((v: unknown): v is number => typeof v === 'number' && v >= MIN && v <= MAX, []);
  useEffect(() => { const v = Number(readCache('cp_w')); if (valid(v)) setPct(v); }, [valid]);
  useEffect(() => { if (server === undefined || dragging) return; setPct(valid(server) ? server : DEF); }, [server, valid, dragging]);
  useMigrateCache('cp_w', server, useCallback((raw: string) => { const v = Number(raw); return valid(v) ? v : undefined; }, [valid]));
  const save = useCallback((v: number | null) => savePref('cp_w', v), [savePref]);
  return { pct, setPct, dragging, setDragging, save };
}

const LINK = /\[([^\]\n]+)\]\((\/api\/conversations\/[\w-]+\/attachments\/([\w-]+)\/content)\)/g;

export function CodePanelProvider({ conversationId, messages, children }: { conversationId: string; messages: Message[]; children: React.ReactNode }) {
  const t = useTranslations('chat.codepanel');
  const [mounted, setMounted] = useState(false);
  const [shown, setShown] = useState(false);
  const [file, setFile] = useState<{ name: string; aid: string } | null>(null);
  const [img, setImg] = useState<{ id: string | null; src: string; name: string } | null>(null);
  const [images, setImages] = useState<PanelImage[]>([]);
  const shellRef = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { pct, setPct, dragging, setDragging, save } = usePanelPct();

  // alle versies per bestandsnaam, in volgorde van het gesprek
  const versions = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const m of messages) {
      if (m.role === 'user' || !m.content || !m.content.includes('/attachments/')) continue;
      for (const x of m.content.matchAll(LINK)) {
        if (!isCodeFile(x[1])) continue;
        const arr = map.get(x[1]) ?? []; if (!arr.includes(x[3])) arr.push(x[3]); map.set(x[1], arr);
      }
    }
    return map;
  }, [messages]);

  // all images of the conversation come from the backend (the chat lazy-loads only the latest messages)
  const last = messages[messages.length - 1];
  let lastLinks = 0;
  if (last?.content) { let i = -1; while ((i = last.content.indexOf('/attachments/', i + 1)) >= 0) lastLinks++; }
  const imgKey = `${conversationId}|${messages.length}|${last?.id ?? ''}|${lastLinks}|${last?.attachments?.length ?? 0}`;
  const fetchImages = useCallback(async (cid: string): Promise<PanelImage[]> => {
    try {
      const r = await fetch(`/api/conversations/${cid}/images`, { credentials: 'include' });
      if (!r.ok) return [];
      const rows = (await r.json()) as { id: string; original_name: string }[];
      return rows.map(x => ({ id: x.id, name: x.original_name }));
    } catch { return []; }
  }, []);
  useEffect(() => {
    let dead = false;
    const h = setTimeout(() => { void fetchImages(conversationId).then(r => { if (!dead) setImages(r); }); }, 250);
    return () => { dead = true; clearTimeout(h); };
  }, [imgKey, conversationId, fetchImages]);

  const reveal = useCallback(() => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    setMounted(true);
    requestAnimationFrame(() => requestAnimationFrame(() => setShown(true)));
  }, []);
  const openImage = useCallback((src: string, alt: string) => {
    const m = src.match(/\/attachments\/([\w-]+)\/content$/);
    setFile(null); setImg({ id: m ? m[1] : null, src, name: alt || (m ? '' : src.split('/').pop() || '') });
    reveal();
  }, [reveal]);
  const openLatestImage = useCallback(() => {
    const n = images[0]; if (!n) return;
    setFile(null); setImg({ id: n.id, src: imgUrl(conversationId, n.id), name: n.name }); reveal();
  }, [images, conversationId, reveal]);

  const open = useCallback((name: string, aid: string) => {
    setImg(null);
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    setFile({ name, aid });
    setMounted(true);
    requestAnimationFrame(() => requestAnimationFrame(() => setShown(true)));
  }, []);
  const close = useCallback(() => {
    setShown(false);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => { setMounted(false); setFile(null); setImg(null); timer.current = null; }, 220);
  }, []);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  // ander gesprek: paneel dicht
  const lastConv = useRef(conversationId);
  useEffect(() => {
    if (lastConv.current === conversationId) return;
    lastConv.current = conversationId;
    setShown(false); setMounted(false); setFile(null); setImg(null); setImages([]);
  }, [conversationId]);

  // nieuwe versie van het open bestand: paneel gaat mee naar de nieuwste
  const seen = useRef<{ name: string; n: number } | null>(null);
  const vers = file ? versions.get(file.name) ?? [] : [];
  useEffect(() => {
    if (!file) { seen.current = null; return; }
    const prev = seen.current;
    seen.current = { name: file.name, n: vers.length };
    if (prev && prev.name === file.name && vers.length > prev.n) setFile({ name: file.name, aid: vers[vers.length - 1] });
  }, [file, vers]);

  // Esc sluit
  useEffect(() => {
    if (!shown) return;
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.defaultPrevented) close(); };
    document.addEventListener('keydown', k);
    return () => document.removeEventListener('keydown', k);
  }, [shown, close]);

  const versionOf = useCallback((name: string, aid: string) => {
    const a = versions.get(name); const i = a ? a.indexOf(aid) : -1;
    return a && i >= 0 ? { n: i + 1, total: a.length } : null;
  }, [versions]);
  const ctx = useMemo<Ctx>(() => ({ open, activeAid: shown ? file?.aid ?? null : null, versionOf, openImage, openLatestImage, imageCount: images.length, imageOpen: shown && !!img }), [open, shown, file, versionOf, openImage, openLatestImage, images.length, img]);

  const onDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = shellRef.current; if (!el) return;
    e.preventDefault();
    const r = el.getBoundingClientRect();
    let cur = pct;
    setDragging(true);
    document.documentElement.classList.add('col-dragging');
    const move = (ev: PointerEvent) => { cur = Math.round(Math.min(MAX, Math.max(MIN, ((r.right - ev.clientX) / r.width) * 100))); setPct(cur); };
    const up = () => {
      setDragging(false); save(cur);
      document.documentElement.classList.remove('col-dragging');
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up);
    };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up); window.addEventListener('pointercancel', up);
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const v = Math.min(MAX, Math.max(MIN, pct + (e.key === 'ArrowLeft' ? 2 : -2)));
    setPct(v); save(v);
  };

  return (
    <CodePanelCtx.Provider value={ctx}>
      <div ref={shellRef} className="cp-shell" style={{ '--cp-pct': pct } as React.CSSProperties}>
        <div className="cp-main">{children}</div>
        {mounted && (file || img) && <>
          <div className={clsx('cp-scrim', shown && 'cp-in')} onClick={close} aria-hidden="true" />
          <div className={clsx('cp-side', shown && 'cp-in', dragging && 'cp-drag')}>
            <div role="separator" aria-orientation="vertical" tabIndex={0} aria-label={t('resize')} title={t('resize')} className="cp-split"
              aria-valuemin={MIN} aria-valuemax={MAX} aria-valuenow={pct}
              onPointerDown={onDown} onKeyDown={onKey} onDoubleClick={() => { setPct(DEF); save(null); }}><i /></div>
            {img ? (
              <ImagePanelView cid={conversationId} cur={img} list={images.some(i => i.id === img.id) || !img.id ? images : [{ id: img.id, name: img.name || img.id }, ...images]}
                onSelect={(i) => setImg({ id: i.id, src: imgUrl(conversationId, i.id), name: i.name })} onClose={close} />
            ) : file && <PanelView cid={conversationId} name={file.name} vers={vers.length ? vers : [file.aid]} aid={file.aid}
              onSelect={(aid) => setFile({ name: file.name, aid })} onClose={close} />}
          </div>
        </>}
      </div>
    </CodePanelCtx.Provider>
  );
}

/* ---------- paneel ---------- */
const Svg = ({ d, ...p }: { d: string } & React.SVGProps<SVGSVGElement>) => (
  <svg fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...p}><path d={d} /></svg>
);
const I = {
  copy: 'M9 9h10a1 1 0 011 1v10a1 1 0 01-1 1H9a1 1 0 01-1-1V10a1 1 0 011-1zM5 15H4a1 1 0 01-1-1V4a1 1 0 011-1h10a1 1 0 011 1v1',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  down: 'M12 4v11m0 0l-4-4m4 4l4-4M5 20h14',
  x: 'M6 6l12 12M18 6L6 18',
  warn: 'M12 3l10 18H2L12 3zM12 10v5M12 18h.01',
};

interface Row { k: 'eq' | 'add' | 'del'; no: number; html: string }

function PanelView({ cid, name, vers, aid, onSelect, onClose }: { cid: string; name: string; vers: string[]; aid: string; onSelect: (aid: string) => void; onClose: () => void }) {
  const t = useTranslations('chat.codepanel');
  const { locale } = useLocale();
  const [cur, setCur] = useState<Loaded | null>(null);
  const [prev, setPrev] = useState<Loaded | null>(null);
  const [err, setErr] = useState(false);
  const [diff, setDiff] = useState(false);
  const [copied, setCopied] = useState(false);
  const [hlNew, setHlNew] = useState<string[] | null>(null);
  const [hlOld, setHlOld] = useState<string[] | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const ext = extOf(name);
  const lang = EXT[ext] ?? 'bash';
  const idx = Math.max(0, vers.indexOf(aid));
  const prevAid = idx > 0 ? vers[idx - 1] : null;

  useEffect(() => { let dead = false; setErr(false); setCur(null); void loadFile(cid, aid).then(r => { if (!dead) setCur(r); }, () => { if (!dead) setErr(true); }); return () => { dead = true; }; }, [cid, aid]);
  useEffect(() => { let dead = false; setPrev(null); if (prevAid) void loadFile(cid, prevAid).then(r => { if (!dead) setPrev(r); }, () => { /* geen diff */ }); return () => { dead = true; }; }, [cid, prevAid]);
  useEffect(() => { let dead = false; setHlNew(null); if (cur) void highlightLines(cur.text, lang).then(r => { if (!dead) setHlNew(r); }); return () => { dead = true; }; }, [cur, lang]);
  useEffect(() => { let dead = false; setHlOld(null); if (diff && prev) void highlightLines(prev.text, lang).then(r => { if (!dead) setHlOld(r); }); return () => { dead = true; }; }, [diff, prev, lang]);
  useEffect(() => { if (idx === 0) setDiff(false); }, [idx]);

  const lines = useMemo(() => (cur ? cur.text.split(/\r?\n/) : []), [cur]);
  const total = cur && cur.text.endsWith('\n') ? lines.length - 1 : lines.length;
  const ops = useMemo(() => (cur && prev ? diffLines(prev.text.split(/\r?\n/), lines) : null), [cur, prev, lines]);
  const added = useMemo(() => { const s = new Set<number>(); ops?.forEach(o => { if (o.t === 'add') s.add(o.b); }); return s; }, [ops]);
  const fns = useMemo(() => findFunctions(lines, lang), [lines, lang]);
  const req = useMemo(() => lines.find(l => /^\s*#Requires\b/i.test(l))?.trim() ?? null, [lines]);
  const sys = useMemo(() => SYSTEM_RE.test(cur?.text ?? ''), [cur]);

  const rows = useMemo<Row[]>(() => {
    if (!cur) return [];
    const nl = hlNew; const ol = hlOld;
    const html = (arr: string[] | null, src: string[], i: number) => (arr ? arr[i] ?? '' : esc(src[i] ?? ''));
    const out: Row[] = [];
    if (diff && ops && prev) {
      const oldSrc = prev.text.split(/\r?\n/);
      for (const o of ops) {
        if (o.b >= MAX_LINES || (o.t === 'del' && o.a >= MAX_LINES)) continue;
        if (o.t === 'del') out.push({ k: 'del', no: o.a + 1, html: html(ol, oldSrc, o.a) });
        else out.push({ k: o.t, no: o.b + 1, html: html(nl, lines, o.b) });
      }
    } else {
      const n = Math.min(total, MAX_LINES);
      for (let i = 0; i < n; i++) out.push({ k: added.has(i) ? 'add' : 'eq', no: i + 1, html: html(nl, lines, i) });
    }
    return out;
  }, [cur, hlNew, hlOld, diff, ops, prev, lines, total, added]);

  const jump = (line: number) => {
    const sc = scroller.current; const el = sc?.querySelector<HTMLElement>(`[data-no="${line}"]:not(.del)`);
    if (!sc || !el) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    sc.scrollTo({ top: Math.max(0, el.offsetTop - 8), behavior: reduce ? 'auto' : 'smooth' });
    el.classList.remove('jump'); void el.offsetWidth; el.classList.add('jump');
    setTimeout(() => el.classList.remove('jump'), 1300);
  };
  const copy = async () => {
    if (!cur) return;
    try { await navigator.clipboard.writeText(cur.text); } catch {
      const ta = document.createElement('textarea'); ta.value = cur.text; document.body.appendChild(ta); ta.select(); try { document.execCommand('copy'); } catch { /* ignore */ } ta.remove();
    }
    setCopied(true); setTimeout(() => setCopied(false), 1500);
  };

  const changedN = added.size;
  const meta = [L[lang]?.label, cur ? fmtSize(cur.size, locale) : null, cur ? t('lines', { n: total }) : null].filter(Boolean).join(' · ');
  const label = ext.slice(0, 4).toUpperCase();
  return (
    <aside className="cp-panel" role="complementary" aria-label={`${t('aria')}: ${name}`}>
      <header className="cp-head">
        <i className="cp-grab" />
        <div className="cp-h1">
          <span className="cp-tile" aria-hidden="true">{label}</span>
          <div className="cp-nm"><b title={name}>{name}</b><small>{meta || ' '}</small></div>
          <div className="cp-acts">
            <button type="button" className="cp-ib" onClick={copy} disabled={!cur} title={copied ? t('copied') : t('copy')} aria-label={t('copy')}><Svg d={copied ? I.check : I.copy} /></button>
            <a className="cp-ib" href={`/api/conversations/${cid}/attachments/${aid}/content`} download={name} title={t('download')} aria-label={t('download')}><Svg d={I.down} /></a>
            <button type="button" className="cp-ib" onClick={onClose} title={t('close')} aria-label={t('close')}><Svg d={I.x} /></button>
          </div>
        </div>
        {vers.length > 1 && (
          <div className="cp-h2">
            {vers.map((a, i) => <button key={a} type="button" className={clsx('cp-vt', a === aid && 'on')} aria-pressed={a === aid} aria-label={t('version', { n: i + 1 })} onClick={() => onSelect(a)}>v{i + 1}</button>)}
            {idx > 0 && <button type="button" className={clsx('cp-vt cp-df', diff && 'on')} aria-pressed={diff} onClick={() => setDiff(d => !d)}>{t('changes')}</button>}
            {idx > 0 && ops && <span className="cp-note">{changedN === 1 ? t('changedOne') : t('changedMany', { n: changedN })}</span>}
          </div>
        )}
      </header>
      <div className="cp-chk">
        {req && <span className="cp-chip ok" title={req}><Svg d={I.check} /><span>{req}</span></span>}
        {sys && <span className="cp-chip warn"><Svg d={I.warn} />{t('system')}</span>}
        {fns.length > 0 && <span className="cp-chip">{fns.length === 1 ? t('fnOne') : t('fnMany', { n: fns.length })}</span>}
      </div>
      {fns.length > 0 && (
        <nav className="cp-fn" aria-label={t('functions')}>
          <em>{t('functions')}</em>
          {fns.map(f => <button key={`${f.name}-${f.line}`} type="button" onClick={() => jump(f.line)}>{f.name}<s>{f.line}</s></button>)}
        </nav>
      )}
      <div className={`cp-code cp-lang-${lang}`} ref={scroller} tabIndex={0}>
        {err ? <div className="cp-msg">{t('error')}</div> : !cur ? <div className="cp-msg" role="status">{t('loading')}</div> : (
          <div className="cp-code-in" key={`${aid}-${diff}`}>
            {rows.map((r, i) => (
              <div key={i} className={clsx('cp-ln', r.k === 'add' && idx > 0 && 'chg', r.k === 'del' && 'del')} data-no={r.no}>
                <b>{r.k === 'del' ? '−' : r.no}</b>
                <span dangerouslySetInnerHTML={{ __html: r.html || '&nbsp;' }} />
                {r.k === 'add' && idx > 0 && <u aria-hidden="true">+</u>}
              </div>
            ))}
            {total > MAX_LINES && <div className="cp-more">{t('truncated', { n: MAX_LINES })}</div>}
          </div>
        )}
      </div>
    </aside>
  );
}
