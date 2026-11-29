import type { AssetKind, SessionEvent } from '@/lib/session/types';

/** Rewrite asset references on a caller-owned event. A screenshot with no
 * resolved asset cannot be represented by the stored screenshot event type.
 */
export function rewriteEventAssetReferences(
  event: SessionEvent,
  resolve: (id: string, kind: AssetKind) => string | undefined,
): boolean {
  const map = (id: string | undefined, kind: AssetKind) => id === undefined ? undefined : resolve(id, kind);
  switch (event.type) {
    case 'screenshot': {
      const id = map(event.payload.assetId, 'screenshot');
      if (id === undefined) return false;
      event.payload.assetId = id;
      break;
    }
    case 'annotation':
      event.payload.screenshotAssetId = map(event.payload.screenshotAssetId, 'screenshot');
      break;
    case 'voice-segment':
      event.payload.assetId = map(event.payload.assetId, 'audio');
      break;
    case 'video-segment':
      event.payload.assetId = map(event.payload.assetId, 'video');
      break;
    case 'file-captured':
    case 'file-attached': {
      const id = event.payload.assetId;
      event.payload.assetId = map(id, 'file');
      if (id !== undefined && event.payload.assetId === undefined) event.payload.metadataOnly = true;
      break;
    }
    case 'net-request':
      for (const body of [event.payload.requestBody, event.payload.responseBody]) {
        if (body?.assetId !== undefined) body.assetId = map(body.assetId, 'net-body');
      }
      break;
  }
  return true;
}
