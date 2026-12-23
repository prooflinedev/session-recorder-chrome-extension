// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import type { AppBuildPayload } from '@/lib/session/types';
import { createBuildMetaReader } from './build-meta';

function setup(opts: { top?: boolean; active?: boolean } = {}) {
  const posted: AppBuildPayload[] = [];
  const state = { active: opts.active ?? true };
  const win = opts.top === false ? ({ location: window.location, top: {} } as unknown as Window) : window;
  const reader = createBuildMetaReader({
    doc: document,
    win,
    isActive: () => state.active,
    post: (p) => posted.push(p),
  });
  return { posted, state, reader };
}

function meta(name: string, content: string) {
  const m = document.createElement('meta');
  m.setAttribute('name', name);
  m.setAttribute('content', content);
  document.head.appendChild(m);
}

beforeEach(() => {
  document.head.innerHTML = '';
});

describe('createBuildMetaReader', () => {
  it('posts matching tags in priority order, ignoring others', () => {
    meta('release', 'r9');
    meta('viewport', 'width=device-width');
    meta('Version', ' 1.2 ');
    meta('app-version', '1.2.3');
    const { posted, reader } = setup();
    reader.read();
    expect(posted.map((p) => [p.name, p.value])).toEqual([
      ['app-version', '1.2.3'],
      ['version', '1.2'],
      ['release', 'r9'],
    ]);
    expect(posted[0]).toMatchObject({ source: 'meta', url: window.location.href });
  });

  it('posts nothing without matching tags or with empty content', () => {
    meta('viewport', 'x');
    meta('version', '  ');
    const { posted, reader } = setup();
    reader.read();
    expect(posted).toEqual([]);
  });

  it('reads only in the top frame', () => {
    meta('version', '1');
    const { posted, reader } = setup({ top: false });
    reader.read();
    expect(posted).toEqual([]);
  });

  it('waits for the DOM to be ready', () => {
    meta('version', '1');
    Object.defineProperty(document, 'readyState', { configurable: true, get: () => 'loading' });
    try {
      const { posted, reader } = setup();
      reader.read();
      reader.read();
      expect(posted).toEqual([]);
      Object.defineProperty(document, 'readyState', { configurable: true, get: () => 'interactive' });
      document.dispatchEvent(new Event('DOMContentLoaded'));
      expect(posted).toHaveLength(1);
    } finally {
      delete (document as unknown as Record<string, unknown>).readyState;
    }
  });

  it('does not post after deactivation while waiting for the DOM', () => {
    meta('version', '1');
    Object.defineProperty(document, 'readyState', { configurable: true, get: () => 'loading' });
    try {
      const { posted, state, reader } = setup();
      reader.read();
      state.active = false;
      document.dispatchEvent(new Event('DOMContentLoaded'));
      expect(posted).toEqual([]);
    } finally {
      delete (document as unknown as Record<string, unknown>).readyState;
    }
  });

  it('does not repeat a tag on repeated reads, but posts a changed value', () => {
    meta('version', '1');
    const { posted, reader } = setup();
    reader.read();
    reader.read();
    expect(posted).toHaveLength(1);
    document.querySelector('meta')!.setAttribute('content', '2');
    reader.read();
    expect(posted.map((p) => p.value)).toEqual(['1', '2']);
  });

  it('posts tags again after deactivate then activate', () => {
    meta('version', '1');
    const { posted, reader } = setup();
    reader.read();
    reader.reset();
    reader.read();
    expect(posted.map((p) => p.value)).toEqual(['1', '1']);
  });

  it('posts nothing new on repeated activation without deactivation', () => {
    meta('version', '1');
    const { posted, reader } = setup();
    reader.read();
    reader.read();
    reader.read();
    expect(posted).toHaveLength(1);
  });

  it('posts nothing when reset while waiting, and reads normally later', () => {
    meta('version', '1');
    Object.defineProperty(document, 'readyState', { configurable: true, get: () => 'loading' });
    try {
      const { posted, reader } = setup();
      reader.read();
      reader.reset();
      document.dispatchEvent(new Event('DOMContentLoaded'));
      expect(posted).toEqual([]);
      Object.defineProperty(document, 'readyState', { configurable: true, get: () => 'complete' });
      reader.read();
      expect(posted).toHaveLength(1);
    } finally {
      delete (document as unknown as Record<string, unknown>).readyState;
    }
  });

  it('posts only the first of several tags with one name', () => {
    meta('version', '1.0');
    meta('version', '2.0');
    const { posted, reader } = setup();
    reader.read();
    expect(posted.map((p) => p.value)).toEqual(['1.0']);
  });

  it('skips an empty first tag in favour of the next with the same name', () => {
    meta('version', '  ');
    meta('version', '2.0');
    const { posted, reader } = setup();
    reader.read();
    expect(posted.map((p) => p.value)).toEqual(['2.0']);
  });

  it('still posts tags with different names', () => {
    meta('version', '1.0');
    meta('build', 'b7');
    const { posted, reader } = setup();
    reader.read();
    expect(posted.map((p) => p.name)).toEqual(['version', 'build']);
  });
});
