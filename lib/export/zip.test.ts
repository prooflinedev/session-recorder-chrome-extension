import { zip } from 'fflate';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { zipFiles } from './zip';

vi.mock('fflate', () => ({ zip: vi.fn() }));

describe('zipFiles cancellation', () => {
  const files = [{ path: 'report.md', text: '# Session Report' }];
  const compress = vi.mocked(zip);

  beforeEach(() => compress.mockReset());

  it('skips compression when the signal has already aborted', async () => {
    const signal = AbortSignal.abort();

    await expect(zipFiles(files, 'recording', signal)).rejects.toBe(signal.reason);
    expect(compress).not.toHaveBeenCalled();
  });

  it('terminates pending compression and settles the export promise', async () => {
    const terminate = vi.fn();
    compress.mockReturnValue(terminate);
    const controller = new AbortController();

    const bytes = zipFiles(files, 'recording', controller.signal);
    controller.abort();

    await expect(bytes).rejects.toBe(controller.signal.reason);
    expect(terminate).toHaveBeenCalledOnce();
  });
});
