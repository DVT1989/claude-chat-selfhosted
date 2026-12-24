/** Result of a download: null = started, otherwise why it failed. */
export type DownloadError = 'denied' | 'missing' | 'failed';

/** Checks the download first (status only), then starts it in a hidden iframe: no new tab, the page stays. */
export async function downloadFile(url: string): Promise<DownloadError | null> {
  try {
    const r = await fetch(url + (url.includes('?') ? '&' : '?') + 'check=1', { credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(20_000) });
    if (r.status === 401 || r.status === 403) return 'denied';
    if (r.status === 404) return 'missing';
    if (!r.ok) return 'failed';
  } catch { return 'failed'; }
  const f = document.createElement('iframe');
  f.setAttribute('aria-hidden', 'true'); f.tabIndex = -1; f.style.display = 'none'; f.src = url;
  document.body.appendChild(f);
  window.setTimeout(() => f.remove(), 120_000);
  return null;
}
