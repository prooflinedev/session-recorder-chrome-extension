// Chrome's own warning about a field, such as "'jane.doe' is missing an '@'".
// It repeats what was typed, and Chrome draws it over the page: no element shows
// that it is there. This tells when it can be there, and everywhere it can be.
import { isInside } from '@/lib/dom/shadow';
import { deepActiveElement } from '@/lib/dom/suggestions';
import { overlap } from './holds';
import type { Area } from './mask-plan';

/** Chrome lets it fade away for 134 ms. */
const FADES_MS = 200;
/**
 * Its looks, in page pixels: the font, the height of a line, what is around the text (icon, padding, arrow, shadow),
 * and how narrow it gets at the right edge. Fonts differ between computers, so the sizes are on the safe side.
 */
const FONT = 14, LINE = 22, BESIDE_TEXT = 50, AROUND_TEXT = 44, SHADOW = 8, NARROWEST = 200;

type Field = Element & Partial<Pick<HTMLInputElement, 'validity' | 'validationMessage'>>;
type Warning = {
  field: Field;
  /** Everywhere it can be. Unknown while its text cannot hold what was typed. */
  area?: Area;
  /** When it has faded away. */
  until?: number;
};

/** There is never more than one. */
let warning: Warning | undefined;

/** The other texts, such as "Please fill out this field.", are always the same. Only a component does not say which it is. */
const canRepeat = ({ validity }: Field) =>
  !validity || validity.typeMismatch || validity.stepMismatch || validity.customError;

function onInvalid(event: Event): void {
  const field = event.composedPath()[0] as Field;
  // If the page lets it, Chrome goes to the field at once and draws its warning with the next picture.
  requestAnimationFrame(() => {
    const active = deepActiveElement(field.ownerDocument);
    if (event.defaultPrevented || !active || !isInside(active, field)) return;
    const shown: Warning = (warning = { field });
    field.addEventListener('blur', () => { shown.until ??= performance.now() + FADES_MS; }, { once: true });
  });
}

/** Notes which fields Chrome warns about. A component keeps the event to itself, and so does a frame. */
export function watchWarnings(root: Document | ShadowRoot): void {
  root.addEventListener('invalid', onInvalid, true);
}

/**
 * The field with a warning that can repeat what was typed into it, and everywhere that warning can be.
 * `placeOf`: where a field can be seen in the window.
 */
export function currentWarning(view: Window, placeOf: (field: Element) => Area): { field: Element; area: Area } | undefined {
  if (!warning) return undefined;
  const { field } = warning;
  const { offsetLeft: x = 0, offsetTop: y = 0, scale = 1 } = view.visualViewport ?? {};
  const screen = { x, y, width: view.innerWidth / scale, height: view.innerHeight / scale };
  const seen = overlap(placeOf(field), screen);
  // Chrome takes it away then, and does not show it again by itself.
  if (!field.isConnected || field.validity?.valid || !seen.width || !seen.height) warning.until ??= performance.now() + FADES_MS;
  // While it fades it stays where it was.
  if (warning.until === undefined || !warning.area) warning.area = canRepeat(field) ? areaBeside(field, seen, screen, view.innerWidth / 2) : undefined;
  const { area, until = Infinity } = warning;
  if (performance.now() >= until) warning = undefined;
  return warning && area && { field, area };
}

function widthOf(text: string): number {
  const context = typeof OffscreenCanvas === 'undefined' ? null : new OffscreenCanvas(1, 1).getContext('2d');
  if (!context) return text.length * FONT;
  context.font = `${FONT}px system-ui`;
  return context.measureText(text).width;
}

/** `seen`: the part of the field that is on the screen. `width`: the most that the warning takes. */
function areaBeside({ validationMessage = '' }: Field, seen: Area, screen: Area, width: number): Area {
  // It is centred on the field, as far as the edges let it.
  const right = screen.x + screen.width;
  const centre = seen.x + seen.width / 2;
  const x = Math.min(Math.max(centre - width / 2, screen.x), right - width);
  const line = Math.max(Math.min(width, 2 * (right - centre)), NARROWEST) - BESIDE_TEXT;
  const lines = validationMessage.split('\n').map(widthOf)
    // Two lines after each other are always longer than one.
    .reduce((sum, text) => sum + (text <= line ? 1 : 1 + Math.floor((2 * text) / line)), 0);
  const height = AROUND_TEXT + lines * LINE;
  // It is below the field if there is room for it.
  const above = screen.y + screen.height - (seen.y + seen.height) < height;
  return {
    x: x - SHADOW,
    y: above ? seen.y - height : seen.y,
    width: width + 2 * SHADOW,
    height: seen.height + (above ? 2 : 1) * height,
  };
}
