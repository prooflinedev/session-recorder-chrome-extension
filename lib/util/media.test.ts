import { describe, expect, it } from 'vitest';
import { mediaExtension } from './media';

describe('mediaExtension', () => {
  it('names recordings by their container', () => {
    expect(mediaExtension('audio/webm;codecs=opus')).toBe('webm');
    expect(mediaExtension('video/webm')).toBe('webm');
    expect(mediaExtension('audio/mp4')).toBe('m4a');
    expect(mediaExtension('video/mp4;codecs=avc1')).toBe('mp4');
    expect(mediaExtension('audio/ogg')).toBe('ogg');
    expect(mediaExtension(undefined)).toBe('webm');
  });
});
