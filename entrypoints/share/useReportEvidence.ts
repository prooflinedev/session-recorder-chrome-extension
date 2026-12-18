import { useEffect, useMemo, useState } from 'react';
import type { BuildBundleInput } from '@/lib/export/bundle';
import { applyLevel } from '@/lib/export/trimmer';
import type { SessionEvent, VerbosityLevel } from '@/lib/session/types';

type Recording = Omit<BuildBundleInput, 'level'>;

export interface EvidenceItem {
  id: string;
  time: number;
  label: string;
  image?: string;
  comments: string[];
}

interface ImageState {
  recording: Recording;
  urls: Map<string, string>;
  error?: string;
}

/** Keep image URLs for the life of a recording preview, across detail changes. */
export function useReportEvidence(recording: Recording | undefined, level: VerbosityLevel) {
  const [images, setImages] = useState<ImageState>();
  const selectedLevel = recording?.selection ? level : undefined;

  useEffect(() => {
    if (!recording) return;
    const urls = new Map<string, string>();
    try {
      for (const asset of recording.assets) {
        if (asset.mime.startsWith('image/')) urls.set(asset.id, URL.createObjectURL(asset.blob));
      }
      setImages({ recording, urls });
    } catch (error) {
      setImages({ recording, urls, error: error instanceof Error ? error.message : 'Could not load evidence.' });
    }
    return () => { for (const url of urls.values()) URL.revokeObjectURL(url); };
  }, [recording]);

  const events = useMemo(() => {
    if (!recording) return [];
    if (!selectedLevel) return recording.events;
    return applyLevel(recording.events, selectedLevel, {
      assetsById: new Map(recording.assets.map(({ blob: _blob, ...meta }) => [meta.id, meta])),
      settings: recording.session.settings,
    });
  }, [recording, selectedLevel]);

  return useMemo(() => {
    const currentImages = images?.recording === recording ? images : undefined;
    const items: EvidenceItem[] = [];
    const diagnostics: SessionEvent[] = [];
    for (const event of events) {
      const entry = { id: event.id, time: event.t };
      switch (event.type) {
        case 'annotation':
          items.push({
            ...entry,
            label: 'Annotation',
            image: currentImages?.urls.get(event.payload.screenshotAssetId ?? ''),
            comments: event.payload.shapes.flatMap((shape) => shape.text ? [shape.text] : []),
          });
          break;
        case 'screenshot':
          items.push({
            ...entry,
            label: 'Screenshot',
            image: currentImages?.urls.get(event.payload.assetId),
            comments: [],
          });
          break;
        case 'marker':
          if (selectedLevel) items.push({ ...entry, label: 'Marker', comments: [event.payload.name] });
          break;
        case 'note':
          items.push({ ...entry, label: 'Note', comments: [event.payload.text] });
          break;
        case 'error':
        case 'console':
        case 'net-request':
          diagnostics.push(event);
          break;
      }
    }
    return { items, diagnostics, error: currentImages?.error ?? '' };
  }, [events, images, recording, selectedLevel]);
}
