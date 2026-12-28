// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendToFeed, emptyFeed, type LiveFeed } from '@/lib/session/live-feed';
import type { SessionEvent } from '@/lib/session/types';
import { useSidepanel } from '../store';
import { Timeline } from './Timeline';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function render(attachedTabIds: number[], events: SessionEvent[] = []) {
  useSidepanel.setState({
    attachedTabIds,
    feed: events.reduce((feed, event) => appendToFeed(feed, event), emptyFeed()),
  });
  act(() => root.render(<Timeline />));
}

function tab(name: string): HTMLElement {
  const found = [...host.querySelectorAll<HTMLElement>('[role="tab"]')].find((el) =>
    el.textContent?.startsWith(name),
  );
  if (!found) throw new Error(`No ${name} tab`);
  return found;
}

const crash = {
  id: 'e1', sessionId: 's', t: 1, type: 'error', importance: 85,
  payload: { message: 'TypeError: boom', origin: 'exception' },
} as SessionEvent;

describe('Timeline problem filter', () => {
  it('reports a clean run only while capture is attached', () => {
    render([7]);
    act(() => tab('Problems').click());
    expect(tab('Problems').textContent).toBe('Problems0');
    expect(host.textContent).toContain('No problems yet');
  });

  it('does not claim a clean run when the debugger is not attached', () => {
    render([]);
    act(() => tab('Problems').click());
    expect(tab('Problems').textContent).toBe('Problems–');
    expect(tab('Problems').title).toMatch(/not being captured/);
    expect(host.textContent).toContain('Problems are not being captured');
    expect(host.textContent).not.toContain('No problems yet');
  });

  it('still lists problems captured before the debugger detached', () => {
    render([], [crash]);
    act(() => tab('Problems').click());
    expect(tab('Problems').textContent).toBe('Problems1');
    expect(host.querySelector('[role="tabpanel"]')?.textContent).toContain('TypeError: boom');
  });
});

describe('Timeline lane with dropped events', () => {
  it('explains dropped events instead of claiming the lane is empty', () => {
    // Defensive: a lane whose exact count is above zero but whose events are no longer kept.
    const feed: LiveFeed = { recent: [crash], highlights: [crash], tally: { problem: 1, note: 3 } };
    useSidepanel.setState({ attachedTabIds: [7], feed });
    act(() => root.render(<Timeline />));
    act(() => tab('Notes').click());

    expect(tab('Notes').textContent).toBe('Notes3');
    expect(host.textContent).not.toContain('No notes yet');
    expect(host.textContent).toMatch(/3 older notes? .*recording/i);
  });
});
