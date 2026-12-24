import { Suspense } from 'react';
import TeamsShell from '@/components/teams/TeamsShell';

export default function TeamsLayout({ children }: { children: React.ReactNode }) {
  return <Suspense fallback={null}><TeamsShell>{children}</TeamsShell></Suspense>;
}
