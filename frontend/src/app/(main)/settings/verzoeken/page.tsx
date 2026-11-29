'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useAuthStore } from '@/lib/store';
import { adminRequests, type AdminRequestData } from '@/lib/api';
import { RequestList } from '@/components/RequestList';

export default function RequestsPage() {
  const router = useRouter();
  const user = useAuthStore((s) => s.user);
  const [items, setItems] = useState<AdminRequestData[]>([]);
  const [err, setErr] = useState('');
  useEffect(() => { if (user && user.role !== 'admin') router.replace('/settings'); }, [user, router]);
  const load = useCallback(() => { adminRequests.all().then((r) => setItems(r.requests)).catch((e) => setErr(e.message)); }, []);
  useEffect(() => { if (user?.role === 'admin') load(); }, [user, load]);
  if (!user || user.role !== 'admin') return null;
  return (
    <div className="w-full space-y-4">
      <div>
        <h1 className="text-xl font-semibold text-(--text)">Verzoeken</h1>
        <p className="text-sm text-(--muted) mt-1">Verzoeken van gebruikers gaan naar alle admins; de eerste beslissing telt. Onbeantwoord vervallen ze na 7 dagen.</p>
      </div>
      {err && <p className="text-sm text-(--bad)">Fout: {err}</p>}
      <RequestList items={items} admin onChanged={load} />
    </div>
  );
}
