import { describe, expect, it } from 'vitest';
import { ReplayBuffer } from './buffer';
import type { RawEvent } from '../session/types';
const event = (at: number, text = 'hello'): RawEvent => ({ type: 'console', at, payload: { level: 'log', text } });
describe('ReplayBuffer', () => {
  it('expires quiet activity at save time and rebases a short session', () => {
    const b = new ReplayBuffer(); b.add(event(0), 0); b.add(event(120001), 120001);
    expect(b.snapshot('saved', 1, 120001).map(e => e.t)).toEqual([120000]);
    expect(b.snapshot('saved', 120001, 120001)[0]?.t).toBe(0);
    expect(b.snapshot('saved', 120002, 240002)).toEqual([]);
  });
  it('bounds count and bytes even for protected errors and huge individual events', () => {
    const b = new ReplayBuffer(300, 2);
    for (let i = 0; i < 10; i++) b.add(event(i), i);
    expect(b.snapshot('s', 0, 10)).toHaveLength(2);
    b.add(event(10, 'x'.repeat(500)), 10);
    expect(b.snapshot('s', 0, 10)).toHaveLength(2);
    expect(b.dropped).toBe(9);
  });
  it('copies payloads, rejects assets, and clears unsaved activity', () => {
    const b = new ReplayBuffer(); const raw = event(5); b.add(raw, 5);
    (raw.payload as {text: string}).text = 'changed';
    expect(b.snapshot('s', 0, 5)[0]?.payload).toMatchObject({text:'hello'});
    b.add({type:'screenshot',payload:{assetId:'secret',width:1,height:1,trigger:'manual'}}, 5);
    expect(b.snapshot('s',0,5)).toHaveLength(1);
    b.clear(); expect(b.snapshot('s',0,5)).toEqual([]);
  });
});
