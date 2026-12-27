import { expect, type Page, type Worker } from '@playwright/test';

/** Inspect layout and text in Chrome's isolated extension world. The page sees
 * only the host. Drive controls with real browser mouse and keyboard input. */
export function annotationControls(page: Page, background: Worker, tabId: number, markup = false) {
  const id = markup ? '__session_recorder_annotation_host__' : '__session_recorder_point_annotation_host__';
  const inspect = (selector: string, watchFor?: string) =>
    background.evaluate(async ({ tabId, id, selector, watchFor }) => {
      const [frame] = await chrome.scripting.executeScript({
        target: { tabId },
        args: [id, selector, watchFor ?? null],
        func: (id: string, selector: string, watchFor: string | null) => {
          const host = document.getElementById(id);
          const root = host && chrome.dom.openOrClosedShadowRoot(host);
          const el = root?.querySelector<HTMLElement>(selector);
          if (!el || !el.getClientRects().length) return null;
          const { x, y, width, height } = el.getBoundingClientRect();
          const field = el instanceof HTMLTextAreaElement ? el : undefined;
          if (field && watchFor !== null) {
            const start = Date.now();
            const check = () => {
              if (field.value.includes(watchFor)) field.dataset.renderedAt = String(Date.now());
              else if (field.isConnected && Date.now() - start < 15000) setTimeout(check, 1);
            };
            check();
          }
          return {
            x, y, width, height,
            outline: getComputedStyle(el).outlineStyle,
            pressed: el.getAttribute('aria-pressed'),
            text: el.textContent,
            value: field?.value,
            renderedAt: Number(field?.dataset.renderedAt),
          };
        },
      });
      return frame?.result;
    }, { tabId, id, selector, watchFor });

  const comment = 'textarea[aria-label="Comment"]';
  const click = async (selector: string) => {
    await expect.poll(() => inspect(selector)).toBeTruthy();
    const box = (await inspect(selector))!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  };
  return {
    inspect,
    click,
    value: async () => (await inspect(comment))?.value,
    status: async () => (await inspect('[role="status"]'))?.text,
    watch: (text: string) => inspect(comment, text),
    renderedAt: async () => (await inspect(comment))!.renderedAt,
    press: async (key: string) => {
      await click(comment);
      await page.keyboard.press(key);
    },
    fill: async (text: string) => {
      await click(comment);
      await page.keyboard.press('ControlOrMeta+a');
      if (text) await page.keyboard.insertText(text);
      else await page.keyboard.press('Backspace');
    },
  };
}
