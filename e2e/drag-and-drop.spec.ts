import { test, expect, dispatch, tabIdForUrl } from './support';

test('records what was dragged and where it was dropped', async ({ context, background }) => {
  const page = await context.newPage();
  await page.goto('/');
  // Two boxes that swap their text on drop, like a sortable board, and a box
  // that is removed from the page when it is dropped.
  await page.evaluate(() => {
    document.body.innerHTML =
      '<div id="a" draggable="true">A</div><div id="b" draggable="true">B</div>' +
      '<div id="done" draggable="true">Done card</div><div id="nowhere">No drop here</div>';
    let from: HTMLElement;
    for (const id of ['a', 'b', 'done']) {
      const box = document.getElementById(id)!;
      box.addEventListener('dragstart', () => (from = box));
      box.addEventListener('dragover', (e) => e.preventDefault());
      box.addEventListener('drop', (e) => {
        e.preventDefault();
        if (from.id === 'done') return from.remove();
        [from.textContent, box.textContent] = [box.textContent, from.textContent];
      });
    }
  });
  const tabId = await tabIdForUrl(background, 'http://localhost:5319');
  const started = await dispatch<any>(background, { kind: 'session/start', tabId });
  await page.waitForTimeout(800);

  await page.dragAndDrop('#a', '#b');
  await expect(page.locator('#b')).toHaveText('A');
  await page.dragAndDrop('#done', '#a');
  await expect(page.locator('#done')).toHaveCount(0);
  await page.dragAndDrop('#b', '#nowhere');
  await page.waitForTimeout(500);
  await dispatch(background, { kind: 'session/stop' });

  const { events } = await dispatch<any>(background, { kind: 'events/get', sessionId: started.session.id });
  const drags = events
    .filter((e: any) => e.type === 'drag')
    .map((e: any) => [e.payload.source.text, e.payload.target?.text, e.payload.dropped]);
  expect(drags).toEqual([
    ['A', 'B', true],
    ['Done card', 'B', true],
    ['A', undefined, false],
  ]);
});
