'use client';

import { useState, useEffect, useCallback } from 'react';
import Link from 'next/link';
import { admin } from '@/lib/api';
import type { AuditLog } from '@/types';

const PAGE_SIZE = 50;

export default function AuditLogsPage() {
  const [logs, setLogs] = useState<AuditLog[]>([]);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const r = await admin.getLogs(PAGE_SIZE, offset);
      setLogs(r.logs);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [offset]);

  useEffect(() => { load(); }, [load]);

  return (
    <div className="pf">
      <div className="flex items-center justify-between mb-4">
        <h1 className="text-xl font-semibold text-(--text)">Auditlog</h1>
        <Link href="/settings/admin" className="text-xs text-(--accent) hover:underline">
          ← Terug naar admin
        </Link>
      </div>

      {error && (
        <div className="pf-note bad" role="alert">
          {error}
        </div>
      )}

      <div className="bg-(--input) border border-(--border) rounded-xl overflow-hidden">
        <div className="log-scroll">
        <table className="log-table w-full text-xs">
          <thead className="log-head">
            <tr className="border-b border-(--border) text-left text-(--muted)">
              <th className="px-3 py-2">Tijd</th>
              <th className="px-3 py-2">Gebruiker</th>
              <th className="px-3 py-2">Actie</th>
              <th className="px-3 py-2">Doel</th>
              <th className="px-3 py-2">IP</th>
              <th className="px-3 py-2">Metadata</th>
            </tr>
          </thead>
          <tbody>
            {loading && logs.length === 0 && (
              <tr><td colSpan={6} className="px-3 py-4 text-(--muted) text-center">Laden…</td></tr>
            )}
            {!loading && logs.length === 0 && (
              <tr><td colSpan={6} className="px-3 py-4 text-(--muted) text-center">Geen logs.</td></tr>
            )}
            {logs.map((l) => {
              const isOpen = expanded === l.id;
              const meta = l.metadata && Object.keys(l.metadata).length > 0 ? l.metadata : null;
              return (
                <tr key={l.id} className="log-row border-b border-(--border) last:border-0 align-top">
                  <td className="log-t px-3 py-2 text-(--muted) whitespace-nowrap">
                    {new Date(l.created_at).toLocaleString('nl-NL')}
                  </td>
                  <td className="log-u px-3 py-2 text-(--text)">
                    {l.email ?? l.user_id?.slice(0, 8) ?? '—'}
                  </td>
                  <td className="log-a px-3 py-2 font-mono text-(--text)">{l.action}</td>
                  <td className="log-d px-3 py-2 text-(--muted)">
                    {l.target_type ?? '—'}{l.target_id ? `:${l.target_id.slice(0, 8)}` : ''}
                  </td>
                  <td className="log-ip px-3 py-2 text-(--muted)">{l.ip_address ?? '—'}</td>
                  <td className="log-m px-3 py-2 text-(--muted)">
                    {meta ? (
                      <button type="button" aria-expanded={isOpen} onClick={() => setExpanded(isOpen ? null : l.id)}
                        className="pf-btn link pf-t32 log-more pf-flush">
                        {isOpen ? 'Verberg details' : 'Toon details'}
                        <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden
                          style={{ transform: isOpen ? 'rotate(180deg)' : 'none', transition: 'transform 150ms ease' }}><path d="m6 9 6 6 6-6" /></svg>
                      </button>
                    ) : '—'}
                    {meta && (
                      <div className={`pf-collapse ${isOpen ? '' : 'is-shut'}`} aria-hidden={!isOpen}>
                        <div>
                          <pre className="mt-2 p-2 bg-(--field) border border-(--border) rounded font-mono text-[12px] overflow-auto max-h-60 max-w-[400px] log-pre">
                            {JSON.stringify(meta, null, 2)}
                          </pre>
                        </div>
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        </div>
      </div>

      <div className="flex items-center justify-between mt-4">
        <button
          onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
          disabled={offset === 0}
          className="pf-btn pf-t32"
        >
          ← Vorige
        </button>
        <span className="text-xs text-(--muted) tabular-nums">
          rij {offset + 1}–{offset + logs.length}
        </span>
        <button
          onClick={() => setOffset(offset + PAGE_SIZE)}
          disabled={logs.length < PAGE_SIZE}
          className="pf-btn pf-t32"
        >
          Volgende →
        </button>
      </div>
    </div>
  );
}
