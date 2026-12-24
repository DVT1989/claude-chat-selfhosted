/** GIF avatars keep their animation: a GIF goes through unchanged (a canvas would flatten it to one frame). */
export const GIF_MAX_BYTES = 2 * 1024 * 1024;

/** Returns the GIF as a data URL, or null when the file is not a GIF. Throws when it is over 2 MB. */
export function gifAvatar(file: File): Promise<string> | null {
  if (file.type !== 'image/gif') return null;
  if (file.size > GIF_MAX_BYTES) return Promise.reject(new Error('Een GIF mag maximaal 2 MB zijn.'));
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error('Afbeelding niet te lezen'));
    r.readAsDataURL(file);
  });
}
