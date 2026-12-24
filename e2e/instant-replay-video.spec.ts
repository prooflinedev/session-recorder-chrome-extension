import { unzipSync } from 'fflate';
import { test, expect, dispatch, extUrl } from './support';

test('saves one seekable video spanning the accepted tab switch in the report and ZIP', async ({ background, context, extensionId }) => {
  test.setTimeout(240_000);
  const origin = 'http://localhost:5319';
  // Solid colors let us identify decoded frames without recording personal pages.
  await context.route('**/replay-marker-*', route => {
    const second = route.request().url().endsWith('blue');
    return route.fulfill({ contentType: 'text/html', body:
      '<body style="background:' + (second ? 'blue' : 'red') + '"><button>Mark</button>' +
      '<input type="' + (second ? 'email' : 'password') + '" value="dummy" ' +
      'style="position:fixed;left:40%;top:42%;width:20%;height:16%;background:magenta;border:0"></body>' });
  });
  const first = await context.newPage();
  await first.goto(origin + '/replay-marker-red');
  const [tab] = await background.evaluate(() => chrome.tabs.query({}).then(tabs => tabs.filter(t => t.url?.endsWith('/replay-marker-red'))));
  expect(await dispatch(background,{kind:'replay/start',tabId:tab!.id})).toMatchObject({ok:true});
  // Fail immediately when video capture is unavailable, before waiting for real frames.
  await expect.poll(() => dispatch(background,{kind:'replay/state'})).toMatchObject({videoOn:true});
  await first.evaluate(() => history.pushState({}, '', '/replay-marker-current'));
  // Only the first 30 seconds are green. They must expire before saving.
  await first.evaluate(() => { document.body.style.background = 'green'; });
  await first.waitForTimeout(30_000);
  await first.evaluate(() => { document.body.style.background = 'red'; });
  await first.waitForTimeout(90_000);
  const popup = first.waitForEvent('popup');
  await first.evaluate(url => { window.open(url); }, origin + '/replay-marker-blue');
  const second = await popup;
  // Replay follows the linked tab automatically.
  await second.bringToFront();
  await second.getByRole('button',{name:'Mark'}).click();
  await second.waitForTimeout(60_000);
  const save = () => dispatch<{session:{id:string; initialUrl:string; startedAt:number; tabs:{url:string;attachedAt:number}[]}}>(background,{kind:'replay/save'});
  const saved = await save();
  expect(saved.session.initialUrl).toBe(origin + '/replay-marker-current');
  expect(saved.session.tabs.map(t => t.url)).toEqual([origin + '/replay-marker-current', origin + '/replay-marker-blue']);
  expect(saved.session.tabs[0]!.attachedAt).toBe(saved.session.startedAt);
  const report = await context.newPage();
  await report.goto(extUrl(extensionId,'report.html?session=' + saved.session.id));
  const video = report.locator('video');
  await expect(video).toHaveCount(1);
  async function verifyClip() {
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.duration)).toBeGreaterThanOrEqual(117);
    const duration = await video.evaluate((v: HTMLVideoElement) => v.duration);
    expect(duration).toBeLessThanOrEqual(120.1);
    test.info().annotations.push({ type: 'duration', description: String(duration) });
    for (const [time, channel] of [[10,0],[110,2]] as const) {
      const { pixel, masked } = await video.evaluate(async (v: HTMLVideoElement, t: number) => {
        await new Promise<void>(resolve => { v.onseeked = () => resolve(); v.currentTime = t; });
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d')!;
        ctx.drawImage(v, 0, 0, 200, 100);
        const sample = (x: number) => Array.from(ctx.getImageData(x, 50, 1, 1).data);
        return { pixel: sample(60), masked: sample(100) };
      },time);
      expect(Math.max(...masked.slice(0, 3)), `Private field at ${time}s`).toBeLessThan(35);
      expect(pixel[channel], `At ${time}s the sample was ${pixel.join(', ')}`).toBeGreaterThan(180);
      expect(pixel[2-channel]).toBeLessThan(80);
    }
  }
  await verifyClip();
  await report.evaluate(() => {
    chrome.downloads.download = async options => {
      const bytes = await (await fetch(options.url)).arrayBuffer();
      document.body.dataset.zip = JSON.stringify(Array.from(new Uint8Array(bytes)));
      return 1;
    };
  });
  await report.locator('#download').click();
  await report.waitForFunction(() => !!document.body.dataset.zip);
  const zip = unzipSync(Uint8Array.from(await report.evaluate(() => JSON.parse(document.body.dataset.zip!))));
  const videos = Object.keys(zip).filter(path => /\.(webm|mp4)$/i.test(path));
  expect(videos).toHaveLength(1);
  // The fixture uses magenta exclusively for sensitive fields.
  const { execFileSync } = await import('node:child_process');
  const pixels = execFileSync('ffmpeg', [
    '-v', 'error', '-i', 'pipe:0', '-vf', 'scale=96:54:flags=neighbor',
    '-fps_mode', 'passthrough', '-enc_time_base', '1:1000', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
  ], { input: zip[videos[0]!]!, maxBuffer: 128 * 1024 * 1024 });
  expect(pixels.length).toBeGreaterThan(0);
  test.info().annotations.push({ type: 'decoded frames', description: String(pixels.length / (96 * 54 * 3)) });
  let exposed = 0;
  let expired = 0;
  for (let i = 0; i < pixels.length; i += 3) {
    const r = pixels[i]!, g = pixels[i+1]!, b = pixels[i+2]!;
    if (r > 160 && g < 90 && b > 160) exposed++;
    if (r < 40 && g > 90 && b < 40) expired++;
  }
  expect({ exposed, expired }).toEqual({ exposed: 0, expired: 0 });
  await video.evaluate((v: HTMLVideoElement, bytes: number[]) => { v.src = URL.createObjectURL(new Blob([Uint8Array.from(bytes)])); },Array.from(zip[videos[0]!]!));
  await verifyClip();
  expect((await save()).session.id).not.toBe(saved.session.id);
  await dispatch(background,{kind:'replay/stop'});
});
