import { describe, expect, it } from 'vitest';
import { SessionBuilder } from '@/lib/fixtures/session-builder';
import { scoreEvent } from '@/lib/session/events';
import { makeDefaultSettings } from '@/lib/session/settings';
import type {
  Asset,
  KeyframeDomSnapshot,
  KeyframeIndex,
  Session,
  SessionEvent,
} from '@/lib/session/types';
import { buildBundle } from './bundle';
import { buildKeyframeIndex, compileKeyframeIndex } from './keyframes';

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'sess_kf',
    name: 'Modal validation repro',
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_008_000,
    initialUrl: 'https://jobs.example.com/apply/42',
    tabs: [
      {
        tabId: 7,
        url: 'https://jobs.example.com/apply/42',
        title: 'Apply',
        attachedAt: 1_700_000_000_000,
        role: 'primary',
        attached: false,
      },
    ],
    settings: makeDefaultSettings(),
    status: 'stopped',
    counts: {},
    assetBytes: 0,
    ...overrides,
  };
}

function makeEvent<T extends SessionEvent['type']>(
  id: string,
  t: number,
  type: T,
  payload: Extract<SessionEvent, { type: T }>['payload'],
  tabId = 7,
): SessionEvent {
  return {
    id,
    sessionId: 'sess_kf',
    t,
    tabId,
    type,
    importance: scoreEvent({ type, tabId, payload } as never),
    payload,
  } as SessionEvent;
}

const step1Dom: KeyframeDomSnapshot = {
  url: 'https://jobs.example.com/apply/42',
  title: 'Apply',
  viewport: { w: 1280, h: 800 },
  activeModal: {
    selector: '#apply-dialog',
    heading: 'Step 1 of 3 — Contact Info',
    role: 'dialog',
  },
  alerts: [],
  controls: [
    {
      descriptor: { tag: 'input', id: 'phone', selector: '#phone' },
      label: 'Mobile phone number',
      inputType: 'tel',
      required: true,
      filled: false,
    },
    {
      descriptor: {
        tag: 'button',
        text: 'Next',
        selector: '[data-testid="modal-next"]',
      },
    },
  ],
};

const stalledStep1Dom: KeyframeDomSnapshot = {
  ...step1Dom,
  alerts: [
    {
      text: 'Enter a required mobile phone number.',
      selector: '#phone-error',
      role: 'alert',
    },
  ],
  controls: [
    {
      ...step1Dom.controls[0]!,
      ariaInvalid: true,
    },
    step1Dom.controls[1]!,
  ],
};

describe('compileKeyframeIndex & buildKeyframeIndex', () => {
  it('detects stalled-action clicks, reuses active assetId without duplicate bytes, and surfaces post-click DOM alerts', async () => {
    const session = makeSession();
    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const assets: Asset[] = [
      {
        id: 'shot_step1',
        sessionId: session.id,
        kind: 'screenshot',
        mime: 'image/jpeg',
        size: jpegBytes.length,
        blob: new Blob([jpegBytes], { type: 'image/jpeg' }),
      },
      {
        id: 'shot_step2',
        sessionId: session.id,
        kind: 'screenshot',
        mime: 'image/jpeg',
        size: jpegBytes.length,
        blob: new Blob([jpegBytes], { type: 'image/jpeg' }),
      },
    ];

    const events: SessionEvent[] = [
      makeEvent('e_nav', 100, 'nav', {
        url: 'https://jobs.example.com/apply/42',
        title: 'Apply',
      }),
      makeEvent('e_shot1', 400, 'screenshot', {
        assetId: 'shot_step1',
        width: 1280,
        height: 800,
        trigger: 'nav',
        ahash: '0000000000000000',
        domSnapshot: step1Dom,
        suppressedCaptures: [
          {
            t: 2600,
            ahash: '0000000000000001', // 1-bit change <= 5 dedup threshold
            visualDeltaBits: 1,
            domSnapshot: stalledStep1Dom,
          },
        ],
      }),
      // First Next click stalls (no visual advance > 5 bits within 1500ms).
      makeEvent('e_click_stalled', 2100, 'click', {
        descriptor: {
          tag: 'button',
          text: 'Next',
          selector: '[data-testid="modal-next"]',
        },
        modifiers: [],
        button: 0,
      }),
      // User fills phone and clicks Next again at t=5000 -> advances to Step 2 at t=5400.
      makeEvent('e_input_phone', 4500, 'input', {
        descriptor: { tag: 'input', id: 'phone', selector: '#phone' },
        value: '3105550199',
        redacted: false,
        inputType: 'tel',
      }),
      makeEvent('e_click_ok', 5000, 'click', {
        descriptor: {
          tag: 'button',
          text: 'Next',
          selector: '[data-testid="modal-next"]',
        },
        modifiers: [],
        button: 0,
      }),
      makeEvent('e_shot2', 5400, 'screenshot', {
        assetId: 'shot_step2',
        width: 1280,
        height: 800,
        trigger: 'interaction',
        ahash: 'ffffffff00000000', // 32-bit delta > 5 threshold
        domSnapshot: {
          ...step1Dom,
          activeModal: {
            selector: '#apply-dialog',
            heading: 'Step 2 of 3 — Resume',
            role: 'dialog',
          },
        },
      }),
    ];

    const full = await buildKeyframeIndex({
      session,
      events,
      assets,
      options: { includeDataUrls: true },
    });

    expect(full.totalKeyframes).toBe(3);
    expect(full.stalledActionCount).toBe(1);
    expect(full.errorKeyframeCount).toBe(1);

    const [kf0, kfStalled, kf2] = full.keyframes;
    expect(kf0?.reasons).toEqual(['initial', 'navigation']);
    expect(kf0?.assetId).toBe('shot_step1');

    // Stalled keyframe reuses shot_step1 + carries the suppressed post-click alert.
    expect(kfStalled?.reasons).toEqual(['stalled-action', 'error']);
    expect(kfStalled?.assetId).toBe('shot_step1');
    expect(kfStalled?.t).toBe(2600);
    expect(kfStalled?.visualDeltaBits).toBe(1);
    expect(kfStalled?.precedingActions.map((a) => a.eventId)).toContain(
      'e_click_stalled',
    );
    expect(kfStalled?.domSnapshot?.alerts[0]?.text).toBe(
      'Enter a required mobile phone number.',
    );
    expect(kfStalled?.dataUrl).toMatch(/^data:image\/jpeg;base64,/);

    // Second Next click advanced cleanly -> state-change, NOT stalled-action.
    expect(kf2?.reasons).toEqual(['state-change']);
    expect(kf2?.assetId).toBe('shot_step2');
    expect(kf2?.visualDeltaBits).toBe(32);

    // `onlyProblems: true` returns solely the 1 surgical stalled/error keyframe!
    const problemsOnly = compileKeyframeIndex({
      session,
      events,
      options: { onlyProblems: true },
    });
    expect(problemsOnly.totalKeyframes).toBe(1);
    expect(problemsOnly.keyframes[0]?.reasons).toContain('stalled-action');
  });

  it('flags stalled-action even when an inline validation alert shifts pixels above the ahash threshold on the same modal step', () => {
    const session = makeSession();
    const events: SessionEvent[] = [
      makeEvent('e_shot_before', 200, 'screenshot', {
        assetId: 'shot_before',
        width: 1280,
        height: 800,
        trigger: 'nav',
        ahash: '0000000000000000',
        domSnapshot: step1Dom,
      }),
      makeEvent('e_click_next', 800, 'click', {
        descriptor: {
          tag: 'button',
          text: 'Next',
          selector: '[data-testid="modal-next"]',
        },
        modifiers: [],
        button: 0,
      }),
      makeEvent('e_shot_alert', 1350, 'screenshot', {
        assetId: 'shot_alert',
        width: 1280,
        height: 800,
        trigger: 'interaction',
        // 8-bit shift caused by red validation banner pushing layout down
        ahash: '00000000000000ff',
        domSnapshot: stalledStep1Dom,
      }),
    ];

    const compiled = compileKeyframeIndex({ session, events });
    expect(compiled.stalledActionCount).toBe(1);
    expect(compiled.keyframes[1]?.reasons).toEqual(['stalled-action', 'error']);
    expect(compiled.keyframes[1]?.assetId).toBe('shot_alert');
  });

  it('correlates HTTP >= 400 errors, runtime errors, and trailing markers across buildBundle L0-L3', async () => {
    const built = new SessionBuilder({ name: 'Checkout 500 repro' })
      .nav('https://shop.example.com/cart', 'Cart')
      .screenshot('nav')
      .click('Place Order')
      .net('POST', 'https://shop.example.com/api/orders', {
        status: 502,
        resBody: '{"error":"bad_gateway"}',
      })
      .error('OrderSubmissionError: HTTP 502')
      .marker('order-failed')
      .build();

    for (const level of ['L0', 'L3'] as const) {
      const files = await buildBundle({ ...built, level });
      const kfFile = files.find((f) => f.path === 'keyframes.json');
      expect(kfFile?.text, `keyframes.json emitted at ${level}`).toBeTruthy();

      const parsed = JSON.parse(kfFile!.text!) as KeyframeIndex;
      expect(parsed.schemaVersion).toBe(1);
      expect(parsed.errorKeyframeCount).toBeGreaterThanOrEqual(1);

      const errKf = parsed.keyframes.find((k) => k.reasons.includes('error'))!;
      expect(errKf.anomalies.map((a) => a.kind)).toEqual(
        expect.arrayContaining(['http-error', 'error']),
      );
      expect(errKf.markers).toContain('order-failed');

      // At L0, screenshotPath points to an actual bundled screenshots/*.jpg file;
      // at L3 (manifest-only), screenshotPath is omitted so it never dangles.
      if (level === 'L0') {
        expect(errKf.screenshotPath).toMatch(/^screenshots\/\d{3}-\d{4}\.jpg$/);
        expect(files.some((f) => f.path === errKf.screenshotPath)).toBe(true);
      } else {
        expect(errKf.screenshotPath).toBeUndefined();
      }
    }
  });
});
