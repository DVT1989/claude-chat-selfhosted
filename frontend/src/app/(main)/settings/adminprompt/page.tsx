'use client';

import DeployButton from '@/components/deploy/DeployButton';
import PushBell from '@/components/chat/PushBell';
import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { useTranslations } from '@/lib/i18n';
import { NavIcons } from '@/components/navItems';
import { useAuthStore } from '@/lib/store';
import ChatWindow from '@/components/chat/ChatWindow';
import MobileTopBar from '@/components/MobileTopBar';
import type { Message } from '@/types';

/** The admin system conversation in the same chat window as any other conversation. */
export default function AdminPromptPage() {
  const router = useRouter();
  const n = useTranslations('nav');
  const user = useAuthStore((s) => s.user);
  const [conv, setConv] = useState<{ id: string; messages: Message[] } | null>(null);
  const [armed, setArmed] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (user && user.role !== 'admin') router.replace('/settings');
  }, [user, router]);

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch('/api/admin/system/conversation', { credentials: 'include' });
        const data = await res.json() as { conversationId: string; messages: Message[]; error?: string };
        if (!res.ok) throw new Error(data.error ?? 'Laden mislukt');
        setConv({ id: data.conversationId, messages: data.messages ?? [] });
      } catch (e) {
        setError((e as Error).message);
      }
    })();
  }, []);

  // A reset on another device starts a new system conversation; switch to it when this page comes back into view
  useEffect(() => {
    let busy = false;
    const check = async () => {
      if (busy || document.visibilityState !== 'visible') return;
      busy = true;
      try {
        const res = await fetch('/api/admin/system/conversation', { credentials: 'include' });
        if (!res.ok) return;
        const data = await res.json() as { conversationId: string; messages: Message[] };
        setConv((cur) => (cur && cur.id !== data.conversationId ? { id: data.conversationId, messages: data.messages ?? [] } : cur));
      } catch { /* offline: keep the current conversation */ } finally { busy = false; }
    };
    document.addEventListener('visibilitychange', check);
    window.addEventListener('focus', check);
    window.addEventListener('pageshow', check);
    return () => {
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('focus', check);
      window.removeEventListener('pageshow', check);
    };
  }, []);

  async function handleReset() {
    setResetting(true);
    setError('');
    try {
      // Let the icon finish at least one full turn, so the reset is visible even when the API is fast
      const [res] = await Promise.all([
        fetch('/api/admin/system/conversation/reset', { method: 'POST', credentials: 'include' }),
        new Promise((r) => setTimeout(r, window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 750)),
      ]);
      const data = await res.json() as { conversationId: string; error?: string };
      if (!res.ok) throw new Error(data.error ?? 'Reset mislukt');
      setConv({ id: data.conversationId, messages: [] });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setResetting(false);
    }
  }

  useEffect(() => { if (!armed) return; const t = setTimeout(() => setArmed(false), 3000); return () => clearTimeout(t); }, [armed]);

  if (!user || user.role !== 'admin') return null;

  // Icon button; destructive, so the first tap arms it (red, 3s) and the second tap resets
  const resetBtn = (
    <button
      onClick={() => { if (!armed) { setArmed(true); return; } setArmed(false); void handleReset(); }}
      onBlur={() => setArmed(false)}
      disabled={resetting}
      aria-label={armed ? 'Tik nogmaals om de chat te resetten' : 'Reset chat'}
      title={armed ? 'Tik nogmaals om te resetten' : 'Reset chat: wis geheugen en start nieuw gesprek'}
      className={`relative w-10 h-10 shrink-0 flex items-center justify-center rounded-full transition-[color,background-color,transform] duration-200 active:scale-90 motion-reduce:transition-none ${resetting ? 'text-(--text) bg-(--input) cursor-wait' : armed ? 'text-red-400 bg-red-500/12' : 'text-(--muted) hover:text-(--text) hover:bg-(--input)'}`}
    >
      <svg className={`w-[20px] h-[20px] transition-transform duration-500 ease-out motion-reduce:transition-none ${resetting ? 'animate-[spin_750ms_cubic-bezier(.4,0,.2,1)_infinite] [animation-direction:reverse]' : armed ? '-rotate-45' : ''}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="M3 12a9 9 0 1 0 3-6.7" /><path d="M3 4v5h5" />
      </svg>
      {armed && <span className="absolute inset-0 rounded-full ring-2 ring-red-400/40 animate-[dgFadeIn_200ms_ease_both] motion-reduce:animate-none" aria-hidden />}
    </button>
  );

  // Fills the settings pane (phones: viewport minus the tab bar; the top bar clears the status bar)
  return (
    <div className="-mx-4 md:-mx-10 -my-6 md:-my-8 h-[calc(var(--app-h,100dvh)-var(--tabbar-h))] md:h-dvh flex flex-col">
      <MobileTopBar title={n('adminChat')} back={{ href: '/settings/beheer', label: n('backToAdmin') }} right={<><DeployButton gap={4} />{conv && <PushBell conversationId={conv.id} />}{resetBtn}</>} />
      {error && <div className="mx-6 mt-3 bg-red-500/10 border border-red-500/30 rounded-lg px-4 py-2 text-red-400 text-xs">{error}</div>}
      <div className="hidden md:block px-6 pt-4 md:pr-[calc(1.5rem+var(--sbw,0px))]">
        <div className="w-full max-w-[1000px] mx-auto">
          <Link href="/settings/beheer" className="settings-back !inline-flex !m-0">
            {NavIcons.back('w-4 h-4')}<span>{n('adminTools')}</span>
          </Link>
        </div>
      </div>
      {conv && (
        <div className="flex-1 min-h-0">
          <ChatWindow
            key={conv.id}
            conversationId={conv.id}
            initialMessages={conv.messages}
            titleOverride={n('adminChat')}
            headerExtra={resetBtn}
            headerLead={<DeployButton gap={12} />}
          />
        </div>
      )}
    </div>
  );
}
