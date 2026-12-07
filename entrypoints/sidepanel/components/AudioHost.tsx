import React from 'react';
import { capabilities } from '@/lib/platform';

/**
 * Where the browser has no offscreen documents (Safari), the recorder window
 * hosts the offscreen page (microphone recording, live transcription, audio
 * decoding) in an invisible frame. The microphone prompt appears over this
 * window, and narration stops if the window is closed. With `decodeOnly`
 * (the share page) it only decodes audio for transcription.
 */
export function AudioHost({ decodeOnly = false }: { decodeOnly?: boolean } = {}): React.JSX.Element | null {
  if (capabilities.offscreen()) return null;
  return (
    <iframe
      src={chrome.runtime.getURL(decodeOnly ? 'offscreen.html?role=decode' : 'offscreen.html')}
      allow="microphone"
      title="Audio recorder"
      aria-hidden="true"
      tabIndex={-1}
      style={{ position: 'absolute', width: 0, height: 0, border: 0, opacity: 0, pointerEvents: 'none' }}
    />
  );
}
