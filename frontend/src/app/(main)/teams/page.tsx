'use client';

import { useTranslations } from '@/lib/i18n';
import { NavIcons } from '@/components/navItems';

export default function TeamsIndex() {
  const t = useTranslations('teams');
  return (
    <div className="tm-soon flex-1">
      <span className="text-(--muted)">{NavIcons.teams('w-10 h-10')}</span>
      <p className="text-[15px]">{t('pick')}</p>
    </div>
  );
}
