import { Suspense } from 'react';
import TeamView from '@/components/teams/TeamView';

export default function TeamLayout({ children }: { children: React.ReactNode }) {
  return <Suspense fallback={null}><TeamView>{children}</TeamView></Suspense>;
}
