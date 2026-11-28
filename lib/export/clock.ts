/** Format milliseconds-from-start as `mm:ss`, or `h:mm:ss` past an hour. */
export function formatClock(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const seconds = totalSec % 60;
  const minutes = Math.floor(totalSec / 60);
  const ss = String(seconds).padStart(2, '0');
  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60);
    const mm = String(minutes % 60).padStart(2, '0');
    return `${hours}:${mm}:${ss}`;
  }
  return `${String(minutes).padStart(2, '0')}:${ss}`;
}
