import { describe, expect, it } from 'vitest';
import { isPrivilegedAgentSender } from './messaging';

const EXT = { id: 'abcdefghijklmnopabcdefghijklmnop', rootUrl: '' };
EXT.rootUrl = `chrome-extension://${EXT.id}/`;
const ORIGIN = `chrome-extension://${EXT.id}`;

const tab = (id: number) => ({ id }) as chrome.tabs.Tab;

describe('isPrivilegedAgentSender', () => {
  it('allows the service worker itself (no tab, url, or origin)', () => {
    expect(isPrivilegedAgentSender({ id: EXT.id }, EXT)).toBe(true);
  });

  it('allows the side panel and offscreen document', () => {
    for (const page of ['sidepanel.html', 'offscreen.html']) {
      expect(
        isPrivilegedAgentSender(
          { id: EXT.id, url: `${EXT.rootUrl}${page}`, origin: ORIGIN },
          EXT,
        ),
      ).toBe(true);
    }
  });

  it('allows extension pages hosted in a tab (share.html, report.html)', () => {
    for (const page of ['share.html?session=s1', 'report.html?session=s1']) {
      expect(
        isPrivilegedAgentSender(
          { id: EXT.id, tab: tab(7), url: `${EXT.rootUrl}${page}`, origin: ORIGIN },
          EXT,
        ),
      ).toBe(true);
    }
  });

  it('allows a tab-hosted extension page on Chrome versions without sender.origin', () => {
    expect(
      isPrivilegedAgentSender(
        { id: EXT.id, tab: tab(7), url: `${EXT.rootUrl}report.html` },
        EXT,
      ),
    ).toBe(true);
  });

  it("rejects this extension's content script in a web tab", () => {
    expect(
      isPrivilegedAgentSender(
        {
          id: EXT.id,
          tab: tab(7),
          url: 'https://evil.example/page',
          origin: 'https://evil.example',
        },
        EXT,
      ),
    ).toBe(false);
  });

  it('rejects a tab sender that reports neither url nor origin', () => {
    expect(isPrivilegedAgentSender({ id: EXT.id, tab: tab(7) }, EXT)).toBe(false);
  });

  it('rejects a sender whose url and origin disagree', () => {
    expect(
      isPrivilegedAgentSender(
        { id: EXT.id, tab: tab(7), url: `${EXT.rootUrl}report.html`, origin: 'https://evil.example' },
        EXT,
      ),
    ).toBe(false);
    expect(
      isPrivilegedAgentSender(
        { id: EXT.id, url: 'https://evil.example/', origin: ORIGIN },
        EXT,
      ),
    ).toBe(false);
  });

  it('rejects other extensions and senders without an id', () => {
    const otherId = 'ponmlkjihgfedcbaponmlkjihgfedcba';
    expect(
      isPrivilegedAgentSender(
        { id: otherId, url: `chrome-extension://${otherId}/popup.html` },
        EXT,
      ),
    ).toBe(false);
    expect(
      isPrivilegedAgentSender({ url: `${EXT.rootUrl}sidepanel.html` }, EXT),
    ).toBe(false);
  });

  it('rejects look-alike URLs that only share the extension id as a prefix', () => {
    expect(
      isPrivilegedAgentSender(
        { id: EXT.id, tab: tab(7), url: `chrome-extension://${EXT.id}evil/report.html` },
        EXT,
      ),
    ).toBe(false);
  });

  it('accepts a root URL with or without a trailing slash', () => {
    expect(
      isPrivilegedAgentSender(
        { id: EXT.id, tab: tab(7), url: `${EXT.rootUrl}report.html` },
        { id: EXT.id, rootUrl: ORIGIN },
      ),
    ).toBe(true);
  });
});
