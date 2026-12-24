// Tells what somebody types into private fields, so that it can be taken out of
// everything that is recorded: requests, answers, messages and addresses.
import type { TypedValue } from '@/lib/capture/typed';
import { hasPrivateText } from './descriptor';
import { isSensitiveInput, TYPED_FIELDS } from './private-fields';
import { matches } from './shadow';
import { deepActiveElement } from './suggestions';

/** With these the person goes on to something else, or sends what they typed. */
const DONE = ['pointerdown', 'click', 'keydown', 'change', 'focusout', 'submit'] as const;
/** One click causes several of them. */
const AGAIN_MS = 1000;
/** A page with more filled fields is a table. */
const MAX_FIELDS = 300;

const isField = (el: unknown): el is Element => el instanceof Element && matches(el, `${TYPED_FIELDS},[contenteditable]:not([contenteditable=false i])`);
const valueOf = (el: Element): string => ('value' in el ? String(el.value) : (el as HTMLElement).innerText ?? el.textContent ?? '').trim();
/** The name of the site is in every address. */
const isPublic = (value: string) => location.hostname.includes(value.toLowerCase());
/** The person can still be in the field where it happens. Chrome itself reports a change only when they are done. */
const isInside = (e: Event) => e.type === 'pointerdown' || e.type === 'click' || (e.type === 'change' && !e.isTrusted);

const codeGroup = (field: Element) => field.closest('fieldset,[role=group],form') ?? field.getRootNode() as Document | ShadowRoot;
const isBox = (field: Element) => field.getAttribute('maxlength') === '1';

/** A code is read in box order, even after a correction or partial autofill. */
function codesIn(fields: Iterable<Element>, active?: Element): string[] {
  // Keep explicit boxes separate from e.g. a one-letter username. Some codes have no maxlength.
  const explicit = new Map<Node, Element[]>(), inferred = new Map<Node, Element[]>();
  for (const field of fields) {
    if (valueOf(field).length !== 1) continue;
    const groups = isBox(field) ? explicit : inferred;
    const group = codeGroup(field);
    const boxes = groups.get(group) ?? [];
    boxes.push(field);
    groups.set(group, boxes);
  }
  const codes: string[] = [];
  for (const boxes of [...explicit.values(), ...inferred.values()]) {
    if (active && !boxes.includes(active)) continue;
    boxes.sort((a, b) => a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
    codes.push(boxes.map(valueOf).join(''));
  }
  return codes;
}

/** Returns a function that stops it. */
export function watchTyping(doc: Document, send: (values: TypedValue[]) => void): () => void {
  /** Private fields somebody typed into, also inside components, where a search of the page does not find them. */
  const typedInto = new Set<Element>();
  let last = { values: '', at: 0 };

  const onInput = (e: Event) => {
    const inner = e.composedPath()[0];
    const field = isField(inner) ? inner : deepActiveElement(doc);
    if (!isField(field) || !(typedInto.has(field) || isSensitiveInput(field) || hasPrivateText(field))) return;
    typedInto.add(field);
    let value = valueOf(field);
    if (value.length === 1) {
      // A page can submit on the last input, before a click or focus change.
      const boxes = new Set(typedInto);
      if (isBox(field)) {
        for (const box of codeGroup(field).querySelectorAll('input[maxlength="1"]')) {
          if (!boxes.has(box) && isField(box) && valueOf(box) && isSensitiveInput(box)) boxes.add(box);
        }
      }
      value = codesIn(boxes, field)[0] ?? value;
    }
    if (value && !isPublic(value)) send([{ value, settled: false }]);
  };

  /** `open`: the field the person is still in. */
  const readAll = (open?: Element) => {
    const filled = [...doc.querySelectorAll(TYPED_FIELDS)].filter((field) => !typedInto.has(field) && valueOf(field)).slice(0, MAX_FIELDS);
    const fields = [...filled.filter((field) => isSensitiveInput(field) || hasPrivateText(field)), ...typedInto];
    const values = fields.map((field) => ({ value: valueOf(field), settled: field !== open })).filter(({ value }) => value && !isPublic(value));
    // Assemble before checking the hostname, which can contain individual digits.
    for (const code of codesIn(fields)) if (code.length > 1 && !isPublic(code)) values.push({ value: code, settled: true });
    for (const field of typedInto) if (!field.isConnected) typedInto.delete(field);
    const key = JSON.stringify(values);
    if (!values.length || (key === last.values && Date.now() - last.at < AGAIN_MS)) return;
    last = { values: key, at: Date.now() };
    send(values);
  };
  const onDone = (e: Event) => {
    if (e instanceof KeyboardEvent && e.key !== 'Enter') return;
    const inner = e.composedPath()[0];
    const open = isInside(e) && isField(inner) ? inner : undefined;
    readAll(open);
    // The page itself can complete a value now, for example with a suggestion.
    setTimeout(() => readAll(open === deepActiveElement(doc) ? open : undefined));
  };

  doc.addEventListener('input', onInput, true);
  for (const kind of DONE) doc.addEventListener(kind, onDone, true);
  readAll();
  return () => {
    doc.removeEventListener('input', onInput, true);
    for (const kind of DONE) doc.removeEventListener(kind, onDone, true);
  };
}
