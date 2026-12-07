import { describe, expect, it, vi } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { SessionBuilder } from '@/lib/fixtures/session-builder';
import { buildBundle } from './bundle';
import { zipFiles } from './zip';
import { readReportZip } from './report-zip';

describe('readReportZip', () => {
  it('loads a Compact export in event order with its annotation image', async () => {
    const recording = new SessionBuilder({ name: 'Checkout failure' })
      .note('Shipping quote fails')
      .net('GET', 'https://example.test/quote', { status: 503 })
      .annotation()
      .build();
    const files = await buildBundle({ ...recording, level: 'L2' });
    const result = await readReportZip(new Blob([await zipFiles(files, 'checkout')]));

    expect(result.session.name).toBe('Checkout failure');
    expect(result.events.map((event) => event.type)).toEqual(['note', 'net-request', 'annotation']);
    expect([...result.screenshots.values()].map((image) => image.type)).toEqual(['image/png']);
  });

  it('opens a screenshot deduplicated to a captured file path', async () => {
    const recording = new SessionBuilder().annotation().build();
    const files = await buildBundle({ ...recording, level: 'L2' });
    const image = files.find((file) => file.path.startsWith('screenshots/'))!;
    const manifest = files.find((file) => file.path === 'session.json')!;
    manifest.text = manifest.text!.replace(image.path, 'files/saved-image.png');
    image.path = 'files/saved-image.png';

    const result = await readReportZip(new Blob([await zipFiles(files, 'checkout')]));
    expect(result.screenshots.get('files/saved-image.png')?.type).toBe('image/png');
  });

  it('keeps the event when a referenced image is absent', async () => {
    const recording = new SessionBuilder().annotation().build();
    const files = await buildBundle({ ...recording, level: 'L2' });
    const result = await readReportZip(new Blob([
      await zipFiles(files.filter((file) => !file.path.startsWith('screenshots/')), 'checkout'),
    ]));

    expect(result.events.map((event) => event.type)).toEqual(['annotation']);
    expect(result.screenshots.size).toBe(0);
  });

  it('rejects corrupt and truncated archives', async () => {
    const zip = await zipFiles([{ path: 'session.json', text: '{}' }], 'checkout');
    await expect(readReportZip(new Blob(['invalid']))).rejects.toThrow(/ZIP/);
    await expect(readReportZip(new Blob([zip.subarray(0, -1)]))).rejects.toThrow(/ZIP/);
  });

  it('rejects damage to the central directory despite intact local entries', async () => {
    const recording = new SessionBuilder().note('A note').build();
    const files = await buildBundle({ ...recording, level: 'L2' });
    const zip = await zipFiles(files, 'checkout');
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    const directoryStart = view.getUint32(zip.length - 6, true);
    zip[directoryStart] = 0;

    await expect(readReportZip(new Blob([zip]))).rejects.toThrow(/ZIP/);
  });

  it('detects a damaged stored entry whose JSON still parses', async () => {
    const recording = new SessionBuilder().note('Keep this note').build();
    const manifest = strToU8(JSON.stringify({ session: recording.session, events: recording.events }));
    const path = 'checkout/session.json';
    const zip = zipSync({ [path]: manifest }, { level: 0 });
    const noteOffset = manifest.indexOf('K'.charCodeAt(0));
    expect(noteOffset).toBeGreaterThan(0);
    zip[30 + path.length + noteOffset] = 'k'.charCodeAt(0);

    await expect(readReportZip(new Blob([zip]))).rejects.toThrow(/ZIP/);
  });

  it('reports damaged deflate data as an invalid ZIP', async () => {
    const path = 'checkout/session.json';
    const zip = zipSync({ [path]: strToU8(' '.repeat(1024)) }, { level: 6 });
    const dataStart = 30 + path.length;
    // Flip the block type bits to simulate damaged data with intact headers.
    zip[dataStart] = zip[dataStart]! | 0b110;

    await expect(readReportZip(new Blob([zip])))
      .rejects.toThrow('This file is not a complete Session Recorder ZIP.');
  });

  it('rejects an empty deflated entry while allowing an empty stored entry', async () => {
    const screenshot = 'screenshots/empty.jpg';
    const root = 'checkout/';
    const recording = new SessionBuilder().annotation().build();
    const files = await buildBundle({ ...recording, level: 'L2' });
    const originalImage = files.find((file) => file.path.startsWith('screenshots/'))!;
    const manifest = files.find((file) => file.path === 'session.json')!.text!
      .replace(originalImage.path, screenshot);
    const stored = zipSync({
      [root + screenshot]: new Uint8Array(),
      [root + 'session.json']: strToU8(manifest),
    }, { level: 0 });
    await expect(readReportZip(new Blob([stored]))).resolves.toMatchObject({ screenshots: new Map() });

    const malformed = stored.slice();
    const view = new DataView(malformed.buffer);
    const directory = view.getUint32(malformed.length - 6, true);
    view.setUint16(8, 8, true);
    view.setUint16(directory + 10, 8, true);
    await expect(readReportZip(new Blob([malformed]))).rejects.toThrow(/complete Session Recorder ZIP/);
  });

  it('rejects an invalid report payload', async () => {
    const recording = new SessionBuilder().build();
    const text = JSON.stringify({
      session: recording.session,
      events: [{ type: 'net-request', t: 0, payload: { method: 'GET', url: 5 } }],
    });
    const zip = await zipFiles([{ path: 'session.json', text }], 'checkout');

    await expect(readReportZip(new Blob([zip]))).rejects.toThrow(/session data/);
  });

  it('rejects a nonnumeric error repeat count before returning the timeline', async () => {
    const { session, events } = new SessionBuilder().error('Request failed').build();
    const event = events[0]!;
    const text = JSON.stringify({
      session,
      events: [{ ...event, payload: { ...event.payload, repeat: 'twice' } }],
    });
    const zip = await zipFiles([{ path: 'session.json', text }], 'checkout');
    await expect(readReportZip(new Blob([zip]))).rejects.toThrow(/invalid session data/);
  });

  it('rejects unsafe archive paths even for unused entries', async () => {
    const zip = await zipFiles([{ path: '../session.json', text: '{}' }], 'checkout');
    await expect(readReportZip(new Blob([zip]))).rejects.toThrow(/unsafe path/);
  });

  it('rejects archives that repeat an entry name', async () => {
    const zip = await zipFiles([
      { path: 'file-a', text: 'first' },
      { path: 'file-b', text: 'second' },
    ], 'checkout');
    const secondPath = new TextEncoder().encode('checkout/file-b');
    for (let offset = 0; offset <= zip.length - secondPath.length; offset += 1) {
      if (secondPath.every((byte, index) => byte === zip[offset + index])) {
        zip[offset + secondPath.length - 1] = 'a'.charCodeAt(0);
      }
    }

    await expect(readReportZip(new Blob([zip]))).rejects.toThrow(/duplicate path/);
  });

  it('rejects a file larger than the compressed byte limit before reading it', async () => {
    const archive = new Blob(['oversized']);
    const read = vi.spyOn(archive, 'arrayBuffer');
    await expect(readReportZip(archive, { maxZipBytes: 1 }))
      .rejects.toThrow('Report ZIP exceeds 1 byte.');
    expect(read).not.toHaveBeenCalled();
  });

  it('rejects data that exceeds the decoded byte limit', async () => {
    const zip = await zipFiles([{ path: 'session.json', text: ' '.repeat(1024) }], 'checkout');
    expect(zip.byteLength).toBeLessThan(200);
    await expect(readReportZip(new Blob([zip]), { maxDecodedBytes: 128 })).rejects.toThrow('The expanded report exceeds 128 bytes.');
  });
});
