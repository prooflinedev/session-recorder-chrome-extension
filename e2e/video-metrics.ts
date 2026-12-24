/** Measures saved videos with ffmpeg: size, frame timing, and what the frames show. */
import { execFileSync, spawnSync } from 'node:child_process';
import { expect } from '@playwright/test';

export function probe(file: string) {
  const stream = JSON.parse(
    execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=width,height,codec_name', '-of', 'json', file]).toString(),
  ).streams[0];
  const times = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file])
    .toString()
    .split('\n')
    .map((line) => parseFloat(line))
    .filter((t) => Number.isFinite(t) && t >= 0)
    .sort((a, b) => a - b);
  return { width: stream.width as number, height: stream.height as number, codec: stream.codec_name as string, times };
}

/** Frame timing: average, gaps, and how many whole seconds held at least 27 frames. */
export function timing(times: number[]) {
  const duration = times.at(-1)! - times[0]!;
  const gaps = times.slice(1).map((t, i) => (t - times[i]!) * 1000).sort((a, b) => a - b);
  const pick = (q: number) => gaps[Math.min(gaps.length - 1, Math.floor(gaps.length * q))] ?? 0;
  const perSecond = new Map<number, number>();
  for (const t of times) perSecond.set(Math.floor(t - times[0]!), (perSecond.get(Math.floor(t - times[0]!)) ?? 0) + 1);
  const whole = [...perSecond].filter(([s]) => s < Math.floor(duration));
  return {
    duration,
    fps: (times.length - 1) / duration,
    medianGapMs: pick(0.5),
    p95GapMs: pick(0.95),
    maxGapMs: gaps.at(-1) ?? 0,
    secondsAt27: whole.length ? whole.filter(([, n]) => n >= 27).length / whole.length : 0,
  };
}

/** Decodes every frame small, counting distinct, black, page-showing and leaking frames. */
export function frames(file: string) {
  const width = 960, height = 540, stride = width * height * 3;
  const decoded = spawnSync(
    'ffmpeg',
    ['-loglevel', 'error', '-i', file, '-fps_mode', 'passthrough', '-vf', `scale=${width}:${height}:flags=neighbor`, '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'],
    { maxBuffer: 2 * 1024 * 1024 * 1024 },
  );
  expect(decoded.status, decoded.stderr?.toString()).toBe(0);
  const out = decoded.stdout;
  const count = out.length / stride;
  let distinct = 0, black = 0, shown = 0, leaked = 0;
  for (let f = 0; f < count; f++) {
    const at = f * stride;
    let dark = 0, lime = 0, magenta = 0, changed = 0;
    for (let i = at; i < at + stride; i += 3) {
      const r = out[i]!, g = out[i + 1]!, b = out[i + 2]!;
      if (r < 16 && g < 16 && b < 16) dark++;
      if (g > 180 && r < 90 && b < 90) lime++;
      if (r > 170 && b > 170 && g < 90) magenta++;
      // A pixel that clearly changed since the previous frame (not encoder noise).
      if (f && Math.abs(r - out[i - stride]!) + Math.abs(g - out[i + 1 - stride]!) + Math.abs(b - out[i + 2 - stride]!) > 60) changed++;
    }
    if (!f || changed > 20) distinct++;
    if (dark > width * height * 0.9) black++;
    if (lime > 500) shown++;
    if (magenta > 8) leaked++;
  }
  return { count, distinct, black, shown, leaked };
}
