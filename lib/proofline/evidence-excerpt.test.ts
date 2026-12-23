import { describe, expect, it } from 'vitest';
import { SessionBuilder } from '@/lib/fixtures/session-builder';
import { summaryEvidence } from '@/lib/sharing/summary';
import { managedEvidence, recordedEvidence } from './ai';

const MARKER = '\n[...excerpt omitted...]\n';
const NOTES = 'NOTES AND NARRATION — reporter context\n\n';
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
const report = ({ annotations = '', notes = '', timeline = '', diagnostics = '' }) => [
  'ANNOTATIONS — primary reported concerns', annotations, NOTES + notes,
  'INTERACTION TIMELINE — reproduction context', timeline,
  'BACKGROUND DIAGNOSTICS — include only if related to the reported concern', diagnostics,
].join('\n\n');
const transcript = (notes: string) => recordedEvidence(report({ notes })).transcript!;
const recorded = (builder: SessionBuilder) => {
  const { session, events } = builder.build();
  return summaryEvidence(session, events, []);
};

describe('managed evidence keeps both ends', () => {
  it.each([
    ['Korean', '달력 항목입니다. '.repeat(600)],
    ['ASCII', 'x'.repeat(12_100)],
  ])('of notes around a long %s note', (_name, middle) => {
    const text = recorded(new SessionBuilder().note('First note').note(middle).note('Last note'));
    const sent = recordedEvidence(text);
    expect(sent.transcript).toContain('First note');
    expect(sent.transcript).toContain('Last note');
  });

  it('of a timeline around a long entry', () => {
    const sent = recordedEvidence(recorded(
      new SessionBuilder().click('First').input('note', 'x'.repeat(14_100)).click('Last'),
    ));
    expect(sent.page_text).toContain('CLICK "First"');
    expect(sent.page_text).toContain('CLICK "Last"');
  });

  it.each(['a', '달', '🛒', '"\\\n\u0000'])('within the byte budget for %j', (unit) => {
    const sent = transcript(unit.repeat(12_000) + 'end');
    expect(bytes(sent)).toBeLessThanOrEqual(12_000);
    expect(bytes(sent)).toBeGreaterThan(12_000 - 2 * bytes(unit));
    expect(sent.startsWith(NOTES + unit) && sent.endsWith(unit + 'end')).toBe(true);
    expect(new TextDecoder().decode(new TextEncoder().encode(sent))).toBe(sent);
  });

  // 12,000 bytes less two quotes and the 27-byte marker: 5,986 before it, 5,985 after.
  it.each([[4, '🛒'], [3, '']])('with %i bytes left at each cut for an emoji', (room, kept) => {
    const first = 'a'.repeat(5_986 - room - (bytes(NOTES) - 2));
    const last = 'z'.repeat(5_985 - room);
    expect(transcript(`${first}🛒${'-'.repeat(9_000)}🛒${last}`))
      .toBe(NOTES + first + kept + MARKER + kept + last);
  });

  // Up to a section of exactly 12,000 serialized bytes.
  it.each([
    5, 11_999 - bytes(NOTES), 12_000 - bytes(NOTES),
  ])('and leaves a fitting %i-character note alone', (length) => {
    expect(transcript('a'.repeat(length))).toBe(NOTES + 'a'.repeat(length));
  });
});

describe('shortened section names', () => {
  const long = 'x'.repeat(25_000);
  it.each([
    [[], report({ notes: `Quoted${MARKER}text` })],
    [['notes'], report({ notes: long })],
    [['report'], long],
    [
      ['annotations', 'notes', 'timeline', 'diagnostics'],
      report({ annotations: long, notes: long, timeline: long, diagnostics: long }),
    ],
  ])('are %j', (shortened, text) => {
    expect(managedEvidence(text)).toEqual({ input: recordedEvidence(text), shortened });
  });

  it('are only notes for a note that both steps cut', () => {
    const text = recorded(
      new SessionBuilder().note('First note').note('x'.repeat(20_000)).note('Last note'),
    );
    expect(text).toContain(MARKER);
    expect(managedEvidence(text).shortened).toEqual(['notes']);
    // Two parts: exactly one marker, with the first note before it and the last after.
    expect(recordedEvidence(text).transcript!.split(MARKER.trim())).toEqual([
      expect.stringContaining('First note'), expect.stringContaining('Last note'),
    ]);
  });
});
