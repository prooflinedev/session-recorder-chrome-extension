import type { SessionEnvironment } from './types';

interface BrowserInfo {
  browser: string;
  browserVersion?: string;
}

/**
 * Identify the browser using its user-agent string.
 */
export function detectBrowser(userAgent: string): BrowserInfo {
  const browsers: Array<[string, RegExp]> = [
    ['Microsoft Edge', /Edg\/([\d.]+)/],
    ['Opera', /OPR\/([\d.]+)/],
    ['Firefox', /Firefox\/([\d.]+)/],
    ['Google Chrome', /Chrome\/([\d.]+)/],
    ['Safari', /Version\/([\d.]+).*Safari/],
  ];

  for (const [name, pattern] of browsers) {
    const match = userAgent.match(pattern);

    if (match) {
      return {
        browser: name,
        browserVersion: match[1],
      };
    }
  }

  return { browser: 'Unknown browser' };
}

/**
 * Identify the operating system using its user-agent string.
 */
export function detectOperatingSystem(userAgent: string): string {
  if (/Windows NT/i.test(userAgent)) return 'Windows';
  if (/Android/i.test(userAgent)) return 'Android';
  if (/iPhone|iPad|iPod/i.test(userAgent)) return 'iOS';
  if (/Mac OS X|Macintosh/i.test(userAgent)) return 'macOS';
  if (/Linux/i.test(userAgent)) return 'Linux';

  return 'Unknown operating system';
}

/**
 * Collect browser, operating system and device environment information.
 *
 * Viewport information is collected from the recorded tab.
 * If script injection fails, recording can continue with the
 * environment information already available.
 */
export async function collectEnvironment(
  tabId: number,
): Promise<SessionEnvironment> {
  const userAgent = navigator.userAgent;
  const browserInfo = detectBrowser(userAgent);

  const environment: SessionEnvironment = {
    ...browserInfo,
    operatingSystem: detectOperatingSystem(userAgent),
    language: navigator.language || undefined,
    timezone:
      Intl.DateTimeFormat().resolvedOptions().timeZone || undefined,
  };

  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => ({
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        devicePixelRatio: window.devicePixelRatio,
      }),
    });

    const pageInfo = results[0]?.result;

    if (
      pageInfo &&
      Number.isFinite(pageInfo.viewportWidth) &&
      Number.isFinite(pageInfo.viewportHeight) &&
      Number.isFinite(pageInfo.devicePixelRatio)
    ) {
      environment.viewportWidth = pageInfo.viewportWidth;
      environment.viewportHeight = pageInfo.viewportHeight;
      environment.devicePixelRatio = pageInfo.devicePixelRatio;
    }
  } catch {
    // Restricted pages may block script injection.
    // Environment collection must never prevent recording.
  }

  return environment;
}