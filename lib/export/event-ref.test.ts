import { describe, expect, it } from 'vitest';

import { newId } from '@/lib/util/ids';
import {
  MIN_REF_LENGTH,
  assignEventRefs,
  idBody,
  refsInLine,
  resolveEventRef,
} from './event-ref';

describe('assignEventRefs', () => {
  it('gives real ids a short, unique prefix of their random part', () => {
    const ids = Array.from({ length: 500 }, () => newId('evt'));
    const refs = assignEventRefs(ids);

    expect(refs.size).toBe(ids.length);
    expect(new Set(refs.values()).size).toBe(ids.length);
    for (const id of ids) {
      const ref = refs.get(id)!;
      expect(ref.length).toBeGreaterThanOrEqual(MIN_REF_LENGTH);
      expect(idBody(id).startsWith(ref)).toBe(true);
      // Every ref names exactly its own event.
      expect(resolveEventRef(ref, ids)).toEqual({
        status: 'resolved',
        ref,
        candidates: [id],
      });
    }
  });

  it('lengthens a ref past the minimum only as far as needed', () => {
    const refs = assignEventRefs(['evt_abcdefgh1', 'evt_abcdefgh2', 'evt_zzzzzzzzz']);
    expect(refs.get('evt_abcdefgh1')).toBe('abcdefgh1');
    expect(refs.get('evt_abcdefgh2')).toBe('abcdefgh2');
    expect(refs.get('evt_zzzzzzzzz')).toBe('zzzzzz');
  });

  it('falls back to the full id when no prefix can be unique', () => {
    // `1` is a prefix of `10`, so `1` alone would also match `evt_10`.
    const refs = assignEventRefs(['evt_1', 'evt_10', 'evt_2']);
    expect(refs.get('evt_1')).toBe('evt_1');
    expect(refs.get('evt_10')).toBe('10');
    expect(refs.get('evt_2')).toBe('2');
  });

  it('keeps nanoid bodies that contain an underscore intact', () => {
    expect(idBody('evt_ab_cdEFgh')).toBe('ab_cdEFgh');
    expect(assignEventRefs(['evt_ab_cdEFgh']).get('evt_ab_cdEFgh')).toBe('ab_cdE');
  });

  it('assigns the same ref to an event whatever subset is exported', () => {
    const recording = Array.from({ length: 50 }, () => newId('evt'));
    const all = assignEventRefs(recording);
    const subset = assignEventRefs([...recording, ...recording.slice(0, 10)]);
    for (const id of recording) expect(subset.get(id)).toBe(all.get(id));
  });
});

describe('resolveEventRef', () => {
  const exported = ['evt_Abc123xyz', 'evt_Abc999xyz', 'evt_Qrs456uvw'];
  const recording = [...exported, 'evt_Trm777aaa'];

  it('accepts a cited ref with or without its caret, or a full id', () => {
    expect(resolveEventRef('^Qrs456', exported).candidates).toEqual(['evt_Qrs456uvw']);
    expect(resolveEventRef('Qrs456', exported).status).toBe('resolved');
    expect(resolveEventRef('evt_Abc123xyz', exported)).toEqual({
      status: 'resolved',
      ref: 'evt_Abc123xyz',
      candidates: ['evt_Abc123xyz'],
    });
  });

  it('reports every candidate for an ambiguous ref instead of picking one', () => {
    expect(resolveEventRef('^Abc', exported)).toEqual({
      status: 'ambiguous',
      ref: 'Abc',
      candidates: ['evt_Abc123xyz', 'evt_Abc999xyz'],
    });
  });

  it('separates "trimmed out of this export" from "never recorded"', () => {
    // With the recording's ids, a ref for a dropped event is identified...
    expect(resolveEventRef('^Trm777', exported, recording)).toEqual({
      status: 'trimmed-away',
      ref: 'Trm777',
      candidates: ['evt_Trm777aaa'],
    });
    // ...and without them it is honestly missing from this export.
    expect(resolveEventRef('^Trm777', exported).status).toBe('missing');
    expect(resolveEventRef('^Nope00', exported, recording)).toEqual({
      status: 'missing',
      ref: 'Nope00',
      candidates: [],
    });
    expect(resolveEventRef('^', exported).status).toBe('missing');
  });
});

describe('refsInLine', () => {
  it('reads only the refs that end a line', () => {
    expect(refsInLine('[00:03] CLICK "Save" (button) ^V1StGX')).toEqual(['V1StGX']);
    expect(refsInLine('> 🎙️ [00:04] so ^up we go _(00:04–00:09 · 5s)_ ^aaaaaa ^bbbbbb')).toEqual([
      'aaaaaa',
      'bbbbbb',
    ]);
    expect(refsInLine('[00:03] INPUT "x^y" into (input)')).toEqual([]);
  });
});
