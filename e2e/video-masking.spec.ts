// Pixel-level acceptance tests. Requires ffmpeg on PATH to decode every saved frame.
import { spawnSync } from 'node:child_process';
import { test, expect, dispatch, extUrl, tabIdForUrl } from './support';

const fields = {
  password: '<input type="password" value="test-only">',
  email: '<input type="email" value="test@example.invalid">',
  label: '<label>Card number<input value="test-only"></label>',
  ariaLabel: '<span id="field-label">Email address</span><input aria-labelledby="field-label" value="test-only">',
  placeholder: '<input placeholder="Account email" value="test-only">',
  name: '<input name="payment_card" value="test-only">',
  indexedCard: '<input name="cards[0][number]" value="test-only">',
  cardPan: '<input name="cc-pan" value="test-only">',
  lateCode: '<input style="background:white">'.repeat(6),
  readOnly: '<div contenteditable="true" aria-label="Password" style="background:magenta;width:220px;height:80px">test-only</div>',
  iframe: '<iframe width="220" height="80" srcdoc="<body style=background:magenta>Private</body>"></iframe>',
  region: '<section data-sr-redact><span>Private area</span></section>',
  manual: '<section><span>Ordinary element</span></section>',
};

const cases = [
  ...(['password', 'email', 'label', 'ariaLabel', 'placeholder', 'name', 'iframe', 'region'] as const).map(field => ({name:field, field})),
  ...(['indexedCard', 'cardPan', 'lateCode', 'readOnly'] as const).map(field => ({name:field, field})),
  {name:'modern page colors',field:'email'},
  {name:'moving field',field:'label'},
  {name:'lost tracking',field:'password'},
  {name:'manual element',field:'manual'},
  {name:'manual rectangle',field:'manual'},
  {name:'normal screenshot',field:'region'},
  {name:'normal video',field:'email'},
] as const;

for (const scenario of cases) {
  test('video privacy: ' + scenario.name, async ({context, background, extensionId}) => {
    const page = await context.newPage();
    // A nearby "Payment" label would mask even an unknown field. Show the
    // green marker only after the transition so an earlier frame cannot pass.
    const changes = scenario.field === 'lateCode' || scenario.field === 'readOnly';
    await page.route('**/privacy-fixture', route => route.fulfill({contentType:'text/html', body:
      '<style>body{margin:0;background:white;height:180vh}main{background:lime;width:100%;height:80px;position:sticky;top:0}input,section{display:block;background:magenta;width:220px;height:80px;border:0}</style>'+
      '<main style="background:'+(changes ? 'white' : 'lime')+'">Checkout</main><article>'+fields[scenario.field]+'</article>'}));
    await page.goto('http://localhost:5319/privacy-fixture');
    if (scenario.name === 'modern page colors')
      await page.addStyleTag({content:'main {background:color(srgb 0 1 0)} body {color:oklch(35% 0.08 220)}'});
    const tabId = await tabIdForUrl(background,page.url());
    const panel = await context.newPage();
    await panel.goto(extUrl(extensionId,'sidepanel.html'));
    const target = page.locator('input,section');
    if (scenario.field === 'manual') {
      const rectangle = scenario.name.endsWith('rectangle');
      const control = panel.getByRole('button',{name: rectangle ? /mask rectangle|draw.*mask/i : /mask element|select.*mask/i});
      await expect(control).toBeVisible({timeout:2000});
      await control.click();
      await page.bringToFront();
      if (rectangle) {
        const box = (await target.boundingBox())!;
        await page.mouse.move(box.x,box.y);
        await page.mouse.down();
        await page.mouse.move(box.x+box.width,box.y+box.height);
        await page.mouse.up();
      } else await target.click();
    }
    await page.bringToFront();
    const normal = scenario.name.startsWith('normal');
    const start = await dispatch<{ok:boolean;session?:{id:string}}>(background,{kind:normal?'session/start':'replay/start',tabId});
    expect(start.ok).toBe(true);
    if (scenario.name === 'normal video') {
      const toggle = await dispatch<{ok:boolean;error?:string}>(background,{kind:'video/toggle',on:true});
      expect(toggle.ok,toggle.error).toBe(true);
    }
    await page.waitForTimeout(600);
    if (changes) {
      await page.evaluate(() => {
        document.querySelectorAll('input').forEach((input, i) => {
          input.maxLength = 1;
          input.value = String(i);
          input.style.background = 'magenta';
        });
        document.querySelector('[contenteditable]')?.setAttribute('contenteditable', 'false');
        document.querySelector('main')!.style.background = 'lime';
      });
    }
    if (scenario.name === 'moving field' || scenario.field === 'manual') {
      await page.locator('article').evaluate(el => { el.style.marginTop='300px'; window.scrollBy(0,120); });
      await page.setViewportSize({width:900,height:600});
    }
    if (scenario.name === 'lost tracking') {
      // Make geometry reads fail in the extension's isolated world. Orange marks
      // the interval of uncertainty: none of this page may reach the output.
      await background.evaluate(async id => {
        await chrome.scripting.executeScript({target:{tabId:id},func:() => {
          const original = Element.prototype.getBoundingClientRect;
          Element.prototype.getBoundingClientRect = () => { throw Error('Simulated geometry failure'); };
          document.body.style.background = 'orange';
          document.querySelector('article')!.style.transform='translateX(100px)';
          setTimeout(() => {
            Element.prototype.getBoundingClientRect = original;
            document.body.style.background='white';
            window.dispatchEvent(new Event('resize'));
          },800);
        }});
      },tabId);
    }
    await page.waitForTimeout(1500);
    if (scenario.name === 'normal screenshot') expect(await dispatch(background,{kind:'screenshot/capture'})).toMatchObject({ok:true});
    const saved = normal ? start : await dispatch<typeof start>(background,{kind:'replay/save'});
    await dispatch(background,{kind:normal?'session/stop':'replay/stop'});
    const sessionId = saved.session!.id;
    await panel.goto(extUrl(extensionId,'report.html?session='+sessionId));
    const screenshot = scenario.name === 'normal screenshot';
    const assets = panel.locator(screenshot?'img[src^="blob:"]':'video');
    await expect(assets.first()).toBeAttached();
    for (const asset of await assets.all()) {
      const bytes = await asset.evaluate(async element => {
        const response = await fetch(element.getAttribute('src')!);
        return Array.from(new Uint8Array(await response.arrayBuffer()));
      });
      const decode = spawnSync('ffmpeg',['-loglevel','error','-i','pipe:0','-vf','scale=160:90','-fps_mode','passthrough','-pix_fmt','rgb24','-f','rawvideo','pipe:1'],{input:Buffer.from(bytes),maxBuffer:64*1024*1024});
      expect(decode.status,decode.stderr?.toString() || String(decode.error)).toBe(0);
      const pixels = decode.stdout;
      const stride = 160*90*3;
      expect(pixels.length).toBeGreaterThanOrEqual(stride);
      let leaked = 0, readable = 0, black = 0, orange = 0;
      for (let offset=0;offset<pixels.length;offset+=stride) {
        let bright = false, green = false, darkPixels = 0;
        for (let i=offset;i<offset+stride;i+=3) {
          const r=pixels[i]!,g=pixels[i+1]!,b=pixels[i+2]!;
          if (r>155 && b>155 && g<90) leaked++;
          if (r>200 && g>110 && g<190 && b<50) orange++;
          if (g>160 && r<90 && b<90) green=true;
          if (Math.max(r,g,b)>30) bright=true; else darkPixels++;
        }
        if (green) {
          readable++;
          expect(darkPixels,'Public frames should contain an opaque mask').toBeGreaterThan(60);
        }
        if (!bright) black++;
      }
      if (scenario.name === 'lost tracking') {
        expect(orange,'Page remained visible while tracking was unavailable').toBe(0);
        expect(black,'Expected opaque fallback frames').toBeGreaterThan(0);
      }
      expect(leaked,'Private magenta marker survived in saved pixels').toBe(0);
      expect(readable,'Public banner should remain visible during stable capture').toBeGreaterThan(0);
    }
  });
}
