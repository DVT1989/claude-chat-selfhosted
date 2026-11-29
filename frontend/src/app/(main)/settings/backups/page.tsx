'use client';

import { useTranslations } from '@/lib/i18n';
import { useState, useEffect } from 'react';
import EmptyState from '@/components/ui/EmptyState';
import { NavIcons } from '@/components/navItems';
import { useRouter } from 'next/navigation';
import { useAuthStore } from '@/lib/store';
import { ConfirmInline, IconBtn, Ico, PfHead } from '@/components/settings/ui';

type BackupManifest = {
  timestamp: string;
  postgresVersion: string;
  dumpSizeBytes: number;
  configSizeBytes: number;
  workspaceSizeBytes?: number;
  homesSizeBytes?: number;
  status: 'ok' | 'error';
  error?: string;
};
type BackupEntry = { name: string; manifest: BackupManifest };

export default function BackupsPage() {
  const tnav = useTranslations('nav');
  const router = useRouter();
  const user = useAuthStore((s) => s.user);

  const [backups, setBackups] = useState<BackupEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [msg, setMsg] = useState('');

  useEffect(() => {
    if (user && user.role !== 'admin') router.replace('/settings');
  }, [user, router]);

  async function load() {
    setLoading(true);
    setError('');
    try {
      const res = await fetch('/api/admin/backups', { credentials: 'include' });
      const data = await res.json() as { backups?: BackupEntry[]; error?: string };
      if (!res.ok) throw new Error(data.error ?? 'Fout bij laden backups');
      setBackups(data.backups ?? []);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { load(); }, []);

  async function handleCreate() {
    setCreating(true);
    setMsg('');
    try {
      const res = await fetch('/api/admin/backups/now', { method: 'POST', credentials: 'include' });
      const data = await res.json() as { error?: string };
      if (!res.ok) throw new Error(data.error ?? 'Backup mislukt');
      await load();
      setMsg('✓ Backup aangemaakt');
    } catch (e) {
      setMsg(`Fout: ${(e as Error).message}`);
    } finally {
      setCreating(false);
    }
  }

  async function handleRestore(name: string) {
    setRestoring(name);
    setMsg('');
    try {
      const res = await fetch(`/api/admin/backups/${encodeURIComponent(name)}/restore`, {
        method: 'POST', credentials: 'include',
      });
      const data = await res.json() as { error?: string };
      if (!res.ok) throw new Error(data.error ?? 'Restore mislukt');
      setMsg('✓ Database teruggezet. Backend herstart.');
    } catch (e) {
      setMsg(`Fout: ${(e as Error).message}`);
    } finally {
      setRestoring(null);
    }
  }

  async function handleDelete(name: string) {
    setMsg('');
    try {
      const res = await fetch(`/api/admin/backups/${encodeURIComponent(name)}`, {
        method: 'DELETE', credentials: 'include',
      });
      const data = await res.json() as { error?: string };
      if (!res.ok) throw new Error(data.error ?? 'Verwijderen mislukt');
      await load();
      setMsg(`✓ Backup ${name} verwijderd`);
    } catch (e) {
      setMsg(`Fout: ${(e as Error).message}`);
    }
  }

  if (!user || user.role !== 'admin') return null;

  return (
    <div className="pf space-y-6">
      <PfHead title={tnav('backups')} desc="Dagelijks om 03:00, max 7.">
        <button onClick={handleCreate} disabled={creating} className="pf-btn">
          {creating ? 'Backup maken…' : 'Nu backup maken'}
        </button>
      </PfHead>

      {msg && (
        <div className={`pf-note ${msg.startsWith('✓') ? 'ok' : 'bad'}`} role="status">{msg}</div>
      )}

      {error && (
        <div className="pf-note bad" role="alert">{error}</div>
      )}

      {loading ? (
        <div className="text-[var(--muted)] text-sm">Laden…</div>
      ) : backups.length === 0 ? (
        <EmptyState icon={NavIcons.backups('w-5 h-5')} title="Nog geen backups"
          text="Elke nacht om 03:00 wordt er automatisch een gemaakt. Je kunt er ook nu een maken."
          action={{ label: creating ? 'Backup maken…' : 'Nu backup maken', onClick: () => void handleCreate(), disabled: creating }} />
      ) : (
        <div className="pf-card bk-wrap">
          <table className="bk-table w-full text-sm">
            <thead>
              <tr className="border-b border-[var(--border)]">
                <th className="text-left px-4 py-3 text-xs font-medium text-[var(--muted)]">Datum</th>
                <th className="text-left px-4 py-3 text-xs font-medium text-[var(--muted)]">Database</th>
                <th className="text-left px-4 py-3 text-xs font-medium text-[var(--muted)]">Werkruimtes</th>
                <th className="text-left px-4 py-3 text-xs font-medium text-[var(--muted)]">Status</th>
                <th className="px-4 py-3" />
              </tr>
            </thead>
            <tbody>
              {backups.map((b) => {
                const date = new Date(b.manifest.timestamp);
                const formatted = date.toLocaleString('nl-NL', {
                  weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
                  hour: '2-digit', minute: '2-digit',
                });
                const dbSize = b.manifest.dumpSizeBytes > 0
                  ? (b.manifest.dumpSizeBytes / 1_048_576).toFixed(1) + ' MB' : '—';
                const wsSize = (b.manifest.workspaceSizeBytes ?? 0) > 0
                  ? ((b.manifest.workspaceSizeBytes ?? 0) / 1_048_576).toFixed(1) + ' MB' : '—';
                return (
                  <tr key={b.name} className="bk-row border-b border-[var(--border)] last:border-0">
                    <td className="bk-d px-4 py-3 text-[var(--text)]">{formatted}</td>
                    <td className="bk-db px-4 py-3 text-[var(--muted)]" data-l="Database">{dbSize}</td>
                    <td className="bk-ws px-4 py-3 text-[var(--muted)]" data-l="Werkruimtes">{wsSize}</td>
                    <td className="bk-st px-4 py-3">
                      {b.manifest.status === 'ok' ? (
                        <span className="pf-pill ok">OK</span>
                      ) : (
                        <span className="pf-pill bad" title={b.manifest.error}>Fout</span>
                      )}
                    </td>
                    <td className="bk-acts px-4 py-2 text-right">
                      <div className="pf-acts">
                        <a href={`/api/admin/backups/${encodeURIComponent(b.name)}/download`} download={`backup-${b.name}.tar.gz`}
                          className="pf-ico" aria-label="Downloaden" title="Downloaden">{Ico.download}</a>
                        {restoring === b.name ? (
                          <span className="text-[12px] leading-4 text-[var(--muted)] px-2">Terugzetten…</span>
                        ) : (
                          <ConfirmInline prompt="Zeker? Database wordt overschreven" yes="Terugzetten" onConfirm={() => void handleRestore(b.name)}
                            trigger={(open) => (
                              <IconBtn label="Terugzetten" onClick={open}
                                disabled={b.manifest.status !== 'ok' || restoring !== null}>{Ico.restore}</IconBtn>
                            )} />
                        )}
                        <ConfirmInline prompt="Zeker?" onConfirm={() => void handleDelete(b.name)}
                          trigger={(open) => <IconBtn label="Verwijderen" tone="bad" onClick={open} disabled={restoring !== null}>{Ico.trash}</IconBtn>} />
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
