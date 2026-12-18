/**
 * Screenshot masking: blur secret and personal fields, and opted-out regions,
 * before a screenshot is stored.
 *
 * Two halves:
 *  - `collectMaskRegions` runs in the page's content script (top frame). It
 *    finds visible secret and personal-data inputs (`isPrivateInput`: password,
 *    token, email, phone, username, name, address, birthday) and
 *    `[data-sr-redact]` regions, and reports their viewport rectangles in CSS
 *    pixels.
 *  - `scaleMaskRects` / `paintMasks` / `maskJpeg` run in the background. They map
 *    those rectangles onto the captured image and blur them before the image is
 *    hashed or stored, so the original text never reaches IndexedDB, exports or
 *    uploads.
 *
 * The blur is deliberately coarse: each region is averaged into cells of
 * `BLUR_CELL_CSS` CSS pixels (wider than a line of ordinary text) and the cell
 * colours are blended smoothly. Text becomes unreadable, but the shape of the
 * page (where a field is, roughly how long its content is) stays visible. That
 * is the point of a blur over a solid box: reviewers keep the layout.
 *
 * Only form fields and opted-in regions are covered. Personal data written in
 * ordinary page text (a name in a heading, an email in a table) is not
 * detected; pages mark those with `data-sr-redact`.
 *
 * Masking is best-effort: a page with no content script (for example a Chrome
 * error page) yields no regions and the screenshot is kept as before.
 */

import { isPrivateInput } from '@/lib/dom/descriptor';

/** A rectangle in CSS pixels (snapshot) or image pixels (after scaling). */
export interface MaskRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** What the page reports just before a capture. */
export interface MaskSnapshot {
  /** Layout viewport size in CSS pixels (`innerWidth` x `innerHeight`). */
  viewport: { w: number; h: number };
  /** Regions to blur, in viewport CSS pixels, already clipped. */
  rects: MaskRect[];
}

/** Elements whose whole box is masked, matching the selection opt-out. */
export const REDACT_REGION_SELECTOR = '[data-sr-redact]';

/** Upper bound on reported regions, so a huge form can't flood a message. */
export const MAX_MASK_RECTS = 200;

/** CSS pixels added around each region to cover focus rings and borders. */
const MASK_PAD = 2;

/**
 * Blur cell size in CSS pixels. Larger than the x-height and stroke width of
 * ordinary text (12 to 24 px fonts), so a cell always averages several glyphs.
 */
export const BLUR_CELL_CSS = 20;

/** Smallest cell in image pixels, for heavily downscaled shots. */
const MIN_BLUR_CELL_PX = 6;

function clipToViewport(
  r: { left: number; top: number; right: number; bottom: number },
  vw: number,
  vh: number,
): MaskRect | null {
  const left = Math.max(0, r.left - MASK_PAD);
  const top = Math.max(0, r.top - MASK_PAD);
  const right = Math.min(vw, r.right + MASK_PAD);
  const bottom = Math.min(vh, r.bottom + MASK_PAD);
  if (right <= left || bottom <= top) return null;
  return { x: left, y: top, w: right - left, h: bottom - top };
}

/**
 * Find the visible regions to mask in `doc`. Secret and personal
 * `<input>`/`<textarea>` fields and every `[data-sr-redact]` element are
 * reported; hidden inputs and zero-size or off-screen boxes are skipped.
 */
export function collectMaskRegions(
  doc: Document = document,
  win: Window = window,
): MaskSnapshot {
  const vw = win.innerWidth;
  const vh = win.innerHeight;
  const rects: MaskRect[] = [];
  const candidates = doc.querySelectorAll(
    `input, textarea, ${REDACT_REGION_SELECTOR}`,
  );
  for (const el of Array.from(candidates)) {
    if (rects.length >= MAX_MASK_RECTS) break;
    const isRegion = el.matches(REDACT_REGION_SELECTOR);
    if (!isRegion) {
      if ((el.getAttribute('type') ?? '').toLowerCase() === 'hidden') continue;
      // A field inside a redacted region is already covered by the region.
      if (el.closest(REDACT_REGION_SELECTOR)) continue;
      if (!isPrivateInput(el)) continue;
    }
    const box = el.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) continue;
    const clipped = clipToViewport(box, vw, vh);
    if (clipped) rects.push(clipped);
  }
  return { viewport: { w: vw, h: vh }, rects };
}

/**
 * Map snapshot rectangles (viewport CSS px) onto an image of `imgW` x `imgH`.
 * Edges round outward so a fractional scale never leaves a sliver of the field
 * visible. Returns `[]` for a missing or malformed snapshot.
 */
export function scaleMaskRects(
  snapshot: MaskSnapshot | null | undefined,
  imgW: number,
  imgH: number,
): MaskRect[] {
  if (!snapshot || !Array.isArray(snapshot.rects)) return [];
  const { w: vw, h: vh } = snapshot.viewport ?? { w: 0, h: 0 };
  if (!(vw > 0 && vh > 0 && imgW > 0 && imgH > 0)) return [];
  const sx = imgW / vw;
  const sy = imgH / vh;
  const out: MaskRect[] = [];
  for (const r of snapshot.rects.slice(0, MAX_MASK_RECTS)) {
    if (![r?.x, r?.y, r?.w, r?.h].every(Number.isFinite)) continue;
    if (r.w <= 0 || r.h <= 0) continue;
    const left = Math.max(0, Math.floor(r.x * sx));
    const top = Math.max(0, Math.floor(r.y * sy));
    const right = Math.min(imgW, Math.ceil((r.x + r.w) * sx));
    const bottom = Math.min(imgH, Math.ceil((r.y + r.h) * sy));
    if (right <= left || bottom <= top) continue;
    out.push({ x: left, y: top, w: right - left, h: bottom - top });
  }
  return out;
}

/** Blur cell size in image pixels for an image of width `imgW`. */
export function blurCellPx(
  snapshot: MaskSnapshot | null | undefined,
  imgW: number,
): number {
  const vw = snapshot?.viewport?.w ?? 0;
  const scale = vw > 0 && imgW > 0 ? imgW / vw : 1;
  return Math.max(MIN_BLUR_CELL_PX, Math.round(BLUR_CELL_CSS * scale));
}

/**
 * Blur an RGBA pixel buffer of `w` x `h` in place. The area is averaged into
 * `cell` x `cell` blocks and each pixel is then set to a bilinear blend of the
 * nearest block averages, which reads as a heavy, smooth blur. Every output
 * pixel depends only on block averages, so no stroke of the original text
 * survives. Alpha is set opaque.
 */
export function blurPixels(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  cell: number,
): void {
  if (w <= 0 || h <= 0) return;
  const size = Math.max(1, Math.floor(cell));
  const cols = Math.ceil(w / size);
  const rows = Math.ceil(h / size);
  // Typed arrays never hold undefined; `px` keeps strict index checks quiet.
  const px = (arr: ArrayLike<number>, i: number): number => arr[i] ?? 0;
  const sums = new Float64Array(cols * rows * 3);
  const count = new Float64Array(cols * rows);
  for (let y = 0; y < h; y++) {
    const cy = Math.floor(y / size);
    for (let x = 0; x < w; x++) {
      const c = cy * cols + Math.floor(x / size);
      const i = (y * w + x) * 4;
      for (let k = 0; k < 3; k++) sums[c * 3 + k] = px(sums, c * 3 + k) + px(data, i + k);
      count[c] = px(count, c) + 1;
    }
  }
  const avg = sums.map((v, j) => v / (px(count, Math.floor(j / 3)) || 1));
  // Blend between block centres; pixels past the outer centres take the edge
  // block's colour.
  const axis = (p: number, n: number): [number, number, number] => {
    const t = (p + 0.5) / size - 0.5;
    const a = Math.min(n - 1, Math.max(0, Math.floor(t)));
    const b = Math.min(n - 1, a + 1);
    const f = Math.min(1, Math.max(0, t - a));
    return [a, b, f];
  };
  for (let y = 0; y < h; y++) {
    const [r0, r1, fy] = axis(y, rows);
    for (let x = 0; x < w; x++) {
      const [c0, c1, fx] = axis(x, cols);
      const i = (y * w + x) * 4;
      for (let k = 0; k < 3; k++) {
        const top =
          px(avg, (r0 * cols + c0) * 3 + k) * (1 - fx) + px(avg, (r0 * cols + c1) * 3 + k) * fx;
        const bottom =
          px(avg, (r1 * cols + c0) * 3 + k) * (1 - fx) + px(avg, (r1 * cols + c1) * 3 + k) * fx;
        data[i + k] = Math.round(top * (1 - fy) + bottom * fy);
      }
      data[i + 3] = 255;
    }
  }
}

/** Pixel data as `getImageData` returns it. */
export interface MaskPixels {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

/** The part of a 2D context `paintMasks` uses (eases testing). */
export interface MaskPaintTarget {
  getImageData(x: number, y: number, w: number, h: number): MaskPixels;
  putImageData(pixels: MaskPixels, x: number, y: number): void;
}

/** Blur every image-pixel rectangle using cells of `cell` image pixels. */
export function paintMasks(
  ctx: MaskPaintTarget,
  rects: MaskRect[],
  cell: number,
): void {
  for (const r of rects) {
    const pixels = ctx.getImageData(r.x, r.y, r.w, r.h);
    blurPixels(pixels.data, pixels.width, pixels.height, cell);
    ctx.putImageData(pixels, r.x, r.y);
  }
}

/**
 * Blur the masked regions of a JPEG blob at its own size and re-encode it. Returns the input
 * unchanged when there is nothing to mask. Runs where `createImageBitmap` and
 * `OffscreenCanvas` exist (the background service worker).
 */
export async function maskJpeg(
  blob: Blob,
  snapshot: MaskSnapshot | null | undefined,
  quality: number,
): Promise<Blob> {
  if (!snapshot || snapshot.rects.length === 0) return blob;
  const bitmap = await createImageBitmap(blob);
  try {
    const rects = scaleMaskRects(snapshot, bitmap.width, bitmap.height);
    if (rects.length === 0) return blob;
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) return blob;
    ctx.drawImage(bitmap, 0, 0);
    paintMasks(
      ctx as unknown as MaskPaintTarget,
      rects,
      blurCellPx(snapshot, bitmap.width),
    );
    return await canvas.convertToBlob({
      type: 'image/jpeg',
      quality: Math.min(1, Math.max(0, quality)),
    });
  } finally {
    bitmap.close();
  }
}
