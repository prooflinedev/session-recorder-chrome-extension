/**
 * Draw the Safari (macOS) app icon from design/logo.svg into
 * safari/App/Assets.xcassets/AppIcon.appiconset.
 * Run: node design/rasterize-app-icon.mjs   (uses the Playwright Chromium
 * installed for the E2E suite, like rasterize-logo.mjs).
 *
 * macOS icons are Apple's rounded square: an 824-point plate inset in 1024,
 * with a soft shadow; the mark sits on a light ground inside it.
 */
import { chromium } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const svg = readFileSync(path.join(root, 'design/logo.svg'), 'utf8');
const out = path.join(root, 'safari/App/Assets.xcassets/AppIcon.appiconset');
mkdirSync(out, { recursive: true });
writeFileSync(path.join(root, 'safari/App/Assets.xcassets/Contents.json'), JSON.stringify({ info: { author: 'xcode', version: 1 } }, null, 2) + '\n');

const slots = [
  [16, 1], [16, 2], [32, 1], [32, 2], [128, 1], [128, 2], [256, 1], [256, 2], [512, 1], [512, 2],
];

const html = (px) => {
  const mark = svg.replace('width="128" height="128"', `width="${Math.round(px * 0.6)}" height="${Math.round(px * 0.6)}"`);
  const inset = (px * 100) / 1024;
  const plate = px - inset * 2;
  return `<body style="margin:0;background:transparent">
  <div style="width:${px}px;height:${px}px;position:relative">
    <div style="position:absolute;left:${inset}px;top:${inset - (px * 10) / 1024}px;width:${plate}px;height:${plate}px;
      border-radius:${plate * 0.225}px;background:linear-gradient(135deg,#f7f8fb,#dde2ec);
      box-shadow:0 ${(px * 10) / 1024}px ${(px * 28) / 1024}px rgba(0,0,0,.3);
      display:flex;align-items:center;justify-content:center">${mark}</div>
  </div></body>`;
};

const browser = await chromium.launch({ channel: 'chromium' });
const page = await browser.newPage();
const images = [];
for (const [size, scale] of slots) {
  const px = size * scale;
  const name = `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`;
  await page.setViewportSize({ width: px, height: px });
  await page.setContent(html(px), { waitUntil: 'load' });
  await page.locator('body > div').screenshot({ path: path.join(out, name), omitBackground: true });
  images.push({ idiom: 'mac', scale: `${scale}x`, size: `${size}x${size}`, filename: name });
  console.log('wrote', name);
}
await browser.close();
writeFileSync(path.join(out, 'Contents.json'), JSON.stringify({ images, info: { author: 'xcode', version: 1 } }, null, 2) + '\n');
