// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import annotations from '@/entrypoints/annotations.content';
import fileCapture from '@/entrypoints/file-capture.content';
import interactions from '@/entrypoints/interactions.content';
import pointAnnotations from '@/entrypoints/point-annotations.content';
import privacy from '@/entrypoints/privacy.content';

vi.mock('fabric', () => ({}));

afterEach(() => vi.unstubAllGlobals());

// Chrome puts them into every page, and a starting recording does it again, perhaps before Chrome.
it.each(Object.entries({ privacy, interactions, annotations, pointAnnotations, fileCapture }))(
  'runs %s only once in a page that gets it twice',
  async (_name, script) => {
    const addListener = vi.fn();
    vi.stubGlobal('chrome', { runtime: { onMessage: { addListener }, sendMessage: async () => ({ active: false }) } });
    const onPage = [vi.spyOn(document, 'addEventListener'), vi.spyOn(window, 'addEventListener')];
    const listeners = () => [addListener, ...onPage].map((spy) => spy.mock.calls.length);
    await script.main({} as never);
    const once = listeners();
    expect(once[0]).toBeGreaterThan(0);
    await script.main({} as never);
    expect(listeners()).toEqual(once);
  },
);
