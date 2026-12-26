/**
 * Asset dedup: byte-identical asset blobs must be written to the zip exactly
 * once, and every event referencing any asset in the group must resolve to that
 * single surviving path. Regression guard for the real session where one 772 KB
 * response body was captured as four byte-identical files (3 MB of pure dup).
 */
import { describe, it, expect } from 'vitest';
import { unzipSync } from 'fflate';

import { buildBundle } from './bundle';
import { zipFiles } from './zip';
import type {
  Asset,
  Session,
  SessionEvent,
} from '@/lib/session/types';
import { makeDefaultSettings } from '@/lib/session/settings';
import { scoreEvent } from '@/lib/session/events';

function pngBlob(bytes: number[]): Blob {
  return new Blob([new Uint8Array(bytes)], { type: 'image/png' });
}

function screenshotEvent(id: string, assetId: string, t: number): SessionEvent {
  const payload = {
    assetId,
    width: 4,
    height: 1,
    trigger: 'interaction' as const,
    ahash: '0000000000000000',
  };
  return {
    id,
    sessionId: 'sess_dedup',
    t,
    tabId: 1,
    type: 'screenshot',
    importance: scoreEvent({ type: 'screenshot', tabId: 1, payload }),
    payload,
  };
}

function attachedFileEvent(
  id: string,
  assetId: string,
  t: number,
  fileName = `${id}.txt`,
): SessionEvent {
  return {
    id: `e_${id}`,
    sessionId: 'sess_dedup',
    t,
    type: 'file-attached',
    importance: 1,
    protected: true,
    payload: {
      assetId,
      fileName,
      mime: 'text/plain',
      size: 16,
    },
  };
}

function textAsset(id: string, text: string, sha256?: string): Asset {
  return {
    id,
    sessionId: 'sess_dedup',
    kind: 'file',
    mime: 'text/plain',
    size: text.length,
    blob: new Blob([text], { type: 'text/plain' }),
    ...(sha256 ? { sha256 } : {}),
  };
}

function baseSession(): Session {
  return {
    id: 'sess_dedup',
    name: 'dedup',
    startedAt: Date.UTC(2026, 0, 2, 15, 0, 0),
    endedAt: Date.UTC(2026, 0, 2, 15, 1, 0),
    initialUrl: 'https://app.example.com',
    tabs: [
      {
        tabId: 1,
        url: 'https://app.example.com',
        title: 'App',
        attachedAt: Date.UTC(2026, 0, 2, 15, 0, 0),
        role: 'primary',
        attached: true,
      },
    ],
    settings: makeDefaultSettings(),
    status: 'stopped',
    counts: { screenshot: 3 },
    assetBytes: 0,
  };
}

describe('buildBundle asset dedup', () => {
  it('writes byte-identical assets once and points both refs at one path', async () => {
    // Two identical blobs (same bytes) and one distinct blob.
    const dupBytes = [1, 2, 3, 4, 5, 6, 7, 8];
    const uniqueBytes = [9, 8, 7, 6, 5, 4, 3, 2];

    const assets: Asset[] = [
      {
        id: 'a1',
        sessionId: 'sess_dedup',
        kind: 'screenshot',
        mime: 'image/png',
        size: dupBytes.length,
        blob: pngBlob(dupBytes),
      },
      {
        id: 'a2',
        sessionId: 'sess_dedup',
        kind: 'screenshot',
        mime: 'image/png',
        size: dupBytes.length,
        blob: pngBlob([...dupBytes]), // same bytes, different Blob instance
      },
      {
        id: 'a3',
        sessionId: 'sess_dedup',
        kind: 'screenshot',
        mime: 'image/png',
        size: uniqueBytes.length,
        blob: pngBlob(uniqueBytes),
      },
    ];

    const events: SessionEvent[] = [
      screenshotEvent('e1', 'a1', 500),
      screenshotEvent('e2', 'a2', 1000),
      screenshotEvent('e3', 'a3', 1500),
    ];

    const files = await buildBundle({
      session: baseSession(),
      events,
      assets,
      level: 'L0',
    });

    // Only asset files (exclude the fixed text artifacts).
    const textPaths = new Set([
      'report.md',
      'session.json',
      'MANIFEST.md',
      'transcript.json',
    ]);
    const assetFiles = files.filter((f) => !textPaths.has(f.path));

    // Two unique blobs => exactly two asset files, no duplicate paths.
    expect(assetFiles.length).toBe(2);
    const paths = assetFiles.map((f) => f.path);
    expect(new Set(paths).size).toBe(2);

    // Both duplicate events resolve to the same surviving path.
    const sessionJson = files.find((f) => f.path === 'session.json');
    const parsed = JSON.parse(sessionJson!.text!) as {
      events: SessionEvent[];
    };
    const byId = new Map(parsed.events.map((e) => [e.id, e]));
    const p1 = (byId.get('e1')!.payload as { assetId: string }).assetId;
    const p2 = (byId.get('e2')!.payload as { assetId: string }).assetId;
    const p3 = (byId.get('e3')!.payload as { assetId: string }).assetId;

    expect(p1).toBe(p2); // duplicate refs collapse to one path
    expect(p3).not.toBe(p1); // distinct blob keeps its own path

    // The surviving duplicate path is one of the emitted files; the distinct
    // one is the other. Every referenced path is actually written exactly once.
    expect(new Set(paths)).toEqual(new Set([p1, p3]));
    for (const p of [p1, p3]) {
      expect(assetFiles.filter((f) => f.path === p).length).toBe(1);
    }
  });

  it('keeps distinct FNV-colliding files and their contents through ZIP export', async () => {
    // These equally sized byte strings have the same 32-bit FNV-1a hash.
    const first = 'd739ff68f245eb42';
    const second = 'ed8381882beb2571';
    const assets = [
      textAsset('a1', first),
      textAsset('a2', second),
      textAsset('a3', second),
    ];
    const events = [
      attachedFileEvent('first', 'a1', 100, 'collision.txt'),
      attachedFileEvent('second', 'a2', 200, 'collision.txt'),
      attachedFileEvent('duplicate', 'a3', 300, 'collision.txt'),
    ];

    const files = await buildBundle({
      session: baseSession(),
      events,
      assets,
      level: 'L0',
    });
    const assetFiles = files.filter((file) => file.bytes);
    expect(assetFiles).toHaveLength(2);

    const zip = unzipSync(await zipFiles(files, 'collision'));
    const exported = JSON.parse(
      new TextDecoder().decode(zip['collision/session.json']),
    ) as { events: SessionEvent[] };
    const refs = exported.events.map((event) =>
      (event.payload as { assetId: string }).assetId,
    );
    expect(refs[0]).not.toBe(refs[1]);
    expect(refs[1]).toBe(refs[2]);
    expect(new TextDecoder().decode(zip[`collision/${refs[0]}`])).toBe(first);
    expect(new TextDecoder().decode(zip[`collision/${refs[1]}`])).toBe(second);
    for (const artifact of ['report.md', 'MANIFEST.md']) {
      const text = new TextDecoder().decode(zip[`collision/${artifact}`]);
      expect(text).toContain(refs[0]);
      expect(text).toContain(refs[1]);
    }
  });

  it('uses bytes when SHA-256 metadata conflicts or differs', async () => {
    const claimedSha = '0'.repeat(64);
    const assets = [
      textAsset('a1', 'first attachment', claimedSha),
      textAsset('a2', 'other attachment', claimedSha),
      textAsset('a3', 'first attachment', '1'.repeat(64)),
    ];
    const events = [
      attachedFileEvent('first', 'a1', 100),
      attachedFileEvent('other', 'a2', 200),
      attachedFileEvent('duplicate', 'a3', 300),
    ];

    const files = await buildBundle({
      session: baseSession(),
      events,
      assets,
      level: 'L0',
    });
    const assetFiles = files.filter((file) => file.bytes);
    expect(assetFiles).toHaveLength(2);
    const exported = JSON.parse(files.find((file) => file.path === 'session.json')!.text!) as {
      events: SessionEvent[];
    };
    const refs = exported.events.map((event) =>
      (event.payload as { assetId: string }).assetId,
    );
    expect(refs[0]).not.toBe(refs[1]);
    expect(refs[0]).toBe(refs[2]);
    expect(new Set(assetFiles.map((file) => file.path))).toEqual(new Set(refs));
  });
});
