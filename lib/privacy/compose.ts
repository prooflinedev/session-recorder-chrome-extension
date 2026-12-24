// Takes a real tab picture between two region reports and covers every private
// area before the picture leaves this function. Runs in the service worker
// (screenshots) and in the offscreen document (tab video stream).
import { PICTURE_LAG_MS, planMaskedFrame, type MaskPlan, type RegionHistory, type RegionReport } from './mask-plan';

/** Longest side of a stored frame, in pixels. */
const MAX_SIDE = 1920;

export type MaskedFrameInput = {
  regions: () => Promise<RegionReport | undefined>;
  /** Earlier reports of this tab. The picture can lag behind the page, so they are covered too. */
  history: RegionHistory;
  picture: () => Promise<ImageBitmap | undefined>;
  /** Set when manual masks exist: they only apply to this page. */
  expectedDocumentKey?: () => Promise<string | undefined>;
  /** Checked after the picture: false when the picture may show something else. */
  stillValid?: () => Promise<boolean>;
  quality: number;
};

function toBase64(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

async function encode(canvas: OffscreenCanvas | HTMLCanvasElement, quality: number): Promise<string> {
  // In a page, encode at once: Chrome delays convertToBlob by about a second
  // in a page that is not visible, such as the offscreen document.
  if ('toDataURL' in canvas) return canvas.toDataURL('image/jpeg', quality / 100).split(',')[1]!;
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: quality / 100 });
  return toBase64(new Uint8Array(await blob.arrayBuffer()));
}

let blackFrame: Promise<string> | undefined;
/** Opaque frame used whenever a safe picture is unavailable. */
export function opaqueFrame(): Promise<string> {
  blackFrame ??= (async () => {
    const canvas = new OffscreenCanvas(960, 540);
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    return encode(canvas, 80);
  })();
  return blackFrame;
}

export type MaskedFrame = { data: string; masked: boolean; reason?: string };

/** An opaque frame, with the reason the picture was not used. */
export async function hiddenFrame(reason: string): Promise<MaskedFrame> {
  return { data: await opaqueFrame(), masked: false, reason };
}

/** Publishes a picture as its plan says: the cut and covered picture, or an opaque frame. */
export async function render(
  picture: CanvasImageSource,
  plan: MaskPlan,
  quality: number,
): Promise<MaskedFrame> {
  if (plan.kind === 'black') return hiddenFrame(plan.reason);
  const { crop } = plan;
  const scale = Math.min(1, MAX_SIDE / Math.max(crop.width, crop.height));
  const width = Math.max(1, Math.round(crop.width * scale));
  const height = Math.max(1, Math.round(crop.height * scale));
  // The service worker has no document; pages use a canvas they can encode at once.
  const canvas =
    typeof document === 'undefined'
      ? new OffscreenCanvas(width, height)
      : Object.assign(document.createElement('canvas'), { width, height });
  paint(canvas.getContext('2d') as Context, picture, plan);
  return { data: await encode(canvas, quality), masked: true };
}

type Context = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

/**
 * Fills a canvas with the picture as its plan says: the cut picture, fitted
 * and centred, with every private area covered. Without a mask plan the whole
 * canvas is opaque.
 */
export function paint(ctx: Context, picture?: CanvasImageSource, plan?: MaskPlan): void {
  const { width, height } = ctx.canvas;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, width, height);
  if (!picture || plan?.kind !== 'mask') return;
  const { crop } = plan;
  let x = width / crop.width, y = height / crop.height;
  // A video has even sides: a picture that only misses them by a pixel would leave a thin black line at the edge.
  if (Math.abs(width - crop.width * y) >= 2 && Math.abs(height - crop.height * x) >= 2) x = y = Math.min(x, y);
  ctx.save();
  ctx.setTransform(x, 0, 0, y, (width - crop.width * x) / 2, (height - crop.height * y) / 2);
  ctx.beginPath();
  ctx.rect(0, 0, crop.width, crop.height);
  ctx.clip();
  ctx.drawImage(picture, -crop.x, -crop.y);
  for (const r of plan.rects) ctx.fillRect(r.x, r.y, r.width, r.height);
  ctx.restore();
}

/** Returns a base64 JPEG: the masked screenshot, or an opaque frame. */
export async function maskedFrame(input: MaskedFrameInput): Promise<MaskedFrame> {
  let picture: ImageBitmap | undefined;
  const measure = async () => {
    const report = await input.regions();
    if (!report) input.history.clear();
    return report;
  };
  try {
    let before = await measure();
    if (!before) return hiddenFrame('Page did not report private regions');
    let earlier = input.history.settled(before, Date.now());
    if (!earlier) {
      // Nothing recent to compare with, or the page is changing: let the
      // picture catch up with this report, so only a short moment has to be covered.
      earlier = [before];
      input.history.add(before, Date.now());
      await new Promise((resolve) => setTimeout(resolve, PICTURE_LAG_MS));
      before = await measure();
      if (!before) return hiddenFrame('Page did not report private regions');
    }
    picture = await input.picture();
    if (!picture) return hiddenFrame('Recorded tab not visible');
    const after = await measure();
    if (after) input.history.add(after, Date.now());
    if (input.stillValid && !(await input.stillValid())) return hiddenFrame('Recorded tab not visible');
    const plan = planMaskedFrame({
      earlier,
      before,
      after,
      image: { width: picture.width, height: picture.height },
      expectedDocumentKey: await input.expectedDocumentKey?.(),
    });
    return await render(picture, plan, input.quality);
  } catch {
    return hiddenFrame('Capture error');
  } finally {
    picture?.close();
  }
}
