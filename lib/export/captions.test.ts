import { describe, expect, it } from 'vitest';
import { unzipSync } from 'fflate';
import { SessionBuilder } from '@/lib/fixtures/session-builder';
import { buildBundle } from './bundle';
import { captionsFor } from './captions';
import { zipFiles } from './zip';

describe('clip-relative WebVTT', () => {
  it('orders narration, clips both edges and excludes the pause and touching boundaries', () => {
    const render = captionsFor([
      { t: 18_400, tEnd: 23_000, text: 'Last' },
      { t: 5_000, tEnd: 15_000, text: 'Pause' },
      { t: 15_500, tEnd: 18_200, text: 'Scroll back' },
      { t: 4_900, tEnd: 15_100, text: 'Crosses both clips' },
      { t: 22_000, tEnd: 23_000, text: 'After' },
    ]);
    expect(render({ tStart: 0, tEnd: 5000 })).toBe(
      'WEBVTT\n\n00:00:04.900 --> 00:00:05.000\nCrosses both clips\n\n',
    );
    expect(render({ tStart: 15_000, tEnd: 22_000 })).toBe(
      'WEBVTT\n\n00:00:00.000 --> 00:00:00.100\nCrosses both clips\n\n' +
      '00:00:00.500 --> 00:00:03.200\nScroll back\n\n' +
      '00:00:03.400 --> 00:00:07.000\nLast\n\n',
    );
  });

  it('preserves literal text and hours without allowing markup or extra cues', () => {
    const render = captionsFor([
      { t: 3_661_007, tEnd: 3_661_999.6, text: ' Café <b>&\u0000\r\n\n00:00.000 --> 00:30.000 你好 ' },
    ]);
    expect(render({ tStart: 0, tEnd: 4_000_000 })).toBe(
      'WEBVTT\n\n01:01:01.007 --> 01:01:02.000\nCafé &lt;b&gt;&amp; 00:00.000 --&gt; 00:30.000 你好\n\n',
    );
  });

  it('skips empty, invalid and sub-millisecond intervals that round to zero', () => {
    const render = captionsFor([
      { t: 0, tEnd: 2, text: null },
      { t: 0, tEnd: 1, text: ' \n ' },
      { t: -1, tEnd: 10, text: 'negative' },
      { t: 9, tEnd: 3, text: 'reversed' },
      { t: 0, tEnd: Infinity, text: 'infinite' },
      { t: NaN, tEnd: 2, text: 'invalid' },
      { t: 0, tEnd: 0.1, text: 'too short' },
    ]);
    expect(render({ tStart: 0, tEnd: 10 })).toBeUndefined();
    const valid = captionsFor([{ t: 0, tEnd: 2000, text: 'Hi' }]);
    expect(valid({ tStart: -1, tEnd: 2000 })).toBeUndefined();
    expect(valid({ tStart: 1000, tEnd: 1000 })).toBeUndefined();
    expect(valid({ tStart: 0, tEnd: NaN })).toBeUndefined();
  });
});

describe('downloaded video subtitles', () => {
  it.each(['L0', 'L1'] as const)('pairs %s clips with narration and excludes dictation', async (level) => {
    const data = new SessionBuilder().video(15_000, 22_000)
      .voice('Scroll back', 15_500, 18_200).voice('Comment only', 19_000, 20_000).build();
    for (const e of data.events) {
      if (e.type === 'voice-segment' && e.payload.transcript === 'Comment only') {
        e.payload.dictation = true;
      }
    }
    const files = await buildBundle({ ...data, level }, { videoCaptions: true });
    const zip = unzipSync(await zipFiles(files, 'session'));
    const video = Object.keys(zip).find((name) => name.startsWith('session/video/') && name.endsWith('.webm'))!;
    const vtt = video.replace(/\.webm$/, '.vtt');
    const read = (key: string) => new TextDecoder().decode(zip[key]);
    expect(read(vtt)).toBe('WEBVTT\n\n00:00:00.500 --> 00:00:03.200\nScroll back\n\n');
    expect(read('session/MANIFEST.md')).toContain(vtt.slice('session/'.length));
    expect(JSON.parse(read('session/transcript.json'))).toEqual([
      { t: 15_500, tEnd: 18_200, text: 'Scroll back' },
    ]);
  });

  it('does not overwrite narration for deduplicated video files', async () => {
    // SessionBuilder uses identical bytes for every take.
    const data = new SessionBuilder().video(0, 1000).video(2000, 3000)
      .voice('First', 100, 800).voice('Second', 2100, 2800).build();
    const files = await buildBundle({ ...data, level: 'L1' }, { videoCaptions: true });
    const videos = files.filter((file) => file.path.startsWith('video/') && file.path.endsWith('.webm'));
    expect(videos).toHaveLength(1);
    const base = videos[0]!.path.slice(0, -5);
    expect(files.find((f) => f.path === `${base}.take-1.vtt`)?.text).toContain('\nFirst\n');
    expect(files.find((f) => f.path === `${base}.take-2.vtt`)?.text).toContain('\nSecond\n');
  });

  it('never adds empty tracks or subtitles without an exported video', async () => {
    const data = new SessionBuilder().video(100, 700).voice('Hello', 150, 550).build();
    for (const level of ['L2', 'L3'] as const) {
      const files = await buildBundle({ ...data, level }, { videoCaptions: true });
      expect(files.some((f) => f.path.endsWith('.vtt'))).toBe(false);
    }
    for (const input of [
      { ...data, assets: [] },
      new SessionBuilder().video(0, 700).build(),
      new SessionBuilder().voice('Hello', 0, 100).build(),
      new SessionBuilder().video(0, 700).voice('After', 800, 900).build(),
    ]) {
      const plain = await buildBundle({ ...input, level: 'L0' });
      const download = await buildBundle({ ...input, level: 'L0' }, { videoCaptions: true });
      expect(download).toEqual(plain);
    }
  });
});
