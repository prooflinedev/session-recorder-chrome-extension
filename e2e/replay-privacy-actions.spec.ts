import { spawnSync } from 'node:child_process';
import { unzipSync } from 'fflate';
import type { Page } from '@playwright/test';
import { test, expect, dispatch, extUrl, tabIdForUrl } from './support';

const cases = ['scroll', 'error banner', 'payment dialog', 'resize and zoom',
  'expanded address', 'linked tab', 'late manual mask'] as const;

async function videoBytes(report: Page) {
  const video = report.locator('video');
  await expect(video).toHaveAttribute('src', /^blob:/);
  const bytes = Buffer.from(await video.evaluate(async v =>
    Array.from(new Uint8Array(await (await fetch(v.getAttribute('src')!)).arrayBuffer()))));
  await report.evaluate(() => {
    chrome.downloads.download = async options => {
      const data = await (await fetch(options.url)).arrayBuffer();
      document.body.dataset.zip = JSON.stringify(Array.from(new Uint8Array(data)));
      return 1;
    };
  });
  await report.locator('#download').click();
  await report.waitForFunction(() => !!document.body.dataset.zip);
  const zip = unzipSync(Uint8Array.from(await report.evaluate(() => JSON.parse(document.body.dataset.zip!))));
  const clips = Object.keys(zip).filter(key => /\.(webm|mp4)$/i.test(key));
  expect(clips).toHaveLength(1);
  expect(Buffer.from(zip[clips[0]!]!).equals(bytes), 'ZIP must contain the exact report video').toBe(true);
  return bytes;
}

// linkedApproved: tabs opened from the recorded tab are followed automatically.
function checkFrames(bytes: Buffer, late: boolean, linkedApproved = false) {
  const stride = 160 * 90 * 3;
  const decode = spawnSync('ffmpeg', ['-loglevel','error','-i','pipe:0','-vf','scale=160:90',
    '-fps_mode','passthrough','-pix_fmt','rgb24','-f','rawvideo','pipe:1'],
    {input:bytes,maxBuffer:64*1024*1024});
  expect(decode.status, decode.stderr?.toString() || String(decode.error)).toBe(0);
  expect(decode.stdout.length % stride).toBe(0);
  let before = 0, after = 0, initiallyVisible = false, reachedAfter = false;
  for (let offset = 0; offset < decode.stdout.length; offset += stride) {
    let green = 0, cyan = 0, magenta = 0, yellow = 0;
    for (let i = offset; i < offset + stride; i += 3) {
      const r = decode.stdout[i]!, g = decode.stdout[i+1]!, b = decode.stdout[i+2]!;
      if (g > 160 && r < 80 && b < 80) green++;
      if (g > 160 && b > 160 && r < 80) cyan++;
      if (r > 155 && b > 155 && g < 90) magenta++;
      if (r > 160 && g > 160 && b < 80) yellow++;
    }
    if (!linkedApproved) expect(yellow, 'Unapproved tab appeared in frame '+offset/stride).toBe(0);
    if (green > 60) before++;
    if (cyan > 60) { after++; reachedAfter = true; }
    if (late && !reachedAfter && green > 60 && magenta > 30) initiallyVisible = true;
    if (!late || reachedAfter) expect(magenta, 'Private pixels in frame '+offset/stride).toBe(0);
  }
  expect(before, 'Missing public marker before action').toBeGreaterThan(0);
  expect(after, 'Missing public marker after action').toBeGreaterThan(0);
  if (late) expect(initiallyVisible, 'Earlier footage should preserve the initial state').toBe(true);
}

for (const scenario of cases) {
  test('replay privacy during ' + scenario, async ({context, background, extensionId}) => {
    const manual = scenario === 'expanded address' || scenario === 'late manual mask';
    const origin = 'http://localhost:5319';
    const card = '<input name="payment_card" value="Test card">';
    await context.route('**/privacy-action-*', route => {
      const linked = route.request().url().endsWith('linked');
      return route.fulfill({contentType:'text/html',body:
        '<style>body{margin:0;height:200vh;background:white}header{position:sticky;top:0;height:70px;background:'+
        (linked?'yellow':'lime')+'}article{margin:140px 30px 0}input,section{box-sizing:border-box;width:220px;height:90px;background:magenta;border:0;display:block}</style>'+
        '<header></header><button>Continue checkout</button><article>'+
        (manual?'<section>Example address</section>':scenario==='payment dialog'?'':card)+'</article>'});
    });
    const page = await context.newPage();
    await page.goto(origin+'/privacy-action-first');
    const tabId = await tabIdForUrl(background,page.url());
    const panel = await context.newPage();
    await panel.goto(extUrl(extensionId,'sidepanel.html'));
    async function pick(rectangle: boolean) {
      await panel.bringToFront();
      await panel.getByRole('button',{name:rectangle?'Draw mask':'Mask element',exact:true}).click();
      await expect(panel.getByText(rectangle?/Drag across the area/:/Click the element to hide/)).toBeVisible();
      await page.bringToFront();
      const address = page.locator('section');
      if (!rectangle) return address.click();
      const box = (await address.boundingBox())!;
      await page.mouse.move(box.x,box.y);
      await page.mouse.down();
      await page.mouse.move(box.x+box.width,box.y+box.height);
      await page.mouse.up();
    }
    if (scenario === 'expanded address') await pick(true);
    await page.bringToFront();
    expect(await dispatch(background,{kind:'replay/start',tabId})).toMatchObject({ok:true});
    await page.waitForTimeout(1500);
    let active = page;
    switch (scenario) {
      case 'scroll':
        await page.mouse.wheel(0,140);
        await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(100);
        break;
      case 'error banner':
      case 'payment dialog':
        await page.locator('button').evaluate((button, dialog) => {
          button.onclick = () => {
            if (dialog) {
              const modal = document.createElement('dialog');
              modal.innerHTML = '<div style="background:cyan;height:48px">Payment details</div><input aria-label="Card number" name="payment_card" value="Test card">';
              document.body.append(modal);
              modal.showModal();
            } else {
              const banner = document.createElement('aside');
              banner.textContent = 'Payment failed';
              banner.style.height = '90px';
              button.after(banner);
            }
          };
        },scenario === 'payment dialog');
        await page.getByRole('button').click();
        break;
      case 'resize and zoom':
        await page.setViewportSize({width:950,height:680});
        await background.evaluate(id => chrome.tabs.setZoom(id,1.5),tabId);
        expect(await background.evaluate(id => chrome.tabs.getZoom(id),tabId)).toBe(1.5);
        break;
      case 'expanded address':
        await page.locator('section').evaluate(el => {el.style.height='200px'; el.textContent+=' — second line';});
        break;
      case 'linked tab': {
        const popup = page.waitForEvent('popup');
        await page.evaluate(url => { window.open(url); },origin+'/privacy-action-linked');
        active = await popup;
        await active.locator('input').waitFor();
        await active.waitForTimeout(1000);
        await active.locator('header').evaluate(el => {el.style.background='cyan';});
        // Replay follows the linked tab automatically.
        await active.bringToFront();
        break;
      }
      case 'late manual mask': await pick(false); break;
    }
    if (scenario !== 'payment dialog')
      await active.locator('header').evaluate(el => {el.style.background='cyan';});
    await active.waitForTimeout(1600);
    const saved = await dispatch<{session:{id:string}}>(background,{kind:'replay/save'});
    await dispatch(background,{kind:'replay/stop'});
    await panel.goto(extUrl(extensionId,'report.html?session='+saved.session.id));
    checkFrames(await videoBytes(panel),scenario === 'late manual mask',scenario === 'linked tab');
  });
}
