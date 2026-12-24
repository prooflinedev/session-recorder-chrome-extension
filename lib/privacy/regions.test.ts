// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pulls } from './pulls';
import { clearRegionCache, collectRegions, maskedParts, selectionOf, whenFieldsChange } from './regions';

// The page script reports only rectangles. It never renders the page itself,
// so it stays fast on heavy sites and never loads the site's scripts again.

let next = 0;
function place(el: Element) {
  const y = next++ * 50;
  (el as HTMLElement).getBoundingClientRect = () =>
    ({ x: 10, y, left: 10, top: y, width: 100, height: 20, right: 110, bottom: y + 20, toJSON() {} }) as DOMRect;
}

beforeEach(() => {
  next = 0;
  document.body.innerHTML = '';
});

function covers(a: { x: number; y: number; width: number; height: number }, b: typeof a) {
  return a.x <= b.x && a.y <= b.y && a.x + a.width >= b.x + b.width && a.y + a.height >= b.y + b.height;
}

function build(html: string) {
  document.body.innerHTML = html;
  for (const el of document.body.querySelectorAll('*')) place(el);
}

describe('collecting private regions in the page', () => {
  it.each([
    ['password field', '<input type="password">'],
    ['email field', '<input type="email">'],
    ['payment autocomplete', '<input autocomplete="cc-number">'],
    ['card number in an array', '<input name="cards[0][number]">'],
    ['card PAN', '<input name="cc-pan">'],
    ['label text', '<label>Card number<input id="c"></label>'],
    ['placeholder', '<input placeholder="Account email">'],
    ['field name', '<input name="payment_card">'],
    ['sign-in handle', '<label for="h">Handle</label><input id="h">'],
    ['username', '<input autocomplete="username">'],
    ['marked region', '<section data-sr-redact><span>Private</span></section>'],
    ['embedded frame', '<iframe></iframe>'],
    ['canvas', '<canvas></canvas>'],
    ['video', '<video></video>'],
  ])('reports a %s', (_name, html) => {
    build(html);
    const result = collectRegions(document, []);
    expect(result.areas.length).toBeGreaterThanOrEqual(1);
  });

  it('covers the suggestion list of a private box', () => {
    build('<label for="h">Handle</label><input id="h" role="combobox" aria-controls="s2"><div id="s2" role="listbox"><div role="option">dddawn.tngl.sh</div></div>');
    const list = document.getElementById('s2')!;
    list.getBoundingClientRect = () =>
      ({ x: 10, y: 300, left: 10, top: 300, width: 300, height: 120, right: 310, bottom: 420, toJSON() {} }) as DOMRect;
    expect(collectRegions(document, []).areas.some((a) => covers(a, { x: 10, y: 300, width: 300, height: 120 }))).toBe(true);
  });

  it('covers an unlinked list that is open while a private box has focus', () => {
    build('<input type="email" id="e"><div role="listbox"><div role="option">ada@example.com</div></div>');
    const list = document.querySelector('[role=listbox]')!;
    list.getBoundingClientRect = () =>
      ({ x: 10, y: 300, left: 10, top: 300, width: 300, height: 120, right: 310, bottom: 420, toJSON() {} }) as DOMRect;
    (document.getElementById('e') as HTMLInputElement).focus();
    expect(collectRegions(document, []).areas.some((a) => covers(a, { x: 10, y: 300, width: 300, height: 120 }))).toBe(true);
  });

  it('leaves the suggestion list of an ordinary search box visible', () => {
    build('<input name="q" role="combobox" aria-controls="s9"><div id="s9" role="listbox"><div role="option">checkout bug</div></div>');
    (document.querySelector('input') as HTMLInputElement).focus();
    expect(collectRegions(document, []).areas).toEqual([]);
  });

  it('does not report ordinary public content', () => {
    build('<main>Payment failed</main><input name="search"><button>Retry</button>');
    expect(collectRegions(document, []).areas).toEqual([]);
  });

  it('reports the viewport the rectangles belong to', () => {
    build('<input type="password">');
    expect(collectRegions(document, []).viewport).toEqual({ width: innerWidth, height: innerHeight });
  });

  it('reports how many screen pixels make one page pixel, so video can use the full screen detail', () => {
    build('<input type="password">');
    const ratio = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio');
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 2 });
    try {
      expect(collectRegions(document, []).pixelRatio).toBe(2);
    } finally {
      if (ratio) Object.defineProperty(window, 'devicePixelRatio', ratio);
    }
  });

  it('reports a manually selected element', () => {
    build('<section id="m">Ordinary</section>');
    const element = document.getElementById('m')!;
    const rect = element.getBoundingClientRect();
    const result = collectRegions(document, [
      { element, anchorWidth: rect.width, anchorHeight: rect.height, scrollLeft: 0, scrollTop: 0 },
    ]);
    expect(result.areas).toContainEqual(expect.objectContaining({ x: 10, y: rect.y, width: 100, height: 20 }));
  });

  it('reports only the drawn part of a manual rectangle while its element is unchanged', () => {
    build('<section id="m">Ordinary</section>');
    const element = document.getElementById('m')!;
    const rect = element.getBoundingClientRect();
    const result = collectRegions(document, [
      {
        element,
        fraction: { x: 0.5, y: 0, width: 0.5, height: 1 },
        anchorWidth: rect.width,
        anchorHeight: rect.height,
        scrollLeft: 0,
        scrollTop: 0,
      },
    ]);
    expect(result.areas).toContainEqual(expect.objectContaining({ x: 60, y: rect.y, width: 50, height: 20 }));
  });

  it('covers the whole element when a manual rectangle\'s element changed size', () => {
    build('<section id="m">Ordinary</section>');
    const element = document.getElementById('m')!;
    const result = collectRegions(document, [
      { element, fraction: { x: 0.5, y: 0, width: 0.5, height: 1 }, anchorWidth: 300, anchorHeight: 20, scrollLeft: 0, scrollTop: 0 },
    ]);
    expect(result.areas).toContainEqual(expect.objectContaining({ x: 10, y: 0, width: 100, height: 20 }));
  });

  it('refuses to report when a manual mask lost its element', () => {
    build('<section id="m">Ordinary</section>');
    const element = document.getElementById('m')!;
    element.remove();
    expect(() =>
      collectRegions(document, [{ element, anchorWidth: 100, anchorHeight: 20, scrollLeft: 0, scrollTop: 0 }]),
    ).toThrow();
  });

  it('reports private areas inside open shadow roots', () => {
    build('<div id="host"></div>');
    const root = document.getElementById('host')!.attachShadow({ mode: 'open' });
    root.innerHTML = '<input type="password">';
    place(root.querySelector('input')!);
    expect(collectRegions(document, []).areas.length).toBeGreaterThanOrEqual(1);
  });

  it('covers elements with closed shadow roots or custom elements it cannot inspect', () => {
    build('<payment-widget></payment-widget>');
    expect(collectRegions(document, []).areas.length).toBeGreaterThanOrEqual(1);
  });
});

function box(el: Element, x: number, y: number, width: number, height: number) {
  (el as HTMLElement).getBoundingClientRect = () =>
    ({ x, y, left: x, top: y, width, height, right: x + width, bottom: y + height, toJSON() {} }) as DOMRect;
}

describe('private element cache', () => {
  afterEach(() => {
    clearRegionCache(document);
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('reuses the scan during layout changes but measures live positions every time', () => {
    build('<main>Public</main><input type="password">');
    const field = document.querySelector('input')!;
    const scan = vi.spyOn(document, 'querySelectorAll');
    expect(collectRegions(document, []).areas[0]?.y).toBe(50);
    scan.mockClear();
    field.style.marginTop = '90px';
    document.querySelector('main')!.textContent = 'New public content';
    box(field, 15, 140, 100, 20);
    expect(collectRegions(document, []).areas).toMatchObject([{ x: 15, y: 140, width: 100, height: 20 }]);
    expect(scan).not.toHaveBeenCalled();
  });

  it('sees new, changed and removed fields even before the observer callback runs', () => {
    build('<main></main>');
    const areas = () => collectRegions(document, []).areas;
    expect(areas()).toHaveLength(0);
    const field = document.createElement('input');
    place(field);
    field.type = 'email';
    document.body.append(field);
    expect(areas()).toHaveLength(1);
    field.type = 'text';
    expect(areas()).toHaveLength(0);
    field.setAttribute('aria-label', 'Card number');
    expect(areas()).toHaveLength(1);
    field.remove();
    expect(areas()).toHaveLength(0);
    document.querySelector('main')!.setAttribute('data-sr-redact', '');
    expect(areas()).toHaveLength(1);
  });

  it('keeps covering a password that is shown', async () => {
    build('<label>Your secret word</label><input type="password"><input type="password" name="pwd2" aria-label="Repeat it">');
    const areas = () => collectRegions(document, []).areas;
    expect(areas()).toHaveLength(2);
    for (const field of document.querySelectorAll('input')) field.type = 'text';
    expect(areas()).toHaveLength(2);
    await Promise.resolve();
    clearRegionCache(document);
    expect(areas()).toHaveLength(2);
  });

  it('notices a name that a script writes beside a field, and one that it changes', () => {
    vi.useFakeTimers();
    build('<div></div><div><input id="value"></div>');
    const areas = () => collectRegions(document, []).areas;
    expect(areas()).toHaveLength(0);
    const name = document.querySelector('div')!;
    name.textContent = 'City';
    expect(areas()).toHaveLength(0);
    name.firstChild!.nodeValue = 'User name';
    expect(areas()).toHaveLength(1);
    name.textContent = 'City';
    expect(areas()).toHaveLength(0);
  });

  it('does not ask every field for its labels when something else on the page changes', () => {
    build('<p></p>' + '<label>City <input name="city"></label>'.repeat(50) + '<label>Email <input name="to"></label>');
    const labels = vi.spyOn(HTMLInputElement.prototype, 'labels', 'get');
    for (let i = 0; i < 5; i++) {
      document.querySelector('p')!.append(document.createElement('b'));
      expect(collectRegions(document, []).areas).toHaveLength(1);
    }
    expect(labels.mock.calls.length).toBeLessThan(10);
    labels.mockRestore();
  });

  it('indexes added subtrees without rescanning the document', async () => {
    build('<input type="password">');
    collectRegions(document, []);
    const scan = vi.spyOn(document, 'querySelectorAll');
    const row = document.createElement('article');
    row.innerHTML = '<span>Public</span><label>Email<input></label>';
    place(row.querySelector('input')!);
    document.body.append(row);
    await Promise.resolve();
    expect(collectRegions(document, []).areas).toHaveLength(2);
    row.remove();
    expect(collectRegions(document, []).areas).toHaveLength(1);
    expect(scan).not.toHaveBeenCalled();
  });

  it('rebuilds after idle expiry and explicit cleanup', () => {
    vi.useFakeTimers();
    build('<input type="password">');
    collectRegions(document, []);
    const scan = vi.spyOn(document, 'querySelectorAll');
    vi.advanceTimersByTime(5100);
    collectRegions(document, []);
    expect(scan).toHaveBeenCalled();
    scan.mockClear();
    clearRegionCache(document);
    collectRegions(document, []);
    expect(scan).toHaveBeenCalled();
  });

  it('updates text and associations of labels outside a field', async () => {
    build('<label for="value"><span>Search</span></label><h2>Settings</h2><input id="value">');
    const areas = () => collectRegions(document, []).areas;
    expect(areas()).toHaveLength(0);
    document.querySelector('span')!.firstChild!.nodeValue = 'Email';
    await Promise.resolve();
    expect(areas()).toHaveLength(1);
    document.querySelector('label')!.htmlFor = 'other';
    expect(areas()).toHaveLength(0);
    document.querySelector('input')!.id = 'other';
    expect(areas()).toHaveLength(1);
    document.querySelector('span')!.textContent = 'Search';
    expect(areas()).toHaveLength(0);
  });

  it('tracks changing aria-labelledby references without rescanning the page', () => {
    build('<span id="label"><b>Search</b></span><span id="other">Password</span><input aria-labelledby="label">');
    const areas = () => collectRegions(document, []).areas;
    expect(areas()).toHaveLength(0);
    const scan = vi.spyOn(document, 'querySelectorAll');
    document.querySelector('b')!.firstChild!.nodeValue = 'Email';
    expect(areas()).toHaveLength(1);
    document.querySelector('b')!.textContent = 'Search';
    expect(areas()).toHaveLength(0);
    document.querySelector('input')!.setAttribute('aria-labelledby', 'label other');
    expect(areas()).toHaveLength(1);
    expect(scan).not.toHaveBeenCalled();
  });

  it('discovers a newly attached shadow tree, observes changes inside it and releases detached hosts', () => {
    build('<div></div>');
    const areas = () => collectRegions(document, []).areas;
    expect(areas()).toHaveLength(0);
    const host = document.querySelector('div')!;
    const root = host.attachShadow({ mode: 'open' });
    const field = document.createElement('input');
    field.type = 'email';
    place(field);
    root.append(field);
    expect(areas()).toHaveLength(1);
    field.type = 'text';
    expect(areas()).toHaveLength(0);
    field.placeholder = 'Email';
    expect(areas()).toHaveLength(1);
    host.remove();
    expect(areas()).toHaveLength(0);
  });
});

describe('telling private areas apart', () => {
  beforeEach(() => clearRegionCache(document));
  const ids = () => collectRegions(document, []).areas.map((area) => area.id);

  it('gives each one a name that stays, whatever comes and goes around it', () => {
    build('<input type="password"><input type="email"><canvas></canvas>');
    const [password, email, canvas] = ids();
    expect(new Set([password, email, canvas]).size).toBe(3);
    document.querySelector('[type=email]')!.remove();
    expect(ids()).toEqual([password, canvas]);
    clearRegionCache(document);
    expect(ids()).toEqual([password, canvas]);
  });

  it('gives a list of suggestions its own, also when the list is private by itself', () => {
    build('<input type="email" role="combobox" aria-controls="l"><div id="l" role="listbox" data-sr-redact><p>ada@example.com</p></div>');
    (document.querySelector('input') as HTMLInputElement).focus();
    const all = ids();
    expect(all.length).toBe(3);
    expect(new Set(all).size).toBe(3);
  });

  it('gives each drawn mask its own', () => {
    build('<main><p>One</p></main>');
    const main = document.querySelector('main')!;
    const { areas } = collectRegions(document, [selectionOf(document, main), selectionOf(document, main)]);
    expect(new Set(areas.map((area) => area.id)).size).toBe(2);
  });

  it('says where a box without a size is, unless it has no box at all', () => {
    build('<iframe></iframe><video></video>');
    for (const el of document.querySelectorAll('iframe,video')) el.getBoundingClientRect = () => ({ left: 10, top: 40, width: 300, height: 0 }) as DOMRect;
    document.querySelector('iframe')!.getClientRects = () => ({ length: 1 }) as DOMRectList;
    expect(collectRegions(document, []).areas).toMatchObject([{ x: 10, y: 40, width: 300, height: 0 }]);
  });

  describe('that a script adds', () => {
    const noted: ReturnType<typeof collectRegions>[] = [];
    beforeEach(() => {
      noted.length = 0;
      whenFieldsChange(document, () => noted.push(collectRegions(document, [], undefined, true)));
    });
    afterEach(() => {
      whenFieldsChange(document, () => {});
      vi.useRealTimers();
    });
    const append = (html: string) => {
      document.body.insertAdjacentHTML('beforeend', html);
      for (const el of document.body.querySelectorAll('*')) place(el);
    };

    it('notes them before anything can be drawn, and says once that they are new', async () => {
      build('<input type="password">');
      expect(collectRegions(document, []).areas).toMatchObject([{ y: 0 }]);
      append('<div><input type="email"></div>');
      await Promise.resolve();
      expect(noted).toHaveLength(1);
      expect(noted[0]!.areas.map((area) => !!area.added)).toEqual([false, true]);
      expect(collectRegions(document, []).areas.map((area) => !!area.added)).toEqual([false, false]);
    });

    it('says so too when it is asked before it could note them', () => {
      build('<input type="password">');
      collectRegions(document, []);
      append('<input type="email">');
      expect(collectRegions(document, []).areas.map((area) => !!area.added)).toEqual([false, true]);
    });

    it('notes the whole code before the first paint after the last box is configured', async () => {
      build('<input maxlength="1">'.repeat(3) + '<input>');
      expect(collectRegions(document, []).areas).toHaveLength(0);
      document.querySelectorAll('input')[3]!.maxLength = 1;
      await Promise.resolve();
      expect(noted.map(({ areas }) => areas.length)).toEqual([4]);
    });

    it('does not call those new that it only finds later', async () => {
      build('<input type="password">');
      expect(collectRegions(document, []).areas[0]!.added).toBeUndefined();
      clearRegionCache(document);
      append('<input type="email">');
      expect(collectRegions(document, []).areas.some((area) => area.added)).toBe(false);
      // An ordinary field that a script turns into a private one may be on the screen already.
      append('<input id="late">');
      collectRegions(document, []);
      document.getElementById('late')!.setAttribute('type', 'password');
      const { areas } = collectRegions(document, []);
      expect(areas).toHaveLength(3);
      expect(areas.some((area) => area.added)).toBe(false);
      append('<input id="later">');
      await Promise.resolve();
      document.getElementById('later')!.setAttribute('type', 'password');
      const later = collectRegions(document, []).areas;
      expect(later).toHaveLength(4);
      expect(later.some((area) => area.added)).toBe(false);
    });

    it('does not call the fields of a component new when the element was there before', () => {
      build('<div id="host"></div>');
      collectRegions(document, []);
      document.getElementById('host')!.attachShadow({ mode: 'open' }).innerHTML = '<input type="password">';
      const field = document.getElementById('host')!.shadowRoot!.querySelector('input')!;
      place(field);
      for (const quick of [true, false]) {
        const [area] = collectRegions(document, [], undefined, quick).areas;
        expect(area).toBeDefined();
        expect(area!.added).toBeUndefined();
      }
    });

    it('also notes when one was removed', async () => {
      build('<input type="password"><div><canvas></canvas></div>');
      expect(collectRegions(document, []).areas).toHaveLength(2);
      document.querySelector('div')!.remove();
      await Promise.resolve();
      expect(noted.map(({ areas }) => areas.length)).toEqual([1]);
    });

    it.each([['full', false], ['quick', true]])('never misses one while there are regular %s looks', async (_, quick) => {
      vi.useFakeTimers();
      build('<input type="password">');
      for (let i = 0; i < 130; i++) {
        vi.advanceTimersByTime(37);
        collectRegions(document, [], undefined, quick);
        vi.advanceTimersByTime(60);
        append('<canvas></canvas>');
        await Promise.resolve();
        expect(noted.at(-1)?.areas.map((area) => !!area.added)).toEqual([false, true]);
        document.querySelector('canvas')!.remove();
        await Promise.resolve();
      }
      expect(noted).toHaveLength(260);
    });

    it('notes nothing for ordinary content', async () => {
      build('<input type="password">');
      collectRegions(document, []);
      append('<p id="p">Public</p><input name="q">');
      await Promise.resolve();
      document.getElementById('p')!.remove();
      document.querySelector('[name=q]')!.remove();
      await Promise.resolve();
      expect(noted).toEqual([]);
    });
  });
});

describe('private fields in sealed components', () => {
  // A page can attach one to any element and nothing announces it. Chrome tells extensions, one element at a time.
  const sealed = new Map<Element, ShadowRoot>();
  const ask = vi.fn((element: HTMLElement) => sealed.get(element) ?? element.shadowRoot);
  const seal = (html: string) => {
    const host = document.getElementById('host')!;
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = html;
    for (const el of root.querySelectorAll('*')) place(el);
    sealed.set(host, root);
    return root;
  };
  const quickly = () => collectRegions(document, [], undefined, true);
  let clock = 1_000_000;
  beforeEach(() => {
    vi.useFakeTimers({ now: (clock += 100_000) });
    vi.stubGlobal('chrome', { dom: { openOrClosedShadowRoot: ask } });
    sealed.clear();
    build('<main><div id="host"></div><div></div><div></div></main>');
    clearRegionCache(document);
    collectRegions(document, []);
    ask.mockClear();
    vi.advanceTimersByTime(100);
  });
  afterEach(() => {
    clearRegionCache(document);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('are searched for in a full look, not in a quick one', () => {
    quickly();
    expect(ask).not.toHaveBeenCalled();
    seal('<input type="password">');
    expect(collectRegions(document, []).areas).toHaveLength(1);
    expect(ask).toHaveBeenCalled();
  });

  it('are measured in every look once they are known, also new ones in the same component', () => {
    const root = seal('<input type="password">');
    collectRegions(document, []);
    root.append(Object.assign(document.createElement('input'), { type: 'email' }));
    for (const el of root.querySelectorAll('*')) place(el);
    expect(quickly().areas).toHaveLength(2);
  });

  it('do not hide what was added to the page from a quick look', () => {
    document.querySelector('main')!.insertAdjacentHTML('beforeend', '<input type="password">');
    document.getElementById('host')!.attachShadow({ mode: 'open' }).innerHTML = '<input type="password">';
    for (const el of [document.querySelector('input')!, document.getElementById('host')!.shadowRoot!.querySelector('input')!]) place(el);
    const { areas, found } = quickly();
    expect(areas).toHaveLength(2);
    expect(found).not.toBe(Date.now());
  });

  it('come with the time they were found: reports from before can lack them', () => {
    const before = quickly().found;
    seal('<p>Nothing private</p>');
    expect(collectRegions(document, []).found).toBe(before);
    document.querySelectorAll('div')[1]!.id = 'host';
    document.getElementById('host')!.id = '';
    seal('<input type="password">');
    const at = Date.now();
    expect(collectRegions(document, []).found).toBe(at);
    vi.advanceTimersByTime(50);
    expect(quickly().found).toBe(at);
  });

  it('also come with that time when the list of private fields was made anew', () => {
    seal('<input type="password">');
    vi.advanceTimersByTime(6000);
    const { found, areas } = quickly();
    expect(areas).toHaveLength(1);
    expect(found).toBe(Date.now());
    vi.advanceTimersByTime(6000);
    expect(quickly().found).toBe(found);
  });
});

describe('content inside a region marked private', () => {
  it('covers content that sticks out of the marked element', () => {
    document.body.innerHTML = '<div data-sr-redact><p>secret</p></div>';
    box(document.querySelector('div')!, 0, 0, 100, 40);
    box(document.querySelector('p')!, 200, 100, 400, 80);
    expect(collectRegions(document, []).areas).toMatchObject([{ x: 0, y: 0, width: 600, height: 180 }]);
  });

  it('covers the content of a marked element that has no box of its own', () => {
    document.body.innerHTML = '<div data-sr-redact style="display:contents"><p>secret</p></div>';
    box(document.querySelector('div')!, 0, 0, 0, 0);
    box(document.querySelector('p')!, 20, 30, 400, 80);
    expect(collectRegions(document, []).areas).toMatchObject([{ x: 20, y: 30, width: 400, height: 80 }]);
  });
});

describe('content in a shadow tree of a private region', () => {
  it('covers a marked component that has no box of its own', () => {
    document.body.innerHTML = '<user-card data-sr-redact></user-card>';
    const host = document.querySelector('user-card')!;
    box(host, 0, 0, 0, 0);
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<p>secret</p>';
    box(root.querySelector('p')!, 20, 30, 400, 80);
    expect(collectRegions(document, []).areas).toContainEqual(expect.objectContaining({ x: 20, y: 30, width: 400, height: 80 }));
  });

  it('covers a panel that a nested component opens outside the marked element', () => {
    document.body.innerHTML = '<div data-sr-redact><x-menu></x-menu></div>';
    box(document.querySelector('div')!, 0, 0, 100, 40);
    const host = document.querySelector('x-menu')!;
    box(host, 0, 0, 100, 40);
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<div>secret</div>';
    box(root.querySelector('div')!, 0, 40, 200, 160);
    expect(collectRegions(document, []).areas).toContainEqual(expect.objectContaining({ x: 0, y: 0, width: 200, height: 200 }));
  });
});

describe('content that sticks out of a private control', () => {
  it('covers text below a private editor with a fixed height', () => {
    document.body.innerHTML = '<div contenteditable aria-label="Seed phrase"><p>words</p></div>';
    box(document.querySelector('div')!, 10, 10, 200, 24);
    box(document.querySelector('p')!, 10, 10, 200, 120);
    expect(collectRegions(document, []).areas).toMatchObject([{ x: 10, y: 10, width: 200, height: 120 }]);
  });

  it('covers only the editor when it scrolls its own text', () => {
    document.body.innerHTML = '<div contenteditable aria-label="Seed phrase" style="overflow-x:auto;overflow-y:auto"><p>words</p></div>';
    box(document.querySelector('div')!, 10, 10, 200, 24);
    box(document.querySelector('p')!, 10, -300, 200, 900);
    expect(collectRegions(document, []).areas).toMatchObject([{ x: 10, y: 10, width: 200, height: 24 }]);
  });

  it('covers choices a private select draws in the page', () => {
    document.body.innerHTML = '<select name="credit_card"><option>Visa 4242</option></select>';
    box(document.querySelector('select')!, 10, 10, 200, 24);
    box(document.querySelector('option')!, 10, 34, 200, 30);
    expect(collectRegions(document, []).areas).toMatchObject([{ x: 10, y: 10, width: 200, height: 54 }]);
  });
});

describe('private boxes that are not drawn', () => {
  function drawn(selector: string, visible: boolean) {
    const el = document.querySelector(selector) as Element & { checkVisibility: () => boolean };
    el.checkVisibility = () => visible;
  }

  it('does not cover public content where a hidden sign-in form lies', () => {
    build('<input type="password">');
    drawn('input', false);
    expect(collectRegions(document, []).areas).toEqual([]);
    drawn('input', true);
    expect(collectRegions(document, []).areas).toHaveLength(1);
  });

  it('does not cover the page under a closed panel that is only see-through', () => {
    build('<div><input type="password"></div><input type="email">');
    const seeThrough = (el: Element) => {
      el.checkVisibility = (options?: CheckVisibilityOptions) => !options?.opacityProperty;
    };
    // A box for a code can be see-through itself, over digits that the page draws.
    seeThrough(document.querySelector('[type=email]')!);
    expect(collectRegions(document, []).areas).toHaveLength(2);
    seeThrough(document.querySelector('div')!);
    expect(collectRegions(document, []).areas).toEqual([expect.objectContaining({ y: 100 })]);
  });

  it('keeps sensitive text covered when its editor becomes read-only', () => {
    build('<div contenteditable="false" aria-label="Password">secret</div><div contenteditable="false">public</div>');
    expect(collectRegions(document, []).areas).toMatchObject([{ y: 0 }]);
    document.querySelector('div')!.setAttribute('contenteditable', 'true');
    expect(collectRegions(document, []).areas).toMatchObject([{ y: 0 }]);
    document.querySelector('div')!.setAttribute('contenteditable', 'FALSE');
    expect(collectRegions(document, []).areas).toMatchObject([{ y: 0 }]);
  });

  it('rechecks the whole code when existing inputs become one-character boxes', () => {
    build('<input>'.repeat(6));
    const inputs = document.querySelectorAll('input');
    expect(collectRegions(document, []).areas).toHaveLength(0);
    inputs.forEach((input) => { input.maxLength = 1; });
    const { areas } = collectRegions(document, []);
    expect(areas).toHaveLength(6);
    // These boxes existed in earlier frames and must not be marked as newly inserted.
    expect(areas.some((area) => area.added)).toBe(false);
  });

  it('knows the fields of a form in which one is called like something every element has', () => {
    build('<form><input type="search" name="matches"><input type="password"></form>');
    // In Chrome, not in jsdom, the field takes the place of the function.
    Object.defineProperty(document.querySelector('form'), 'matches', { value: document.querySelector('input') });
    expect(collectRegions(document, []).areas).toEqual([expect.objectContaining({ y: 100 })]);
  });

  it('still covers a hidden marked region, whose content can be visible', () => {
    build('<div data-sr-redact><p>secret</p></div>');
    drawn('div', false);
    expect(collectRegions(document, []).areas).toHaveLength(1);
  });
});

describe('a mask drawn over part of an element', () => {
  function drawnMask() {
    document.body.innerHTML = '<main><header>Top</header><div><p>row 1</p><p>row 2</p></div></main>';
    const main = document.querySelector('main')!;
    const [first, second] = document.querySelectorAll('p');
    box(main, 0, 0, 400, 600);
    box(first!, 0, 100, 400, 40);
    box(second!, 0, 140, 400, 40);
    document.elementsFromPoint = (_x, y) => [y < 140 ? first! : second!, main, document.body];
    const selection = selectionOf(document, main, { left: 100, top: 110, right: 300, bottom: 170 });
    return { main, first: first!, second: second!, selection };
  }
  const part = { x: 100, y: 110, width: 200, height: 60 };
  const whole = { x: 0, y: 0, width: 400, height: 600 };

  it('covers the drawn part while nothing moved', () => {
    const { selection } = drawnMask();
    const [area] = collectRegions(document, [selection]).areas;
    for (const key of ['x', 'y', 'width', 'height'] as const) expect(area![key]).toBeCloseTo(part[key]);
  });

  it('covers only the drawn part of a box that merely has a private-sounding name', () => {
    const { main, selection } = drawnMask();
    main.id = 'card-payment-list';
    expect(collectRegions(document, [selection]).areas[0]!.height).toBeCloseTo(part.height);
  });

  it('covers the whole element once a list inside it scrolled', () => {
    const { selection, first, second } = drawnMask();
    box(first, 0, 60, 400, 40);
    box(second, 0, 100, 400, 40);
    expect(collectRegions(document, [selection]).areas).toMatchObject([whole]);
  });

  it('covers the whole element once a covered row was replaced', () => {
    const { selection, second } = drawnMask();
    second.remove();
    expect(collectRegions(document, [selection]).areas).toMatchObject([whole]);
  });

  it('tells whose text is under it: what was drawn over, or the whole element once a part of that was replaced', () => {
    const { main, first, second, selection } = drawnMask();
    expect(maskedParts(selection)).toEqual([first, second]);
    expect(maskedParts(selectionOf(document, main))).toEqual([main]);
    second.remove();
    expect(maskedParts(selection)).toEqual([main]);
  });

  it('keeps the drawn part, grown with it, when a value under it gets wider', () => {
    const { selection, second } = drawnMask();
    box(second, 0, 140, 408, 40);
    const area = collectRegions(document, [selection]).areas[0]!;
    expect(area.width).toBeCloseTo(208);
    expect(area.x).toBeCloseTo(100);
    // The mask does not shrink again: a changing size would blank the video.
    box(second, 0, 140, 400, 40);
    expect(collectRegions(document, [selection]).areas[0]!.width).toBeCloseTo(208);
  });

  it('keeps the drawn part when content is redrawn inside a box it covers completely', () => {
    document.body.innerHTML = '<main><div><b>99</b></div></main>';
    const main = document.querySelector('main')!, cell = document.querySelector('div')!, value = document.querySelector('b')!;
    box(main, 0, 0, 400, 600);
    box(cell, 110, 120, 60, 20);
    box(value, 110, 120, 20, 20);
    document.elementsFromPoint = () => [value, cell, main, document.body];
    const selection = selectionOf(document, main, { left: 100, top: 110, right: 300, bottom: 170 });
    value.remove();
    expect(collectRegions(document, [selection]).areas[0]!.width).toBeCloseTo(200);
    box(cell, 110, 60, 60, 20);
    expect(collectRegions(document, [selection]).areas).toMatchObject([whole]);
  });

  it('covers a value that grows out of a box the mask covers completely', () => {
    for (const replaced of [false, true]) {
      document.body.innerHTML = '<main><div><b>99</b></div></main>';
      const main = document.querySelector('main')!, cell = document.querySelector('div')!;
      let value = document.querySelector('b')!;
      box(main, 0, 0, 400, 600);
      box(cell, 110, 120, 60, 20);
      box(value, 110, 120, 20, 20);
      document.elementsFromPoint = () => [value, cell, main, document.body];
      const selection = selectionOf(document, main, { left: 100, top: 110, right: 180, bottom: 170 });
      if (replaced) {
        value.remove();
        value = cell.appendChild(document.createElement('b'));
      }
      box(value, 110, 120, 150, 20);
      const area = collectRegions(document, [selection]).areas[0]!;
      expect(area.x).toBeLessThanOrEqual(110);
      expect(area.x + area.width).toBeGreaterThanOrEqual(260);
    }
  });

  it('covers right-aligned text that slides along when its box shrinks', () => {
    document.body.innerHTML = '<main><span>$1,234</span></main>';
    const main = document.querySelector('main')!, amount = document.querySelector('span')!;
    box(main, 0, 0, 600, 600);
    box(amount, 200, 100, 200, 20);
    document.elementsFromPoint = () => [amount, main, document.body];
    const selection = selectionOf(document, main, { left: 335, top: 95, right: 400, bottom: 125 });
    box(amount, 200, 100, 170, 20);
    expect(collectRegions(document, [selection]).areas[0]!.x).toBeCloseTo(305);
  });

  /** Something laid over a card, with the card's own content behind it. */
  function overCard(html: string) {
    document.body.innerHTML = `<section style="position:relative">${html}<span>behind</span></section>`;
    const card = document.querySelector('section')!, layer = card.firstElementChild!, behind = document.querySelector('span')!;
    box(card, 0, 0, 600, 200);
    box(layer, 0, 0, 600, 200);
    box(behind, 300, 50, 80, 20);
    document.elementsFromPoint = () => [layer, behind, card, document.body];
    const selection = selectionOf(document, layer, { left: 295, top: 45, right: 405, bottom: 75 });
    expect(collectRegions(document, [selection]).areas[0]!.x).toBeCloseTo(295);
    return { card, layer, behind, selection };
  }
  const layerBox = { x: 0, y: 0, width: 600, height: 200 };

  it('notices content moving under a link that lies over a whole card', () => {
    const { behind, selection } = overCard('<a style="position:absolute"></a>');
    box(behind, 420, 50, 80, 20);
    expect(collectRegions(document, [selection]).areas).toMatchObject([layerBox]);
  });

  it('covers a text box over a picture once its own text scrolled', () => {
    const { layer, selection } = overCard('<textarea style="position:absolute"></textarea>');
    layer.scrollTop = 40;
    expect(collectRegions(document, [selection]).areas).toMatchObject([layerBox]);
  });

  it('keeps covering a caption when the picture behind it goes and the card collapses', () => {
    const { card, behind, selection } = overCard('<div style="position:absolute">Jane Doe</div>');
    behind.remove();
    box(card, 0, 0, 600, 0);
    expect(collectRegions(document, [selection]).areas).toMatchObject([layerBox]);
  });

  it('covers the card once an empty layer over it is hidden or removed', () => {
    for (const hide of [(layer: Element) => box(layer, 0, 0, 0, 0), (layer: Element) => layer.remove()]) {
      const { layer, selection } = overCard('<i style="position:absolute"></i>');
      hide(layer);
      expect(collectRegions(document, [selection]).areas).toMatchObject([layerBox]);
    }
  });

  it.each(['<button style="position:absolute"></button>', '<svg style="position:absolute"></svg>'])(
    'covers the card once content slides out from under %s', (html) => {
    const { layer, behind, selection } = overCard(html);
    box(layer, 0, 0, 450, 200);
    selection.anchorWidth = 450;
    box(behind, 500, 50, 80, 20);
    expect(collectRegions(document, [selection]).areas).toMatchObject([layerBox]);
  });

  it('keeps the drawn part when a status text in it empties', () => {
    document.body.innerHTML = '<main><span>Saving</span></main>';
    const main = document.querySelector('main')!, status = document.querySelector('span')!;
    box(main, 0, 0, 1200, 800);
    box(status, 400, 20, 60, 20);
    document.elementsFromPoint = () => [status, main, document.body];
    const selection = selectionOf(document, main, { left: 300, top: 0, right: 600, bottom: 60 });
    box(status, 400, 30, 0, 0);
    const area = collectRegions(document, [selection]).areas[0]!;
    expect(area.x).toBeLessThanOrEqual(300);
    expect(area.width).toBeLessThan(500);
  });

  /** A pane that the mask covers completely, with rows inside it. */
  function coveredPane(style: string, rows = 2) {
    document.body.innerHTML = `<main><div style="${style}">${'<p>row</p>'.repeat(rows)}</div></main>`;
    const main = document.querySelector('main')!, pane = document.querySelector('div')!, all = [...document.querySelectorAll('p')];
    box(main, 0, 0, 1200, 800);
    box(pane, 100, 100, 300, 400);
    all.forEach((row, i) => box(row, 100, 100 + i * 5, 300, 5));
    let next = 0;
    document.elementsFromPoint = () => [all[next++ % rows]!, pane, main, document.body];
    const selection = selectionOf(document, main, { left: 90, top: 90, right: 410, bottom: 510 });
    return { pane, rows: all, selection, width: () => collectRegions(document, [selection]).areas[0]!.width };
  }

  it('keeps the drawn part when a pane it covers scrolls its own rows', () => {
    const { rows, width } = coveredPane('overflow-x:auto;overflow-y:auto');
    box(rows[0]!, 100, -200, 300, 5);
    expect(width()).toBeCloseTo(320);
    // A fixed box is not cut off by the pane.
    rows[0]!.style.position = 'fixed';
    expect(width()).toBeCloseTo(1200);
  });

  it('knows which absolute boxes a scrolling pane cuts off', () => {
    const { rows, width } = coveredPane('overflow-x:auto;overflow-y:auto');
    const row = rows[0]!, link = rows[1]!;
    row.append(link);
    link.style.position = 'absolute';
    box(link, 100, -200, 300, 5);
    expect(width()).toBeCloseTo(1200);
    row.style.position = 'relative';
    expect(width()).toBeCloseTo(320);
  });

  it('notices a row that was moved out of a covered pane', () => {
    const { rows, width } = coveredPane('overflow-x:auto;overflow-y:auto');
    document.querySelector('main')!.append(rows[0]!);
    box(rows[0]!, 510, 100, 300, 5);
    expect(width()).toBeCloseTo(1200);
  });

  it('keeps the drawn part when something in a covered box is hidden', () => {
    const { rows, width } = coveredPane('');
    box(rows[0]!, 0, 0, 0, 0);
    expect(width()).toBeCloseTo(320);
  });

  it('measures a covered box once, however many of its rows were replaced', () => {
    const { pane, rows, width } = coveredPane('', 25);
    let measured = 0;
    const added = rows.map(() => {
      const row = document.createElement('p');
      row.getBoundingClientRect = () => { measured++; return new DOMRect(100, 100, 300, 5); };
      return row;
    });
    pane.replaceChildren(...added);
    expect(width()).toBeCloseTo(320);
    expect(measured).toBeLessThanOrEqual(rows.length);
  });

  it('ignores a fixed background behind the element, not a layer above it', () => {
    for (const [above, expected] of [[false, -50 + 110], [true, -50]] as const) {
      document.body.innerHTML = '<div></div><main></main>';
      const main = document.querySelector('main')!, layer = document.querySelector('div')!;
      box(main, 0, 0, 400, 600);
      box(layer, 0, 0, 400, 600);
      document.elementsFromPoint = () => (above ? [layer, main, document.body] : [main, layer, document.body]);
      const selection = selectionOf(document, main, { left: 100, top: 110, right: 300, bottom: 170 });
      box(main, 0, -50, 400, 600);
      expect(collectRegions(document, [selection]).areas[0]!.y).toBeCloseTo(expected);
    }
  });

  it('ignores rows of a list that are cut off where the mask is drawn', () => {
    // The mask is drawn below the list, where its next rows would be.
    document.body.innerHTML = '<main><div style="overflow-x:auto;overflow-y:auto"><b>row</b></div><p>Jane</p></main>';
    const main = document.querySelector('main')!, list = document.querySelector('div')!, row = document.querySelector('b')!, name = document.querySelector('p')!;
    box(main, 0, 0, 900, 600);
    box(list, 0, 0, 900, 200);
    box(row, 0, 220, 900, 40);
    box(name, 100, 220, 300, 40);
    document.elementsFromPoint = () => [name, main, document.body];
    const selection = selectionOf(document, main, { left: 90, top: 210, right: 410, bottom: 270 });
    expect([...selection.under!.keys()]).toEqual([name]);
    // The list scrolls.
    box(row, 0, 120, 900, 40);
    expect(collectRegions(document, [selection]).areas[0]!.width).toBeCloseTo(320);
  });

  it('notices a thin strip of text that another part of the page shows there', () => {
    document.body.innerHTML = '<main><p>row</p></main><aside>Jane</aside>';
    const main = document.querySelector('main')!, row = document.querySelector('p')!, aside = document.querySelector('aside')!;
    box(main, 0, 0, 900, 600);
    box(row, 100, 100, 600, 300);
    box(aside, 300, 210, 60, 300);
    // The rest of it is cut off.
    document.elementsFromPoint = (x, y) => [row, main, ...(x >= 300 && x < 360 && y >= 210 && y < 220 ? [aside] : []), document.body];
    const selection = selectionOf(document, main, { left: 90, top: 90, right: 710, bottom: 410 });
    expect([...selection.under!.keys()]).toEqual([row, aside]);
  });

  it('handles nested components, whose roots also list the elements around them', () => {
    document.body.innerHTML = '<x-app></x-app>';
    const app = document.querySelector('x-app')!;
    const outer = app.attachShadow({ mode: 'open' });
    outer.innerHTML = '<x-card></x-card>';
    const card = outer.querySelector('x-card')!;
    const inner = card.attachShadow({ mode: 'open' });
    inner.innerHTML = '<p>secret</p>';
    const text = inner.querySelector('p')!;
    for (const el of [app, card, text]) box(el, 0, 0, 400, 600);
    document.elementsFromPoint = () => [app, document.body];
    outer.elementsFromPoint = () => [card, app, document.body];
    inner.elementsFromPoint = () => [text, card, app, document.body];
    const selection = selectionOf(document, app, { left: 100, top: 110, right: 300, bottom: 170 });
    expect([...selection.under!.keys()]).toEqual([card, text]);
  });

  describe('on an element that scrolls', () => {
    /** The list scrolled up by 30 pixels, and its rows with it. */
    function scrolled() {
      const drawn = drawnMask();
      drawn.main.style.cssText = 'overflow-x:auto;overflow-y:auto';
      drawn.main.scrollTop = 30;
      box(drawn.first, 0, 70, 400, 40);
      box(drawn.second, 0, 110, 400, 40);
      return drawn;
    }

    it('moves with the rows, and ends where the list ends', () => {
      const { selection } = scrolled();
      const [area] = collectRegions(document, [selection]).areas;
      expect(area).toMatchObject({ x: 100, width: 200, clip: whole });
      expect(area!.y).toBeCloseTo(80);
      expect(area!.height).toBeCloseTo(60);
    });

    it('covers the whole list when a row is not where scrolling takes it', () => {
      const { selection, second } = scrolled();
      box(second, 0, 140, 400, 40);
      expect(collectRegions(document, [selection]).areas).toMatchObject([whole]);
    });

    it('covers the whole element when it scrolls loose text, which cannot be followed', () => {
      const { selection, main } = scrolled();
      main.append('Loose text');
      expect(collectRegions(document, [selection]).areas).toMatchObject([whole]);
      document.body.innerHTML = '<textarea></textarea>';
      const editor = document.querySelector('textarea')!;
      box(editor, 0, 0, 400, 600);
      document.elementsFromPoint = () => [editor, document.body];
      const overText = selectionOf(document, editor, { left: 100, top: 110, right: 300, bottom: 170 });
      expect(collectRegions(document, [overText]).areas).not.toMatchObject([whole]);
      editor.scrollTop = 30;
      expect(collectRegions(document, [overText]).areas).toMatchObject([whole]);
    });

    it('moves with the page when it lies on the page itself', () => {
      const root = document.documentElement;
      Object.defineProperty(document, 'scrollingElement', { configurable: true, value: root });
      document.body.innerHTML = '<p>row</p>';
      const row = document.querySelector('p')!;
      box(root, 0, 0, 400, 3000);
      box(document.body, 0, 0, 400, 100);
      box(row, 0, 120, 400, 40);
      document.elementsFromPoint = () => [row, root];
      try {
        const selection = selectionOf(document, root, { left: 100, top: 110, right: 300, bottom: 170 });
        root.scrollTop = 50;
        box(root, 0, -50, 400, 3000);
        box(document.body, 0, -50, 400, 100);
        box(row, 0, 70, 400, 40);
        const [area] = collectRegions(document, [selection]).areas;
        expect(area!.y).toBeCloseTo(60);
        expect(area!.height).toBeCloseTo(60);
      } finally {
        root.scrollTop = 0;
        delete (document as unknown as Record<string, unknown>).scrollingElement;
        delete (root as unknown as Record<string, unknown>).getBoundingClientRect;
        delete (document.body as unknown as Record<string, unknown>).getBoundingClientRect;
      }
    });
  });

  it('follows the element when the page scrolls', () => {
    const { main, first, second, selection } = drawnMask();
    box(main, 0, -50, 400, 600);
    box(first, 0, 50, 400, 40);
    box(second, 0, 90, 400, 40);
    expect(collectRegions(document, [selection]).areas[0]!.y).toBeCloseTo(60);
  });
});

// Chrome keeps painting a picture of the old page during a view transition,
// after its private fields have left the page.
describe('during a view transition', () => {
  afterEach(() => {
    delete (document as { activeViewTransition?: unknown }).activeViewTransition;
    delete (document as { getAnimations?: unknown }).getAnimations;
  });

  it('refuses to report until the transition is over', () => {
    build('<main>Next page</main>');
    Object.defineProperty(document, 'activeViewTransition', { configurable: true, value: {} });
    expect(() => collectRegions(document, [])).toThrow();
    Object.defineProperty(document, 'activeViewTransition', { configurable: true, value: null });
    expect(collectRegions(document, []).areas).toEqual([]);
  });

  it('notices a transition of only a part of the page', () => {
    build('<main><section><input type="email"></section></main>');
    Object.defineProperty(document, 'activeViewTransition', { configurable: true, value: null });
    Object.defineProperty(Element.prototype, 'activeViewTransition', { configurable: true, writable: true, value: null });
    try {
      const section = document.querySelector('section') as unknown as Element & { activeViewTransition: unknown };
      expect(collectRegions(document, []).areas).toHaveLength(1);
      // The field is already gone while Chrome still shows the old picture.
      section.activeViewTransition = {};
      section.replaceChildren();
      expect(() => collectRegions(document, [])).toThrow();
      expect(() => collectRegions(document, [])).toThrow();
      section.activeViewTransition = null;
      document.getAnimations = () => [{ effect: { pseudoElement: '::view-transition-old(panel)' } }] as unknown as Animation[];
      expect(() => collectRegions(document, [])).toThrow();
      document.getAnimations = () => [];
      expect(collectRegions(document, []).areas).toEqual([]);
    } finally {
      delete (Element.prototype as { activeViewTransition?: unknown }).activeViewTransition;
    }
  });

  it('notices the transition by its animations in older Chrome', () => {
    build('<main>Next page</main>');
    const running = (pseudoElement: string | null) => () => [{ effect: { pseudoElement } }] as unknown as Animation[];
    document.getAnimations = running('::view-transition-old(root)');
    expect(() => collectRegions(document, [])).toThrow();
    document.getAnimations = running('::before');
    expect(() => collectRegions(document, [])).not.toThrow();
  });
});

describe('describing the view', () => {
  it('reports pinch-zoom and when the page was measured', () => {
    document.body.innerHTML = '';
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: { scale: 1.6, offsetLeft: 40, offsetTop: 25 } });
    try {
      const before = Date.now();
      const result = collectRegions(document, []);
      expect(result.zoom).toEqual({ scale: 1.6, x: 40, y: 25 });
      expect(result.at).toBeGreaterThanOrEqual(before);
    } finally {
      Object.defineProperty(window, 'visualViewport', { configurable: true, value: undefined });
    }
  });
});

// Live pictures show the page while it scrolls. To place a mask exactly, the
// recorder needs to know what scrolls with the page, and what is cut off where.
describe('telling how private areas are held', () => {
  const at = (el: Element | null, x: number, y: number, width: number, height: number) => {
    (el as HTMLElement).getBoundingClientRect = () =>
      ({ x, y, left: x, top: y, width, height, right: x + width, bottom: y + height, toJSON() {} }) as DOMRect;
  };
  const SCROLL = 'overflow-x:auto;overflow-y:auto';
  /** The page: a list at (0, 100), 300 x 200, with a password field at (10, 90), 100 x 20. */
  function page(html: string) {
    document.body.innerHTML = html;
    for (const el of document.body.querySelectorAll('*')) at(el, 0, 100, 300, 200);
    const input = document.querySelector('input');
    if (input) at(input, 10, 90, 100, 20);
  }
  const field = '<input type="password">';
  const box = { x: 0, y: 100, width: 300, height: 200 };
  const report = () => collectRegions(document, []);
  const area = () => {
    const { areas } = report();
    expect(areas).toHaveLength(1);
    const { id: _id, added: _added, ...held } = areas[0]!;
    return held;
  };

  it('says nothing special about a field that scrolls with the page', () => {
    page(`<main><p>${field}</p></main>`);
    expect(area()).toEqual({ x: 10, y: 90, width: 100, height: 20 });
  });

  it.each(['fixed', 'sticky'])('marks a field in a %s part of the page', (position) => {
    page(`<header style="position:${position}"><p>${field}</p></header>`);
    expect(area()).toMatchObject({ pinned: true });
  });

  it('gives the box a field scrolls in', () => {
    page(`<div style="${SCROLL}"><p>${field}</p></div>`);
    expect(area()).toEqual({ x: 10, y: 90, width: 100, height: 20, clip: box });
  });

  it('gives what is left of a box inside another box', () => {
    page(`<div id="outer" style="${SCROLL}"><div style="overflow-x:hidden;overflow-y:hidden">${field}</div></div>`);
    at(document.getElementById('outer'), 50, 0, 500, 250);
    expect(area().clip).toEqual({ x: 50, y: 100, width: 250, height: 150 });
  });

  it('knows that an absolute field can leave a box that does not hold it', () => {
    page(`<div style="${SCROLL}"><p style="position:absolute">${field}</p></div>`);
    expect(area().clip).toBeUndefined();
    page(`<div style="position:relative;${SCROLL}"><p style="position:absolute">${field}</p></div>`);
    expect(area().clip).toEqual(box);
  });

  it('knows that an element without a box of its own holds nothing', () => {
    page(`<div style="${SCROLL}"><p style="display:contents;position:relative"><b style="position:absolute">${field}</b></p></div>`);
    expect(area().clip).toBeUndefined();
    page(`<div style="${SCROLL}"><p style="display:contents;position:fixed">${field}</p></div>`);
    expect(area()).toEqual({ x: 10, y: 90, width: 100, height: 20, clip: box });
  });

  it('knows that fixed parts, dialogs and popovers leave every box', () => {
    page(`<div style="${SCROLL}"><p style="position:fixed">${field}</p></div>`);
    expect(area()).toMatchObject({ pinned: true });
    expect(area().clip).toBeUndefined();
    page(`<div style="position:relative;${SCROLL}"><dialog open>${field}</dialog></div>`);
    expect(area()).toMatchObject({ pinned: true });
    expect(area().clip).toBeUndefined();
    page(`<div style="position:relative;${SCROLL}"><p popover="auto" style="position:absolute">${field}</p></div>`);
    expect(area()).toMatchObject({ pinned: true });
    expect(area().clip).toBeUndefined();
  });

  it('keeps the box of a sticky heading inside it', () => {
    page(`<div style="${SCROLL}"><p style="position:sticky">${field}</p></div>`);
    expect(area()).toMatchObject({ pinned: true, clip: box });
  });

  it.each([
    ['the page itself', `<div id="root">${field}</div>`],
    ['an inline element', `<span style="display:inline;${SCROLL}">${field}</span>`],
    ['a table row', `<div style="display:table-row;${SCROLL}">${field}</div>`],
    ['a box that cuts off in its own way', `<div style="overflow-x:clip;overflow-y:clip">${field}</div>`],
    ['a group with a heading on its border', `<fieldset style="${SCROLL}">${field}</fieldset>`],
  ])('does not rely on %s to cut anything off', (_name, html) => {
    page(html);
    document.body.style.cssText = 'overflow-x:hidden;overflow-y:hidden';
    document.documentElement.style.cssText = 'overflow-x:auto;overflow-y:auto';
    try {
      expect(area().clip).toBeUndefined();
    } finally {
      document.body.style.cssText = '';
      document.documentElement.style.cssText = '';
    }
  });

  it('follows content into the part of a component that shows it', () => {
    page(`<div style="${SCROLL}"><section id="host">${field}</section></div>`);
    const host = document.getElementById('host')!;
    host.attachShadow({ mode: 'open' }).innerHTML = '<div style="position:fixed"><slot></slot></div>';
    expect(area()).toMatchObject({ pinned: true });
    expect(area().clip).toBeUndefined();
  });

  it('assumes nothing about content of a component that hides its parts', () => {
    page(`<div style="${SCROLL}"><section id="host">${field}</section></div>`);
    const root = document.getElementById('host')!.attachShadow({ mode: 'closed' });
    root.innerHTML = '<div style="position:fixed"><slot></slot></div>';
    vi.stubGlobal('chrome', { dom: { openOrClosedShadowRoot: (e: HTMLElement) => (e.id === 'host' ? root : null) } });
    try {
      expect(area()).toMatchObject({ pinned: true });
      expect(area().clip).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not cut off a marked region whose content can stick out of the box', () => {
    page(`<div style="${SCROLL}"><section data-sr-redact><p>Private</p></section></div>`);
    expect(area().clip).toEqual(box);
    page(`<div style="${SCROLL}"><section data-sr-redact><p style="position:absolute">Private</p></section></div>`);
    expect(area().clip).toBeUndefined();
    // Something inside the region holds it.
    page(`<div style="${SCROLL}"><section data-sr-redact style="position:relative"><p style="position:absolute">Private</p></section></div>`);
    expect(area().clip).toEqual(box);
    page(`<div style="${SCROLL}"><section data-sr-redact><b style="position:relative"><i><p style="position:absolute">Private</p></i></b></section></div>`);
    expect(area().clip).toEqual(box);
  });

  describe('a list of suggestions', () => {
    /** The list is at (0, 100), 300 x 200. An option at (0, -60) has scrolled out of it. */
    const list = (style: string, option = '<p id="o">ada@example.com</p>') => {
      page(`<input type="email" role="combobox" aria-controls="l"><div id="l" role="listbox" style="${style}">${option}</div>`);
      at(document.getElementById('o'), 0, -60, 300, 30);
      const { id: _id, added: _added, ...held } = report().areas.find((a) => a.id! < 0)!;
      return held;
    };
    const withOption = { x: 0, y: -60, width: 300, height: 360 };

    it('that scrolls is covered as far as it shows, not where its other options would be', () => {
      expect(list(SCROLL)).toEqual(box);
      expect(list(SCROLL, '<p id="o" style="position:relative">Ada<img style="position:absolute"></p>')).toEqual(box);
      expect(list(`position:relative;${SCROLL}`, '<p id="o" style="position:absolute">Ada</p>')).toEqual(box);
    });

    it.each([
      ['does not cut anything off', '', undefined],
      ['cuts off only one way', 'overflow-x:clip;overflow-y:visible', undefined],
      ['has an option that it does not hold', SCROLL, '<p id="o" style="position:absolute">Ada</p>'],
      ['has an option in a fixed place', `position:relative;${SCROLL}`, '<p id="o" style="position:fixed">Ada</p>'],
      ['has a menu that Chrome draws over the page', SCROLL, '<p id="o"><select><option>1</option></select></p>'],
    ])('that %s is covered with every option', (_what, style, option) => {
      expect(list(style, option)).toEqual(withOption);
    });

    it('that is closed is not covered', () => {
      page(`<input type="email" role="combobox" aria-controls="l"><div id="l" role="listbox" style="${SCROLL}"></div>`);
      at(document.getElementById('l'), 0, 0, 0, 0);
      expect(report().areas).toHaveLength(1);
    });
  });

  it('does not cut off a menu that Chrome draws over the page', () => {
    page(`<div style="${SCROLL}"><select autocomplete="cc-exp-month"><option>12</option></select></div>`);
    expect(area().clip).toBeUndefined();
  });

  it('cuts off a drawn mask with the content it lies on', () => {
    page(`<div style="${SCROLL}"><section id="m">Ordinary</section></div>`);
    const element = document.getElementById('m')!;
    const { areas } = collectRegions(document, [selectionOf(document, element)]);
    expect(areas[0]!.clip).toEqual(box);
    // Something else lies under it that is not in the box.
    const elsewhere = { ...selectionOf(document, element), under: new Map([[document.body, { place: box, within: [] }]]) };
    expect(collectRegions(document, [elsewhere]).areas[0]!.clip).toBeUndefined();
  });

  describe('while content is pulled past the end of its box', () => {
    const pulls = new Pulls();
    // Recorded pages do not spring up and down.
    beforeEach(() => document.documentElement.style.setProperty('overscroll-behavior-y', 'none'));
    afterEach(() => {
      pulls.unwatch();
      document.documentElement.removeAttribute('style');
    });
    const scrolls = (selector: string, sizes: Record<string, number>) => {
      const element = document.querySelector(selector)!;
      for (const [name, value] of Object.entries({ scrollWidth: 300, clientWidth: 300, scrollHeight: 200, clientHeight: 200, ...sizes }))
        Object.defineProperty(element, name, { configurable: true, value });
      return element;
    };
    const pull = (selector: string, deltaX: number, deltaY: number) => {
      pulls.watch(window);
      document.querySelector(selector)!.dispatchEvent(new WheelEvent('wheel', { deltaX, deltaY, bubbles: true, composed: true }));
      return collectRegions(document, [], pulls).areas[0]!;
    };

    it('tells how far a field may have moved', () => {
      page(`<div id="b" style="${SCROLL}"><p>${field}</p></div>`);
      scrolls('#b', { scrollHeight: 900 });
      const { slip, clip } = pull('p', 0, -50);
      expect(slip!.down).toBeGreaterThan(30);
      expect(slip!.up).toBe(0);
      // The box itself stays where it is.
      expect(clip).toEqual(box);
    });

    it('moves the box as well when the one around it is pulled', () => {
      page(`<div id="outer" style="${SCROLL}"><div id="b" style="${SCROLL}">${field}</div></div>`);
      at(document.getElementById('outer'), 0, 0, 900, 900);
      scrolls('#outer', { scrollHeight: 900 });
      const { slip, clip } = pull('#outer', 0, -50);
      expect(slip!.down).toBeGreaterThan(30);
      expect(clip!.y).toBe(100);
      expect(clip!.y + clip!.height).toBeGreaterThanOrEqual(300 + 30);
    });

    it('leaves fields in other boxes alone', () => {
      page(`<div id="other" style="${SCROLL}"><p></p></div><div style="${SCROLL}">${field}</div>`);
      scrolls('#other', { scrollHeight: 900 });
      expect(pull('#other', 0, -50).slip).toBeUndefined();
    });

    it('moves every field and every box on the page when a box is pulled sideways', () => {
      page(`<div id="other" style="${SCROLL}"><p></p></div><div style="${SCROLL}">${field}</div>`);
      scrolls('#other', { scrollWidth: 900 });
      const { slip, clip } = pull('p', -50, 0);
      expect(slip!.right).toBeGreaterThan(30);
      expect(clip!.x).toBe(0);
      expect(clip!.width).toBeGreaterThanOrEqual(300 + 30);
    });

    it('does not count the same pull twice for what is in the box', () => {
      page(`<div id="b" style="${SCROLL}"><p>${field}</p></div><input type="password">`);
      scrolls('#b', { scrollWidth: 900 });
      const inside = pull('p', -50, 0).slip!;
      expect(collectRegions(document, [], pulls).areas[1]!.slip).toEqual(inside);
    });

    it('moves what is in a body that scrolls by itself', () => {
      page(`<p>${field}</p>`);
      Object.defineProperty(document, 'scrollingElement', { configurable: true, value: document.documentElement });
      document.documentElement.style.overflow = 'hidden';
      document.body.style.cssText = 'overflow-x:auto;overflow-y:auto';
      scrolls('body', { scrollHeight: 900 });
      try {
        const { slip, clip } = pull('p', 0, -50);
        expect(slip!.down).toBeGreaterThan(30);
        expect(clip).toBeUndefined();
      } finally {
        delete (document as unknown as Record<string, unknown>).scrollingElement;
        for (const name of ['scrollWidth', 'clientWidth', 'scrollHeight', 'clientHeight']) delete (document.body as unknown as Record<string, unknown>)[name];
        document.documentElement.removeAttribute('style');
        document.body.removeAttribute('style');
      }
    });

    it('moves everything when the whole page is pulled', () => {
      page(`<header style="position:fixed">${field}</header>`);
      const root = document.documentElement;
      Object.defineProperty(document, 'scrollingElement', { configurable: true, value: root });
      Object.defineProperty(root, 'scrollWidth', { configurable: true, value: 2000 });
      Object.defineProperty(root, 'clientWidth', { configurable: true, value: 1000 });
      try {
        expect(pull('header', -50, 0).slip!.right).toBeGreaterThan(30);
      } finally {
        delete (document as unknown as Record<string, unknown>).scrollingElement;
        for (const name of ['scrollWidth', 'clientWidth']) delete (root as unknown as Record<string, unknown>)[name];
      }
    });
  });

  describe('the scroll position', () => {
    const view = (pageLeft: number, pageTop: number) =>
      vi.stubGlobal('visualViewport', { pageLeft, pageTop, offsetLeft: 0, offsetTop: 0, scale: 1 });
    const size = (scrollWidth: number, clientWidth: number, scrollHeight = 5000, clientHeight = 700) => {
      for (const [name, value] of Object.entries({ scrollWidth, clientWidth, scrollHeight, clientHeight }))
        Object.defineProperty(document.documentElement, name, { configurable: true, value });
    };
    afterEach(() => {
      vi.unstubAllGlobals();
      for (const name of ['scrollWidth', 'clientWidth', 'scrollHeight', 'clientHeight'])
        delete (document.documentElement as unknown as Record<string, unknown>)[name];
      document.body.style.cssText = '';
    });

    it('is counted from the top left corner of the page', () => {
      page(field);
      view(30, 400);
      size(2000, 1000);
      expect(report().scroll).toEqual({ x: 30, y: 400 });
    });

    it.each([
      ['a right-to-left page', 'direction:rtl', { x: 970, y: 400 }],
      ['vertical Japanese text', 'writing-mode:vertical-rl', { x: 970, y: 400 }],
      ['vertical right-to-left text', 'writing-mode:vertical-lr;direction:rtl', { x: -30, y: 4700 }],
    ])('of %s, which Chrome counts from the other side', (_name, style, scroll) => {
      page(field);
      document.body.style.cssText = style;
      view(-30, 400);
      size(2000, 1000);
      expect(report().scroll).toEqual(scroll);
    });
  });
});
