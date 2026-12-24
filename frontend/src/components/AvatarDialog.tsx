'use client';

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import { useTranslations } from '@/lib/i18n';
import { conversations as convApi } from '@/lib/api';
import ConvAvatar from '@/components/ConvAvatar';
import { gifAvatar } from '@/lib/avatarFile';
import type { Conversation, ConvAvatarSetting } from '@/types';

const EMOJI = ['💬', '📧', '🖥️', '💻', '🛠️', '🔒', '🌐', '☁️', '📦', '📅', '⏱️', '💰', '🎨', '📊', '🧪', '🚀',
  '🐛', '📱', '🗄️', '🔑', '🏠', '🧾', '🤝', '⭐'];

/** Resize to a 160 px square (centre crop) so the stored image stays small. */
function toSquare(file: File): Promise<string> {
  const gif = gifAvatar(file);
  if (gif) return gif;
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const side = Math.min(img.width, img.height);
      const c = document.createElement('canvas'); c.width = c.height = 160;
      c.getContext('2d')!.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, 160, 160);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL('image/webp', 0.85).startsWith('data:image/webp') ? c.toDataURL('image/webp', 0.85) : c.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('image')); };
    img.src = url;
  });
}

type Choice = { type: 'initials' } | { type: 'emoji'; value: string } | { type: 'image'; value: string };

export default function AvatarDialog({ conv, onClose, onSaved }: {
  conv: Conversation; onClose: () => void; onSaved: (avatar: ConvAvatarSetting | null) => void;
}) {
  const t = useTranslations('conversations');
  const [shown, setShown] = useState(false);
  const cur = conv.avatar;
  const [tab, setTab] = useState<'initials' | 'emoji' | 'image'>(cur?.type ?? 'emoji');
  const [choice, setChoice] = useState<Choice | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  useEffect(() => {
    requestAnimationFrame(() => setShown(true));
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function close() { setShown(false); setTimeout(onClose, 220); }

  async function save(c: Choice) {
    if (busy) return;
    setBusy(true);
    try { const r = await convApi.setAvatar(conv.id, c); onSaved(r.avatar); close(); } catch { setBusy(false); }
  }

  // preview: the pending choice, otherwise the current avatar
  const preview: ConvAvatarSetting | null = choice
    ? choice.type === 'initials' ? null : choice.type === 'emoji' ? choice : { type: 'image', v: '' }
    : cur ?? null;

  return createPortal(
    <div className={clsx('pd-root', shown && 'pd-on')} role="dialog" aria-modal="true" aria-label={t('avatarTitle')}>
      <div className="pd-backdrop" onClick={close} />
      <form className="pd-sheet" onSubmit={(e) => { e.preventDefault(); if (choice) void save(choice); }}>
        <h2 className="text-[17px] font-semibold text-(--text)">{t('avatarTitle')}</h2>
        <div className="flex flex-col items-center mt-3">
          {choice?.type === 'image'
            // eslint-disable-next-line @next/next/no-img-element
            ? <img src={choice.value} alt="" className="w-20 h-20 rounded-full object-cover" />
            : <ConvAvatar id={conv.id} title={conv.title} avatar={preview} className="w-20 h-20 text-2xl" />}
          <p className="mt-2 text-[13px] text-(--muted) truncate max-w-full">{conv.title}</p>
        </div>

        <div className="av-tabs mt-4" role="tablist">
          {(['initials', 'emoji', 'image'] as const).map((k) => (
            <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => { setTab(k); if (k === 'initials') setChoice({ type: 'initials' }); }}
              className={clsx('av-tab', tab === k && 'av-tab-on')}>
              {t(k === 'initials' ? 'avatarInitials' : k === 'emoji' ? 'avatarEmoji' : 'avatarImage')}
            </button>
          ))}
        </div>

        <div key={tab} className="av-pane mt-4 min-h-[120px]">
          {tab === 'emoji' && (
            <>
              <div className="av-grid">
                {EMOJI.map((e) => {
                  const on = (choice?.type === 'emoji' ? choice.value : !choice && cur?.type === 'emoji' ? cur.value : '') === e;
                  return <button key={e} type="button" aria-pressed={on} className={clsx('av-cell', on && 'av-cell-on')} onClick={() => setChoice({ type: 'emoji', value: e })}>{e}</button>;
                })}
              </div>
              <input maxLength={8} placeholder={t('avatarOwnEmoji')} className="pd-input mt-3"
                onChange={(e) => { const v = e.target.value.trim(); if (v) setChoice({ type: 'emoji', value: v }); }} />
            </>
          )}
          {tab === 'image' && (
            <label className="av-drop">
              <input type="file" accept="image/*" className="sr-only"
                onChange={async (e) => { const f = e.target.files?.[0]; if (f) { setErr(''); try { setChoice({ type: 'image', value: await toSquare(f) }); } catch (err) { setErr((err as Error).message === 'image' ? '' : (err as Error).message); } } }} />
              <span className="block text-[14px] text-(--text)">📷 {t('avatarUpload')}</span>
              <span className="block mt-1 text-xs text-(--muted)">{t('avatarUploadHint')}</span>
              {err && <span role="alert" className="block mt-1 text-xs text-red-500">{err}</span>}
            </label>
          )}
          {tab === 'initials' && <p className="text-[13px] text-(--muted) text-center pt-6">{t('avatarDefault')}</p>}
        </div>

        <div className="flex items-center gap-2 mt-5">
          {cur && <button type="button" disabled={busy} onClick={() => void save({ type: 'initials' })} className="pd-btn mr-auto">{t('avatarDefault')}</button>}
          <button type="button" onClick={close} className={clsx('pd-btn', !cur && 'ml-auto')}>{t('cancel')}</button>
          <button type="submit" disabled={!choice || busy} className="pd-btn pd-btn-primary">{t('save')}</button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
