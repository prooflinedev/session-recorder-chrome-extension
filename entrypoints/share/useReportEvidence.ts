import { useEffect, useReducer } from 'react';
import type { BuildBundleInput } from '@/lib/export/bundle';
import { applyLevel } from '@/lib/export/trimmer';
import type { VerbosityLevel } from '@/lib/session/types';
import type { SessionEvent } from '@/lib/session/types';

export interface EvidenceItem {
  id: string;
  time: number;
  label: string;
  image?: string;
  comments: string[];
}
interface State {
  items: EvidenceItem[];
  diagnostics: SessionEvent[];
  error: string;
}
type Action =
  | { type: 'loaded'; items: EvidenceItem[]; diagnostics: SessionEvent[] }
  | { type: 'error'; message: string };
const initial: State = { items: [], diagnostics: [], error: '' };
function reducer(state: State, action: Action): State {
  return action.type === 'loaded'
    ? { ...initial, items: action.items, diagnostics: action.diagnostics }
    : { ...state, error: action.message };
}
/** Owns the lifetime of local attachment URLs; no image leaves this browser. */
export function useReportEvidence(recording: Omit<BuildBundleInput, 'level'> | undefined, level: VerbosityLevel) {
  const [state, dispatch] = useReducer(reducer, initial);
  useEffect(() => {
    let active = true;
    const urls: string[] = [];
    if (!recording) return;
    void Promise.resolve().then(() => {
        if (!active) return;
        const { assets } = recording;
        const events = recording.selection ? applyLevel(recording.events, level, {
          assetsById: new Map(assets.map(({ blob: _blob, ...meta }) => [meta.id, meta])),
          settings: recording.session.settings,
        }) : recording.events;
        const images = new Map(
          assets
            .filter((a) => a.mime.startsWith('image/'))
            .map((a) => {
              const url = URL.createObjectURL(a.blob);
              urls.push(url);
              return [a.id, url];
            }),
        );
        const items: EvidenceItem[] = [];
        for (const event of events) {
          if (event.type === 'annotation') {
            items.push({
              id: event.id,
              time: event.t,
              label: 'Annotation',
              image: images.get(event.payload.screenshotAssetId ?? ''),
              comments: event.payload.shapes.flatMap((s) => (s.text ? [s.text] : [])),
            });
          } else if (event.type === 'screenshot') {
            items.push({
              id: event.id,
              time: event.t,
              label: 'Screenshot',
              image: images.get(event.payload.assetId),
              comments: [],
            });
          } else if (event.type === 'note') {
            items.push({
              id: event.id,
              time: event.t,
              label: 'Note',
              comments: [event.payload.text],
            });
          }
        }
        dispatch({
          type: 'loaded',
          items,
          diagnostics: events.filter((e) =>
            ['error', 'console', 'net-request'].includes(e.type),
          ),
        });
      })
      .catch((error) => {
        if (active)
          dispatch({
            type: 'error',
            message:
              error instanceof Error ? error.message : 'Could not load evidence.',
          });
      });
    return () => {
      active = false;
      urls.forEach((url) => URL.revokeObjectURL(url));
    };
  }, [recording, level]);
  return state;
}
