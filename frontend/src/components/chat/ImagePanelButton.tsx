'use client';

import clsx from 'clsx';
import { useTranslations } from '@/lib/i18n';
import { useCodePanel } from './CodePanel';
import { ImgIcon } from './ImagePanel';

/** Chat header button: opens the image panel on the newest image; only shown when the chat has images. */
export function ImagePanelButton() {
  const t = useTranslations('chat.imagepanel');
  const p = useCodePanel();
  if (!p || p.imageCount === 0) return null;
  return (
    <button type="button" className={clsx('cp-hbtn', p.imageOpen && 'on')} onClick={p.openLatestImage} aria-pressed={p.imageOpen} title={t('open')} aria-label={t('open')}>
      <ImgIcon /><span className="cp-hn">{p.imageCount > 99 ? '99+' : p.imageCount}</span>
    </button>
  );
}
