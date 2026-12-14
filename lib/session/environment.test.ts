import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import {
  collectEnvironment,
  detectBrowser,
  detectOperatingSystem,
} from './environment';
describe('detectBrowser', () => {
  it('detects Google Chrome and its version', () => {
    expect(
      detectBrowser(
        'Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36',
      ),
    ).toEqual({
      browser: 'Google Chrome',
      browserVersion: '131.0.0.0',
    });
  });

  it('detects Microsoft Edge', () => {
    expect(
      detectBrowser('Mozilla/5.0 Chrome/131.0.0.0 Edg/131.0.0.0'),
    ).toEqual({
      browser: 'Microsoft Edge',
      browserVersion: '131.0.0.0',
    });
  });

  it('detects Opera', () => {
    expect(
      detectBrowser('Mozilla/5.0 Chrome/120.0.0.0 OPR/106.0.0.0'),
    ).toEqual({
      browser: 'Opera',
      browserVersion: '106.0.0.0',
    });
  });

  it('detects Firefox', () => {
    expect(
      detectBrowser('Mozilla/5.0 Firefox/132.0'),
    ).toEqual({
      browser: 'Firefox',
      browserVersion: '132.0',
    });
  });

  it('detects Safari', () => {
    expect(
      detectBrowser(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/18.0 Safari/605.1.15',
      ),
    ).toEqual({
      browser: 'Safari',
      browserVersion: '18.0',
    });
  });

  it('handles unknown browsers', () => {
    expect(detectBrowser('UnknownAgent')).toEqual({
      browser: 'Unknown browser',
    });
  });
});

describe('detectOperatingSystem', () => {
  it.each([
    ['Windows NT 10.0; Win64; x64', 'Windows'],
    ['Macintosh; Intel Mac OS X 10_15_7', 'macOS'],
    ['X11; Linux x86_64', 'Linux'],
    ['Linux; Android 14', 'Android'],
    ['iPhone; CPU iPhone OS 17_0 like Mac OS X', 'iOS'],
    ['UnknownAgent', 'Unknown operating system'],
  ])('detects the operating system from %s', (userAgent, expected) => {
    expect(detectOperatingSystem(userAgent)).toBe(expected);
  });
});
describe('collectEnvironment', () => {
  beforeEach(() => {
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36',
      language: 'en-US',
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('collects browser, OS, language, timezone and viewport information', async () => {
    vi.stubGlobal('chrome', {
      scripting: {
        executeScript: vi.fn().mockResolvedValue([
          {
            result: {
              viewportWidth: 1440,
              viewportHeight: 900,
              devicePixelRatio: 2,
            },
          },
        ]),
      },
    });

    const environment = await collectEnvironment(1);

    expect(environment).toMatchObject({
      browser: 'Google Chrome',
      browserVersion: '131.0.0.0',
      operatingSystem: 'Unknown operating system',
      viewportWidth: 1440,
      viewportHeight: 900,
      devicePixelRatio: 2,
      language: 'en-US',
    });

    expect(environment.timezone).toBeTruthy();
  });

  it('returns browser and OS information when script injection fails', async () => {
    vi.stubGlobal('chrome', {
      scripting: {
        executeScript: vi.fn().mockRejectedValue(
          new Error('Cannot access restricted page'),
        ),
      },
    });

    const environment = await collectEnvironment(1);

    expect(environment).toMatchObject({
      browser: 'Google Chrome',
      browserVersion: '131.0.0.0',
      operatingSystem: 'Unknown operating system',
      language: 'en-US',
    });

    expect(environment.viewportWidth).toBeUndefined();
    expect(environment.viewportHeight).toBeUndefined();
    expect(environment.devicePixelRatio).toBeUndefined();
  });
});