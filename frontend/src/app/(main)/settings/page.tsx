'use client';

import LanguagePicker from '@/components/LanguagePicker';
import { useState, FormEvent, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useAuthStore } from '@/lib/store';
import { auth as authApi, models as modelsApi, totp as totpApi, push as pushApi } from '@/lib/api';
import { useTranslations } from '@/lib/i18n';
import type { User, ModelOption } from '@/types';
import UserAvatar from '@/components/UserAvatar';
import AppUpdate from '@/components/settings/AppUpdate';
import { Toggle, SettingRow } from '@/components/settings/SettingRow';
import { syncDevicePush, subscribeDevice, setPushOptOut } from '@/lib/pushClient';
import { gifAvatar } from '@/lib/avatarFile';

const DEFAULT_ACCENT = '#CC785C';
const THEME_MODES = [
  { id: 'light',  label: 'Licht' },
  { id: 'dark',   label: 'Donker' },
  { id: 'system', label: 'Systeem' },
] as const;
type ThemeMode = typeof THEME_MODES[number]['id'];

function resizeImageToDataUrl(file: File): Promise<string> {
  const gif = gifAvatar(file);
  if (gif) return gif;
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      // 256px so the large settings avatar stays sharp on retina; cover-crop fills the circle
      const SIZE = 256;
      const canvas = document.createElement('canvas');
      canvas.width = SIZE; canvas.height = SIZE;
      const ctx = canvas.getContext('2d')!;
      const ratio = Math.max(SIZE / img.width, SIZE / img.height);
      const w = img.width * ratio, h = img.height * ratio;
      ctx.drawImage(img, (SIZE - w) / 2, (SIZE - h) / 2, w, h);
      resolve(canvas.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = reject;
    img.src = url;
  });
}

export default function ProfileSettings() {
  const t = useTranslations('settings.profile');
  const tCommon = useTranslations('common');
  const { user, setUser } = useAuthStore();

  const [name, setName] = useState(user?.name ?? '');
  const [currentPw, setCurrentPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const [avatarPreview, setAvatarPreview] = useState<string | null>(user?.avatar ?? null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [themeMode, setThemeMode] = useState<ThemeMode>((user?.theme_mode as ThemeMode) ?? 'system');
  const [accentColor, setAccentColor] = useState<string>(user?.accent_color ?? DEFAULT_ACCENT);
  const [hexInput, setHexInput] = useState<string>(user?.accent_color ?? DEFAULT_ACCENT);
  const [selectedModel, setSelectedModel] = useState<string>(user?.default_model ?? '');
  const [spellOn, setSpellOn] = useState(user?.preferences?.spellcheck !== false);
  const [spellLang, setSpellLang] = useState<'nl' | 'en' | 'auto'>(user?.preferences?.spell_lang ?? 'nl');
  const [archiveDays, setArchiveDays] = useState<number>(user?.preferences?.archive_after_days ?? 30);
  const [bgMotion, setBgMotion] = useState<boolean>(user?.preferences?.bg_motion ?? true);
  const [tokenMeter, setTokenMeter] = useState<boolean>(user?.preferences?.token_meter ?? true);
  const [promptSuggest, setPromptSuggest] = useState<boolean>(user?.preferences?.prompt_suggestions ?? false);
  const [remoteNotice, setRemoteNotice] = useState<boolean>(user?.preferences?.remote_notice ?? true);
  const [ownTools, setOwnTools] = useState<boolean>(user?.preferences?.own_tools_in_teams ?? true);
  const [renderHosts, setRenderHosts] = useState<string>(user?.preferences?.render_hosts ?? '');
  const [modelOptions, setModelOptions] = useState<ModelOption[]>([]);
  const [defaultModelId, setDefaultModelId] = useState<string>('sonnet');

  // 2FA state
  const [totpQr, setTotpQr] = useState<string | null>(null);
  const [totpSecret, setTotpSecret] = useState<string>('');
  const [totpVerifyCode, setTotpVerifyCode] = useState('');
  const [totpDisablePw, setTotpDisablePw] = useState('');
  const [totpMsg, setTotpMsg] = useState('');
  const [totpErr, setTotpErr] = useState('');
  const [totpBusy, setTotpBusy] = useState(false);

  // Push notifications
  const [pushEnabled, setPushEnabled] = useState<boolean | null>(null); // null = still checking
  const [pushSupported, setPushSupported] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushMsg, setPushMsg] = useState('');

  useEffect(() => {
    const supported = typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
    setPushSupported(supported);
    // The device's own subscription counts, not the server row (that can outlive a cleared cache)
    if (supported) syncDevicePush().then(setPushEnabled).catch(() => setPushEnabled(false));
    else setPushEnabled(false);
  }, []);


  async function handleEnablePush() {
    setPushBusy(true); setPushMsg('');
    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        setPushMsg('Toestemming geweigerd. Sta notificaties toe in browser instellingen.');
        return;
      }
      await subscribeDevice();
      setPushOptOut(false);
      setPushEnabled(true);
      setPushMsg('Notificaties geactiveerd');
    } catch (e) {
      setPushMsg(`Fout: ${(e as Error).message}`);
    } finally { setPushBusy(false); }
  }

  async function handleDisablePush() {
    setPushBusy(true); setPushMsg('');
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        await pushApi.unsubscribe(sub.endpoint).catch(() => {});
        await sub.unsubscribe();
      }
      setPushOptOut(true);
      setPushEnabled(false);
      setPushMsg('Notificaties uitgeschakeld');
    } catch (e) {
      setPushMsg(`Fout: ${(e as Error).message}`);
    } finally { setPushBusy(false); }
  }

  const [pwaDiag, setPwaDiag] = useState<Record<string, string>>({});

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const standalone = window.matchMedia('(display-mode: standalone)').matches;
    const navStandalone = (window.navigator as { standalone?: boolean }).standalone === true;
    // Read env() value via a probe element
    const probe = document.createElement('div');
    probe.style.paddingBottom = 'env(safe-area-inset-bottom)';
    document.body.appendChild(probe);
    const computedSafe = getComputedStyle(probe).paddingBottom;
    document.body.removeChild(probe);
    setPwaDiag({
      'display-mode standalone': String(standalone),
      'navigator.standalone (iOS)': String(navStandalone),
      'window.innerHeight': String(window.innerHeight) + 'px',
      'window.outerHeight': String(window.outerHeight) + 'px',
      'screen.height': String(window.screen.height) + 'px',
      'safe-area-inset-bottom': computedSafe,
      'visualViewport.height': String(window.visualViewport?.height ?? 'n/a') + 'px',
      'userAgent': window.navigator.userAgent,
    });
  }, []);

  async function handleClearCache() {
    if (!confirm('Cache wissen + service worker opnieuw registreren? App herlaadt.')) return;
    try {
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map(k => caches.delete(k)));
      }
      if ('serviceWorker' in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map(r => r.unregister()));
      }
      try { localStorage.clear(); } catch { /* ignore */ }
      try { sessionStorage.clear(); } catch { /* ignore */ }
      // Force reload, bypass http cache
      window.location.reload();
    } catch (e) {
      alert('Cache wissen mislukt: ' + (e as Error).message);
    }
  }

  async function handleTestPush() {
    setPushMsg('Test bericht verstuurd…');
    try {
      await pushApi.test();
      setPushMsg('✓ Test verstuurd (controleer notificatie)');
    } catch (e) {
      setPushMsg(`Fout: ${(e as Error).message}`);
    }
  }

  async function startTotpSetup() {
    setTotpErr(''); setTotpMsg(''); setTotpBusy(true);
    try {
      const r = await totpApi.setup();
      setTotpQr(r.qrDataUrl);
      setTotpSecret(r.secret);
    } catch (e) {
      setTotpErr((e as Error).message);
    } finally { setTotpBusy(false); }
  }
  async function confirmTotp() {
    setTotpErr(''); setTotpBusy(true);
    try {
      await totpApi.enable(totpVerifyCode);
      // every session is signed out now, this one too: log in again with the code
      setUser(null);
      window.location.href = '/login?reden=totp-aan';
      return;
    } catch (e) {
      setTotpErr((e as Error).message);
    } finally { setTotpBusy(false); }
  }
  async function cancelTotp() {
    try { await totpApi.cancelSetup(); } catch { /* ignore */ }
    setTotpQr(null); setTotpSecret(''); setTotpVerifyCode(''); setTotpErr('');
  }
  async function disableTotp() {
    setTotpErr(''); setTotpBusy(true);
    try {
      await totpApi.disable(totpDisablePw);
      setUser(null);
      window.location.href = '/login?reden=totp-uit';
      return;
    } catch (e) {
      setTotpErr((e as Error).message);
    } finally { setTotpBusy(false); }
  }
  useEffect(() => {
    if (user?.theme_mode) setThemeMode(user.theme_mode as ThemeMode);
    if (user?.accent_color) { setAccentColor(user.accent_color); setHexInput(user.accent_color); }
  }, [user?.theme_mode, user?.accent_color]);
  useEffect(() => {    setSelectedModel(user?.default_model ?? '');  }, [user?.default_model]);
  useEffect(() => {
    modelsApi.list().then(({ models, default: def }) => {
      setModelOptions(models);
      setDefaultModelId(def);
    }).catch(() => {});
  }, []);

  useEffect(() => {
    if (!user) {
      authApi.me().then((res) => setUser((res as { user: User }).user)).catch(() => {});
    }
  }, []);

  useEffect(() => {
    let resolved: 'light' | 'dark';
    if (themeMode === 'system') {
      resolved = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
      const mq = window.matchMedia('(prefers-color-scheme: dark)');
      const h = () => { document.documentElement.dataset.theme = mq.matches ? 'dark' : 'light'; };
      mq.addEventListener('change', h);
      document.documentElement.dataset.theme = resolved;
      return () => mq.removeEventListener('change', h);
    }
    resolved = themeMode;
    document.documentElement.dataset.theme = resolved;
  }, [themeMode]);
  useEffect(() => {
    document.documentElement.style.setProperty('--accent', accentColor || DEFAULT_ACCENT);
  }, [accentColor]);

  // Save the mode right away, so it is kept without pressing Opslaan
  function chooseThemeMode(m: ThemeMode) {
    setThemeMode(m);
    try { localStorage.setItem('theme_mode', m); } catch { /* ignore */ }
    if (!user || m === user.theme_mode) return;
    authApi.updateProfile({ theme_mode: m })
      .then((res) => { const u = (res as { user?: User }).user; setUser(u ?? { ...user, theme_mode: m }); })
      .catch(() => {});
  }

  function handleHexChange(v: string) {
    let val = v.trim();
    if (val && !val.startsWith('#')) val = '#' + val;
    setHexInput(val);
    if (/^#[0-9a-fA-F]{6}$/.test(val)) {
      setAccentColor(val.toUpperCase());
    }
  }

  async function handleAvatarChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const dataUrl = await resizeImageToDataUrl(file);
      setAvatarPreview(dataUrl);
    } catch (err) { setError((err as Error).message); }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setMsg(''); setError('');
    setLoading(true);
    try {
      const newDefaultModel = selectedModel === '' ? null : selectedModel;
      const currentDefaultModel = user?.default_model ?? null;
      const res = await authApi.updateProfile({
        name: name || undefined,
        ...(newPw ? { password: newPw, currentPassword: currentPw } : {}),
        theme_mode: themeMode !== user?.theme_mode ? themeMode : undefined,
        accent_color: accentColor !== (user?.accent_color ?? DEFAULT_ACCENT) ? accentColor : undefined,
        avatar: avatarPreview !== user?.avatar ? (avatarPreview ?? null) : undefined,
        default_model: newDefaultModel !== currentDefaultModel ? newDefaultModel : undefined,
        preferences: { spellcheck: spellOn, spell_lang: spellLang, bg_motion: bgMotion, archive_after_days: archiveDays as 0 | 7 | 14 | 30 | 60 | 90, remote_notice: remoteNotice, own_tools_in_teams: ownTools, prompt_suggestions: promptSuggest, token_meter: tokenMeter, render_hosts: renderHosts },
      });
      const updated = (res as { ok: boolean; user?: User }).user;
      if (updated && user) setUser(updated);
      else if (user) setUser({ ...user, name: name || null });
      setMsg(t('saved'));
      setCurrentPw(''); setNewPw('');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }

  const dirty = !!user && (
    name !== (user.name ?? '') ||
    avatarPreview !== (user.avatar ?? null) ||
    accentColor.toUpperCase() !== (user.accent_color ?? DEFAULT_ACCENT).toUpperCase() ||
    selectedModel !== (user.default_model ?? '') ||
    spellOn !== (user.preferences?.spellcheck !== false) ||
    spellLang !== (user.preferences?.spell_lang ?? 'nl') ||
    archiveDays !== (user.preferences?.archive_after_days ?? 30) ||
    bgMotion !== (user.preferences?.bg_motion ?? true) ||
    tokenMeter !== (user.preferences?.token_meter ?? true) ||
    promptSuggest !== (user.preferences?.prompt_suggestions ?? false) ||
    remoteNotice !== (user.preferences?.remote_notice ?? true) ||
    ownTools !== (user.preferences?.own_tools_in_teams ?? true) ||
    renderHosts !== (user.preferences?.render_hosts ?? '') ||
    newPw !== '' || currentPw !== ''
  );

  function resetAll() {
    if (!user) return;
    setName(user.name ?? ''); setAvatarPreview(user.avatar ?? null);
    const ac = user.accent_color ?? DEFAULT_ACCENT;
    setAccentColor(ac); setHexInput(ac);
    setSelectedModel(user.default_model ?? '');
    setSpellOn(user.preferences?.spellcheck !== false); setSpellLang(user.preferences?.spell_lang ?? 'nl');
    setArchiveDays(user.preferences?.archive_after_days ?? 30); setBgMotion(user.preferences?.bg_motion ?? true); setTokenMeter(user.preferences?.token_meter ?? true);
    setPromptSuggest(user.preferences?.prompt_suggestions ?? false); setRemoteNotice(user.preferences?.remote_notice ?? true); setOwnTools(user.preferences?.own_tools_in_teams ?? true);
    setRenderHosts(user.preferences?.render_hosts ?? '');
    setCurrentPw(''); setNewPw(''); setError('');
  }

  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const [savedFlash, setSavedFlash] = useState(false);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The store may hydrate after the first render: take the loaded user as baseline once
  const seeded = useRef(false);
  useEffect(() => {
    if (user && !seeded.current) { seeded.current = true; resetAll(); }
  }, [user]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => { if (flashTimer.current) clearTimeout(flashTimer.current); }, []);
  const prevMsg = useRef('');
  useEffect(() => {
    if (msg && msg !== prevMsg.current) {
      setSavedFlash(true);
      if (flashTimer.current) clearTimeout(flashTimer.current);
      flashTimer.current = setTimeout(() => { setSavedFlash(false); setMsg(''); }, 1600);
    }
    prevMsg.current = msg;
  }, [msg]);

  const firstName = (user?.name ?? '').split(' ')[0] || 'Jij';
  const themeIdx = THEME_MODES.findIndex((m) => m.id === themeMode);
  const showBar = dirty || savedFlash;

  return (
    <div className="pf pb-16">
      <h1 className="text-xl font-semibold text-(--text) mb-1">{t('title')}</h1>
      <p className="text-[13px] text-(--muted) mb-5">Persoonlijke gegevens, weergave en gedrag van de chat.</p>

      <form id="pf-form" onSubmit={handleSubmit} className="w-full">
        {error && <div className="pf-note bad" role="alert">{error}</div>}

        <div className="pf-cols">
        <div className="min-w-0">

        <section className="pf-sec"><h2>Profiel</h2><div className="pf-card">
          <div className="pf-hero">
            <div className="[&>*]:!w-[72px] [&>*]:!h-[72px] shrink-0">
              <UserAvatar size="lg" user={{ avatar: avatarPreview, name: user?.name ?? null, email: user?.email ?? '' }} />
            </div>
            <div className="min-w-0">
              <div className="n">{user?.name || user?.email}</div>
              <div className="e">{user?.email}</div>
              <div className="acts">
                <button type="button" className="pf-btn link" onClick={() => fileInputRef.current?.click()}>{t('avatarChoose')}</button>
                {avatarPreview && <button type="button" className="pf-btn link bad" onClick={() => setAvatarPreview(null)}>{t('avatarRemove')}</button>}
              </div>
              <input ref={fileInputRef} type="file" accept="image/*" className="hidden" onChange={handleAvatarChange} />
            </div>
          </div>
          <div className="pf-row pf-stack"><div>
            <label className="pf-lbl" htmlFor="pf-name">{t('name')}</label>
            <input id="pf-name" type="text" value={name} onChange={(e) => setName(e.target.value)} className="pf-field" placeholder={t('namePlaceholder')} />
          </div></div>
          <div className="pf-row pf-stack"><LanguagePicker /></div>
        </div></section>

        <section className="pf-sec"><h2>Weergave</h2><div className="pf-card">
          <div className="pf-row pf-stack"><div className="pf-t"><b>Thema</b></div>
            <div className="pf-seg" role="group" aria-label="Thema">
              <span className="pill" style={{ transform: `translateX(${Math.max(themeIdx, 0) * 100}%)` }} />
              {THEME_MODES.map((m) => (
                <button key={m.id} type="button" aria-pressed={themeMode === m.id} onClick={() => chooseThemeMode(m.id)}>
                  {m.id === 'light' && <svg fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4" /><path d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.4 6.4-.7-.7M6.3 6.3l-.7-.7m12.8 0-.7.7M6.3 17.7l-.7.7" /></svg>}
                  {m.id === 'dark' && <svg fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><path d="M20.4 15.4A9 9 0 0 1 8.6 3.6 9 9 0 1 0 20.4 15.4z" /></svg>}
                  {m.id === 'system' && <svg fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 20h8M12 16v4" /></svg>}
                  {m.label}
                </button>
              ))}
            </div>
          </div>
          <div className="pf-row pf-stack">
            <div className="pf-t"><b>Accentkleur</b><small>Kies een eigen kleur of ga terug naar de standaard.</small></div>
            <div className="pf-acc">
              <button type="button" className="pf-opt" style={{ flex: 1, minWidth: 0 }}
                aria-pressed={accentColor.toUpperCase() === DEFAULT_ACCENT}
                onClick={() => { setAccentColor(DEFAULT_ACCENT); setHexInput(DEFAULT_ACCENT); }}>
                <span className="pf-dot" style={{ backgroundColor: DEFAULT_ACCENT }} />Standaard
              </button>
              <span className="pf-wheel" title="Kleurwiel">
                <input type="color" aria-label="Kleurwiel" value={accentColor}
                  onChange={(e) => { setAccentColor(e.target.value.toUpperCase()); setHexInput(e.target.value.toUpperCase()); }} />
              </span>
              <input type="text" aria-label="Hex-kleur" value={hexInput} onChange={(e) => handleHexChange(e.target.value)} maxLength={7} placeholder="#CC785C" className="pf-field" />
            </div>
            <div className="pf-prev">
              <span className="sw" style={{ backgroundColor: accentColor }} />
              <p>Voorbeeld<b style={{ color: accentColor }}>Geaccentueerde tekst en knoppen</b></p>
              <button type="button" aria-hidden="true" tabIndex={-1} className="pf-btn pri pointer-events-none" style={{ height: 34, backgroundColor: accentColor }}>Knop</button>
            </div>
          </div>
          <SettingRow label title="Bewegende achtergrond" desc="De gekleurde bollen bewegen rustig.">
            <Toggle checked={bgMotion} onChange={setBgMotion} label="Bewegende achtergrond" />
          </SettingRow>
        </div></section>

        <section className="pf-sec"><h2>Geavanceerd</h2><div className="pf-card">
          <div className="pf-row pf-stack"><div>
            <label className="pf-lbl" htmlFor="render-hosts">Hostlijst voor screenshots</label>
            <textarea id="render-hosts" value={renderHosts} onChange={(e) => setRenderHosts(e.target.value)} rows={4} maxLength={4000} spellCheck={false}
              placeholder={'# DOEL NAAM [NAAM ...]\nhttp://docker-host:8080 mijnsite.nl www.mijnsite.nl\n192.168.1.20 test.klant.nl'} className="pf-field" />
            <details className="pf-more"><summary>Uitleg</summary>
              <p>Zoals een hosts-bestand: Claude opent deze domeinen bij een screenshot op het opgegeven adres, zodat je een site op deze server of in het netwerk test voordat de DNS omgaat. docker-host is de server zelf; voeg :poort toe en eventueel http:// of https://.</p>
            </details>
          </div></div>
          <SettingRow title="App data" desc="Wist de lokale cache en laadt de app opnieuw.">
            <button type="button" className="pf-btn" onClick={handleClearCache}>Cache wissen</button>
          </SettingRow>
        </div></section>

        </div>
        <div className="min-w-0">

        <section className="pf-sec"><h2>Chat</h2><div className="pf-card">
          <div className="pf-row pf-stack"><div>
            <label className="pf-lbl" htmlFor="pf-model">Standaard model</label>
            <select id="pf-model" value={selectedModel} onChange={(e) => setSelectedModel(e.target.value)} className="pf-field">
              <option value="">Systeem default ({defaultModelId})</option>
              {modelOptions.filter(m => m.category === 'alias').map(m => (
                <option key={m.id} value={m.id}>{m.label} — {m.description}</option>
              ))}
              <optgroup label="Specifieke versies">
                {modelOptions.filter(m => m.category === 'full').map(m => (
                  <option key={m.id} value={m.id}>{m.label}</option>
                ))}
              </optgroup>
            </select>
          </div></div>
          <SettingRow label title="Spellingcontrole" desc="Rode lijntjes onder fouten in het invoerveld van de chat. Op de iPhone volgt de controle ook de taal van je toetsenbord.">
            <Toggle checked={spellOn} onChange={setSpellOn} label="Spellingcontrole" />
          </SettingRow>
          <div className={`pf-subrow ${spellOn ? '' : 'closed'}`} aria-hidden={!spellOn}><div><div className="pf-subin">
            <label className="pf-lbl" htmlFor="pf-spell" style={{ margin: 0 }}>Taal van de spellingcontrole</label>
            <select id="pf-spell" value={spellLang} tabIndex={spellOn ? 0 : -1} onChange={(e) => setSpellLang(e.target.value as 'nl' | 'en' | 'auto')} className="pf-field">
              <option value="nl">Nederlands</option>
              <option value="en">Engels</option>
              <option value="auto">Automatisch (taal van browser of toetsenbord)</option>
            </select>
          </div></div></div>
          <div className="pf-row pf-stack"><div>
            <label className="pf-lbl" htmlFor="pf-archive">Gesprekken archiveren na</label>
            <select id="pf-archive" value={archiveDays} onChange={(e) => setArchiveDays(Number(e.target.value))} className="pf-field">
              {[7, 14, 30, 60, 90].map((d) => <option key={d} value={d}>{d} dagen zonder activiteit</option>)}
              <option value={0}>Nooit</option>
            </select>
            <p className="pf-sub">Oude gesprekken gaan naar het tabblad Archief en blijven leesbaar. Een korte samenvatting komt in je geheugen. Lopende en ongelezen gesprekken blijven staan.</p>
          </div></div>
          <SettingRow label title="Promptsuggesties" desc="Na een antwoord verschijnt een voorstel in het invoerveld. Tab of tik om over te nemen.">
            <Toggle checked={promptSuggest} onChange={setPromptSuggest} label="Promptsuggesties" />
          </SettingRow>
          <SettingRow label title="Tokenteller" desc="Toont boven het invoerveld hoeveel context en tokens dit gesprek gebruikt.">
            <Toggle checked={tokenMeter} onChange={setTokenMeter} label="Tokenteller" />
          </SettingRow>
          <SettingRow label title="Eigen agents en koppelingen in gedeelde chats" desc="In Teams-chats gebruik je je eigen agents en koppelingen, ook je persoonlijke Microsoft 365. Die van anderen worden nooit gebruikt. Uit: alleen de koppelingen van het project.">
            <Toggle checked={ownTools} onChange={setOwnTools} label="Eigen agents en koppelingen in gedeelde chats" />
          </SettingRow>
          <SettingRow label title="Melding bij meekijken" desc={`Op de pc staat "${firstName} kijkt mee".`}>
            <Toggle checked={remoteNotice} onChange={setRemoteNotice} label="Melding bij meekijken" />
          </SettingRow>
        </div></section>

        <section className="pf-sec"><h2>Beveiliging</h2>
          {totpMsg && <div className="pf-note ok">{totpMsg}</div>}
          {totpErr && <div className="pf-note bad" role="alert">{totpErr}</div>}
          {pushMsg && <div className={`pf-note ${pushMsg.startsWith('Fout') ? 'bad' : 'ok'}`}>{pushMsg}</div>}
          <div className="pf-card">
          {(user as { sso_only?: boolean } | null)?.sso_only ? (
            <SettingRow title="Inloggen" desc="Je logt in met je Microsoft-account. Wachtwoord en tweestapsverificatie beheer je bij Microsoft." />
          ) : (<>
            <SettingRow title="Tweestapsverificatie" desc="Extra code uit een authenticator-app bij het inloggen (TOTP).">
              {user?.totp_enabled ? <span className="pf-chip">Actief</span>
                : !totpQr && <button type="button" className="pf-btn pri" onClick={startTotpSetup} disabled={totpBusy}>{totpBusy ? 'Bezig…' : 'Activeren'}</button>}
            </SettingRow>
            <div className={`pf-fold bare ${(!user?.totp_enabled && totpQr) || user?.totp_enabled ? 'open' : ''}`}><div><div className="pf-fold-in">
              {!user?.totp_enabled && totpQr && (<>
                <p className="text-[13px] text-(--muted)">Scan deze QR met jouw authenticator app:</p>
                <img src={totpQr} alt="TOTP QR code" className="w-48 h-48 bg-white rounded-xl p-2" />
                <div>
                  <p className="text-[13px] text-(--muted) mb-1">Of voer handmatig in:</p>
                  <code className="block text-xs text-(--text) border border-(--border) rounded-lg px-2 py-1 break-all">{totpSecret}</code>
                </div>
                <div>
                  <label className="pf-lbl" htmlFor="pf-totp">6-cijferige code uit app</label>
                  <input id="pf-totp" type="text" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} value={totpVerifyCode}
                    onChange={(e) => setTotpVerifyCode(e.target.value.replace(/\D/g, ''))}
                    className="pf-field text-center tracking-widest" placeholder="000000" />
                </div>
                <div className="flex gap-2">
                  <button type="button" className="pf-btn pri" onClick={confirmTotp} disabled={totpBusy || totpVerifyCode.length !== 6}>{totpBusy ? 'Bezig…' : 'Bevestigen'}</button>
                  <button type="button" className="pf-btn" onClick={cancelTotp} disabled={totpBusy}>Annuleren</button>
                </div>
              </>)}
              {user?.totp_enabled && (<>
                <div>
                  <label className="pf-lbl" htmlFor="pf-totp-pw">Wachtwoord (om uit te schakelen)</label>
                  <input id="pf-totp-pw" type="password" value={totpDisablePw} onChange={(e) => setTotpDisablePw(e.target.value)} className="pf-field" />
                </div>
                <div><button type="button" className="pf-btn dng" onClick={disableTotp} disabled={totpBusy || !totpDisablePw}>{totpBusy ? 'Bezig…' : 'Uitschakelen'}</button></div>
              </>)}
            </div></div></div>
          </>)}

          <SettingRow title="Notificaties" desc={pushSupported ? 'Pushmeldingen op dit apparaat.' : 'Geen Web Push in deze browser. iOS: eerst via Safari toevoegen aan beginscherm.'}>
            {pushSupported && (pushEnabled === null ? <span className="pf-chip">Controleren…</span> : pushEnabled ? <span className="pf-chip">Actief</span>
              : <button type="button" className="pf-btn pri" onClick={handleEnablePush} disabled={pushBusy}>{pushBusy ? 'Bezig…' : 'Activeren'}</button>)}
          </SettingRow>
          <div className={`pf-fold bare ${pushSupported && pushEnabled === true ? 'open' : ''}`}><div><div className="pf-fold-in" style={{ flexDirection: 'row', flexWrap: 'wrap' }}>
            <button type="button" className="pf-btn" onClick={handleTestPush} disabled={pushBusy}>Test bericht</button>
            <button type="button" className="pf-btn dng" onClick={handleDisablePush} disabled={pushBusy}>{pushBusy ? 'Bezig…' : 'Uitschakelen'}</button>
          </div></div></div>

          {!(user as { sso_only?: boolean } | null)?.sso_only && (
            <div className="pf-row pf-stack"><div className="pf-t"><b>Wachtwoord wijzigen</b></div>
              <input type="password" aria-label={t('currentPassword')} value={currentPw} onChange={(e) => setCurrentPw(e.target.value)} className="pf-field" placeholder={t('currentPassword')} autoComplete="current-password" />
              <input type="password" aria-label={t('newPassword')} value={newPw} onChange={(e) => setNewPw(e.target.value)} minLength={8} className="pf-field" placeholder={`${t('newPassword')} (min. 8 tekens)`} autoComplete="new-password" />
            </div>
          )}
        </div></section>

        {user?.role === 'admin' && (
        <section className="pf-sec"><h2>Beheer</h2><div className="pf-card">
          <div className="pf-row pf-stack"><AppUpdate /></div>
          <div className="pf-row pf-stack"><details className="pf-more"><summary>PWA-diagnose</summary>
            <div className="pf-diag">
              {Object.entries(pwaDiag).map(([k, v]) => (<span key={k} style={{ display: 'contents' }}><span>{k}:</span><span>{v}</span></span>))}
            </div>
          </details></div>
        </div></section>
        )}

        {/* Afmelden lives here on every screen size (the rail has no logout button since 2026-11-27) */}
        <section className="pf-sec pf-acct"><div className="pf-card">
          <button type="button" className="pf-row pf-outrow"
            onClick={async () => { try { await authApi.logout(); } finally { setUser(null); window.location.href = '/login'; } }}>
            <span className="ic"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" /><path d="m16 17 5-5-5-5M21 12H9" /></svg></span>
            <span className="pf-t"><b>Afmelden</b><small>{user?.email}</small></span>
          </button>
        </div></section>

        </div>
        </div>

      </form>
      {mounted && createPortal(<>
        <div className={`pf-save ${showBar ? 'show' : ''}`} aria-hidden={!showBar}>
  <div role="status">
    {savedFlash && !dirty ? (<>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--ok)" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="m5 12 5 5 9-10" /></svg>
      <span className="msg" style={{ color: 'var(--text)' }}>Opgeslagen</span>
    </>) : (<>
      <span className="dot" /><span className="msg">Niet opgeslagen</span>
      <button type="button" className="pf-btn link" onClick={resetAll} tabIndex={showBar ? 0 : -1}>Herstel</button>
      <button type="submit" form="pf-form" className="pf-btn pri" disabled={loading} tabIndex={showBar ? 0 : -1}>{loading ? tCommon('saving') : tCommon('save')}</button>
    </>)}
  </div>
</div>
      </>, document.body)}
    </div>
  );
}
