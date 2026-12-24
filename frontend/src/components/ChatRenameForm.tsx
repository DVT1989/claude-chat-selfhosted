'use client';
// Naam wijzigen voor gewone chats (zelfde invoerstijl als TeamChatMenu). Leeg opslaan = automatische titel weer aan.
// Datum: 2026-12-19 | Gemaakt door: Builder (Sonnet 5.5) | In opdracht van: Sam | Eigenaar: Example B.V.
import { useState } from 'react';
import { conversations as convApi } from '@/lib/api';
import { useChatStore } from '@/lib/store';
import { useTranslations } from '@/lib/i18n';

export default function ChatRenameForm({ id, title, onDone, className = '' }: { id: string; title: string; onDone: () => void; className?: string }) {
  const t = useTranslations('conversations');
  const updateConversation = useChatStore((s) => s.updateConversation);
  const [name, setName] = useState(title);
  const [err, setErr] = useState('');
  async function save() {
    const v = name.trim();
    if (v === title.trim()) { onDone(); return; }
    try {
      const r = await convApi.update(id, { title: v }) as unknown as { title?: string } | undefined;
      updateConversation(id, { title: r?.title ?? v });
      onDone();
    } catch (e) { setErr((e as Error).message); }
  }
  return (
    <form className={`flex flex-col gap-1 ${className}`} onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <div className="flex gap-2">
        <input autoFocus value={name} onChange={(e) => setName(e.target.value)} maxLength={200} aria-label={t('renameChat')}
          onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); onDone(); } }}
          className="min-w-0 flex-1 h-10 px-3 rounded-lg border border-(--border) bg-(--input) text-sm text-(--text) focus:outline-none focus:border-(--accent)" />
        <button type="submit" className="pd-btn pd-btn-primary">{t('renameSave')}</button>
      </div>
      <p className="text-[12px] leading-4 text-(--muted) px-1">{err || t('renameHint')}</p>
    </form>
  );
}
