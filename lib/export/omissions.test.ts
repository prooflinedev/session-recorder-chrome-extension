/**
 * The omissions ledger: every level above L0 must tell the reader what it
 * dropped, with a count and a reason, or a shorter report reads as if the
 * missing evidence was never captured.
 */
import { describe, expect, it } from 'vitest';

import { SessionBuilder } from '@/lib/fixtures/session-builder';
import type { AssetMeta } from '@/lib/session/types';
import { applyLevel } from './trimmer';
import { computeOmissions, describeOmissions, isComplete } from './omissions';

function sample() {
  const b = new SessionBuilder({ name: 'Checkout repro' })
    .nav('https://app.example.com/cart', 'Cart')
    .click('Apply coupon')
    .click('Pay now')
    .input('coupon', 'SAVE10')
    .scroll()
    .scroll()
    .consoleLog('log', 'cart updated')
    .consoleLog('log', 'cart updated')
    .consoleLog('log', 'cart updated')
    .net('POST', 'https://api.example.com/v1/checkout', {
      status: 500,
      reqBody: '{"coupon":"SAVE10","items":[1,2,3]}',
      resBody: '{"error":"card_declined","traceId":"abc123"}',
    })
    .screenshot('key-moment')
    .build();

  const { session, events } = b;
  const assets: AssetMeta[] = events
    .filter((e) => e.type === 'screenshot')
    .map((e) => ({
      id: e.payload.assetId,
      sessionId: session.id,
      kind: 'screenshot' as const,
      mime: 'image/jpeg',
      size: 4096,
    }));
  return { session, events, assets };
}

function at(context: ReturnType<typeof sample>, level: 'L1' | 'L2' | 'L3') {
  const { session, events, assets } = context;
  const ctx = {
    assetsById: new Map(assets.map((a) => [a.id, a])),
    settings: session.settings,
  };
  const trimmed = applyLevel(events, level, ctx);
  return computeOmissions(events, trimmed, level, assets);
}

describe('computeOmissions', () => {
  it('reports nothing at full fidelity', () => {
    const ctx = sample();
    const trimmed = applyLevel(ctx.events, 'L0', {
      assetsById: new Map(ctx.assets.map((a) => [a.id, a])),
      settings: ctx.session.settings,
    });
    const o = computeOmissions(ctx.events, trimmed, 'L0', ctx.assets);
    expect(o.groups).toEqual([]);
    expect(o.assetsExcluded).toBe(0);
    expect(isComplete(o)).toBe(true);
    expect(describeOmissions(o)).toBe('Full fidelity: nothing omitted');
  });

  it('counts scrolls that were merged away', () => {
    const ctx = sample();
    const o = at(ctx, 'L1');
    const scrolling = o.groups.find((g) => g.id === 'scrolling');
    expect(scrolling?.count).toBe(1);
    expect(isComplete(o)).toBe(false);
  });

  it('does not claim a loss for lines that were only folded', () => {
    const ctx = sample();
    const o = at(ctx, 'L1');
    expect(o.groups.some((g) => g.id === 'console-logs')).toBe(false);
  });

  it('names the bodies replaced by a shape at L2', () => {
    const ctx = sample();
    const o = at(ctx, 'L2');
    const shape = o.groups.find((g) => g.id === 'body-shape');
    expect(shape?.count).toBe(1);
    expect(shape?.label).toBe('Requests with a body replaced by a shape');
    expect(shape?.why).toBe('keys kept, values dropped');
  });

  it('counts interactions that lost their selector at L3', () => {
    const ctx = sample();
    const o = at(ctx, 'L3');
    const detail = o.groups.find((g) => g.id === 'element-detail');
    expect(detail?.count).toBeGreaterThan(0);
  });

  it('counts attachments the level no longer references', () => {
    const ctx = sample();
    const o = at(ctx, 'L3');
    expect(o.assetsExcluded).toBe(1);
    expect(o.groups.some((g) => g.id === 'screenshots')).toBe(true);
  });

  it('orders groups by how much they hide', () => {
    const ctx = sample();
    const o = at(ctx, 'L3');
    const counts = o.groups.map((g) => g.count);
    expect(counts).toEqual([...counts].sort((a, b) => b - a));
  });

  it('is pure: the captured list is not mutated', () => {
    const ctx = sample();
    const before = JSON.stringify(ctx.events);
    at(ctx, 'L3');
    expect(JSON.stringify(ctx.events)).toBe(before);
  });

  it('summarises a real loss in one line for the UI', () => {
    const ctx = sample();
    const o = at(ctx, 'L3');
    expect(describeOmissions(o)).toMatch(/^Omits \d+ items? across \d+ kinds?$/);
  });
});
