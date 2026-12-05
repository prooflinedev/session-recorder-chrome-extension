/**
 * File extension for a recorded audio or video asset. Chrome and current
 * Safari record WebM; a browser that can only record MP4 gets `.m4a`/`.mp4`.
 */
export function mediaExtension(mime: string | undefined): string {
  const m = (mime ?? '').toLowerCase();
  if (m.startsWith('audio/mp4') || m.startsWith('audio/aac') || m.startsWith('audio/x-m4a')) return 'm4a';
  if (m.startsWith('video/mp4')) return 'mp4';
  if (m.startsWith('audio/ogg')) return 'ogg';
  return 'webm';
}
