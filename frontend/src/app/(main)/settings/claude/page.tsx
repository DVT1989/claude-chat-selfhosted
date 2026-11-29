'use client';

import { useState, useEffect, useRef } from 'react';
import { useTranslations } from '@/lib/i18n';
import { claudeAuth } from '@/lib/api';
import ClaudeAccounts from '@/components/ClaudeAccounts';
import { PfHead } from '@/components/settings/ui';

type AuthStatus = 'authenticated' | 'not_configured' | 'error' | 'loading';

export default function ClaudeCodeSettings() {
  const t = useTranslations('settings.claude');
  const [status, setStatus] = useState<AuthStatus>('loading');
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [manualCode, setManualCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [msg, setMsg] = useState('');
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  async function loadStatus() {
    try {
      const res = await claudeAuth.status();
      setStatus(res.status);
    } catch {
      setStatus('error');
    }
  }

  useEffect(() => {
    loadStatus();
    return () => {
      stopPolling();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function stopPolling() {
    if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; }
  }

  function startPolling() {
    stopPolling();
    pollRef.current = setInterval(async () => {
      try {
        const res = await claudeAuth.status();
        if (res.status === 'authenticated') {
          stopPolling();
          setStatus('authenticated');
          setAuthUrl(null);
          setManualCode('');
          setMsg('✓ Succesvol ingelogd!');
        }
      } catch { /* keep polling */ }
    }, 2500);
  }

  async function handleStart() {
    setStarting(true);
    setMsg('');
    setAuthUrl(null);
    setManualCode('');
    try {
      const { url } = await claudeAuth.start();
      setAuthUrl(url);
      startPolling();
    } catch (err) {
      setMsg(`✗ ${(err as Error).message}`);
    } finally {
      setStarting(false);
    }
  }

  async function handleSubmitCode() {
    if (!manualCode.trim()) return;
    setSubmitting(true);
    setMsg('');
    try {
      await claudeAuth.submitCode(manualCode.trim());
      stopPolling();
      setManualCode('');
      setAuthUrl(null);
      setStatus('authenticated');
      setMsg('✓ Succesvol ingelogd!');
    } catch (err) {
      setMsg(`✗ ${(err as Error).message}`);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <>
    <div className="pf space-y-8">
      <section>
        <PfHead title={t('title')} />

        {status !== 'authenticated' && (
        <div className="bg-(--input) border border-(--border) rounded-card p-5 space-y-5">

          {/* Status */}
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-medium text-(--text)">{t('status')}</h3>
            {status === 'loading' && <span className="text-[12px] leading-4 text-(--muted)">Laden…</span>}
            {(status === 'not_configured' || status === 'error') && (
              <span className="pf-pill">
                {t('notAuthenticated')}
              </span>
            )}
          </div>

          {/* Not configured — login button */}
          {(status === 'not_configured' || status === 'error') && !authUrl && (
            <div className="space-y-3">
              <button onClick={handleStart} disabled={starting}
                className="pf-btn pri">
                {starting ? 'Bezig…' : t('connect')}
              </button>
            </div>
          )}

          {/* Auth in progress — link + code input */}
          {authUrl && (
            <div className="space-y-4">
              {/* Step 1 */}
              <div className="flex gap-3">
                <span className="shrink-0 w-6 h-6 rounded-full bg-(--accent-strong) text-white text-[12px] leading-4 flex items-center justify-center font-medium">1</span>
                <div className="flex-1 min-w-0 space-y-2">
                  <p className="text-sm text-(--text) break-words">
                    Open de link en log in met je claude.ai account.
                  </p>
                  <p className="text-[12px] leading-4 text-(--muted) break-words">
                    Krijg je een mail van Claude? Open de link daarin en vul de verificatiecode in op het claude.ai-tabblad dat je net opende, niet hier. Kies niet 'Log in plaats daarvan hier in'.
                  </p>
                  <a
                    href={authUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 text-[12px] leading-4 bg-(--accent-strong) hover:brightness-110
                               text-white px-3 py-1.5 min-h-10 sm:min-h-0 rounded-lg transition-colors"
                  >
                    Inloggen bij Claude ↗
                  </a>
                </div>
              </div>

              {/* Step 2 */}
              <div className="flex gap-3">
                <span className="shrink-0 w-6 h-6 rounded-full bg-(--border) text-(--muted) text-[12px] leading-4 flex items-center justify-center font-medium">2</span>
                <div className="flex-1 min-w-0 space-y-2">
                  <p className="text-sm text-(--text) break-words">
                    Klik daarna op claude.ai op Authorize. Je krijgt dan een lange code met een # erin: kopieer die en plak hem hieronder.
                  </p>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <input
                      type="text"
                      value={manualCode}
                      onChange={(e) => setManualCode(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter') handleSubmitCode(); }}
                      placeholder="Lange code met #…"
                      autoComplete="off" autoCapitalize="none" spellCheck={false}
                      className="w-full min-w-0 sm:flex-1 bg-(--bg) border border-(--border) rounded-lg px-3 py-2.5 sm:py-2
                                 text-(--text) text-base sm:text-sm font-mono focus:outline-none focus:border-(--accent)"
                    />
                    <button
                      onClick={handleSubmitCode}
                      disabled={submitting || !manualCode.trim()}
                      className="pf-btn pri pf-t32 w-full sm:w-auto sm:shrink-0">
                      {submitting ? 'Bezig…' : 'Bevestigen'}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {msg && (
            <p className={`text-[12px] leading-4 ${msg.startsWith('✓') ? 'text-(--ok)' : 'text-(--bad)'}`}>
              {msg}
            </p>
          )}

          {/* Retry button when auth is in progress */}
          {authUrl && (
            <button onClick={handleStart} disabled={starting}
              className="pf-btn link pf-t32">
              ↺ Opnieuw beginnen
            </button>
          )}
        </div>
        )}
      </section>

    </div>


      {status === 'authenticated' && <ClaudeAccounts onEmpty={() => void loadStatus()} />}


    </>
  );
}
