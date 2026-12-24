// Tells which fields hold something private: a secret, or a name that somebody
// signs in with. Video masks and recorded text go by the same answer. In doubt
// a field with a word of that kind is private.
import { BANK_WORDS, CODE_WORDS, FOREIGN_NAMES, SECRET_WORDS, simpleWords, words } from '@/lib/privacy/private-words';
import { matches, parentOf } from './shadow';

/**
 * Names of private fields that also count inside a longer word (userpass,
 * cardholder), once ordinary words that contain them are taken out.
 */
const PRIVATE_PART_RE =
  /secret|token|cvv|pass|card|pwd|pswd|(?<!(?<!in)voic)email|senha|contrasena|kennwort|wachtwoord|пароль|密码|密碼|パスワード|비밀번호/i;
const ORDINARY_WORDS_RE = new RegExp([
  'passenger', 'passag(?:eiro|e)', 'passive', 'passion', 'passing', 'passed', 'secretar\\w*', 'cardinal\\w*', 'cardio\\w*',
  '\\b(?:compass|bypass|discard(?:s|ed|ing)?|(?:post|wild|score|flash)cards?)\\b',
  // Cards on a board, and the tokens a language model counts.
  '\\bcards\\b', '\\bcard (?:title|description)\\b', '\\btitle for (?:this|the) card\\b',
  '\\bmax(?:imum)? (?:\\w+ )?tokens?\\b', '\\btokens? (?:limit|count|length|budget)\\b',
].join('|'), 'gi');

/**
 * Names of private fields that must be whole words of the normalized hint (see
 * `words`), so "keyword", "monkey", "spinner", "author" and "businessName"
 * stay unredacted. Video masking covers these fields, so text does too.
 */
const PRIVATE_WORDS_RE = new RegExp(`\\b(?:${[
  ...SECRET_WORDS, '(?<!\\b(?:press|hit|the|any) )key', 'auth(?:orization)?', 'credentials?',
  ...CODE_WORDS, 'mfa', '[2t] ?fa', 'two ?factor', 'pin(?: ?code)?', 'digit \\d+',
  // Sign-in names.
  ...FOREIGN_NAMES, 'e ?mail', 'user ?name', 'uname', 'login(?: ?(?:name|id))?', 'handle', 'identifier', '(?:online|customer|member|upi) ?id',
  '(?:tele)?phone(?! (?:model|type|brand|case))', '(?:mobile|phone|contact|tel) ?(?:number|num|no)', 'tel (?:national|country|area|local)',
  ...BANK_WORDS, 'mm ?yy', 'payment', 'credit ?card', 'bank ?account', '\\d{4}(?: \\d{4}){3}',
].join('|')})\\b`, 'i');

/** In a box for typing this is who signs in. In a list it is somebody to choose, such as who does a task. */
const USER_ID_RE = /\buser ?id\b/i;

/** Names that say it only when there is nothing else: "Search mail" and "userAgent" are ordinary. */
const PRIVATE_NAME_RE = /^(?:(?:txt|tb|input|login|your|my) )?(?:user|usr|mail|mobile|tel|acct)(?: \d+)?$/i;

/** An example of an address, as in the placeholder you@example.com. */
const ADDRESS_RE = /\w@\w+\.\w/;

/** Kinds of `<input>` that nobody types in. */
const UNTYPED = ['checkbox', 'radio', 'submit', 'button', 'reset', 'image', 'range', 'color', 'file'];
export const TYPED_FIELDS = `input${[...UNTYPED, 'hidden'].map((type) => `:not([type=${type} i])`).join('')},textarea`;

/** Text can remain visible inside a sensitive editor after contenteditable becomes false. */
export const TEXT_CONTROLS = 'textarea,select,[contenteditable]';

/** Something that says a field is for finding things. */
const SEARCH_RE = /\b(?:search|query|filter)|^q$/i;

/** What stands beside a field without being its name. */
const NOT_A_NAME = 'a,button,[role=button],[role=link],h1,h2,h3,h4,h5,h6,[role=heading]';
/** The name of a field is not longer than this. */
const MAX_NAME_LENGTH = 40;
/** A name is written at most this many boxes further out than its field. */
const MAX_NAME_DEPTH = 4;

/** Elements between a sign-in name and its password, in a form and without one. */
const MAX_BEFORE_PASSWORD = { form: 500, page: 60 };

/** A code is spread over this many boxes. More of them are a puzzle. */
const CODE_BOXES = { min: 4, max: 12 };

/** Hints that were judged before: a page with many fields is judged again and again. */
const judged = new Map<string, 'private' | 'user' | 'ordinary'>();
const MAX_JUDGED = 5000;

/** `list`: the field is one to choose from, see USER_ID_RE. */
function isSensitiveHint(hint: string, list: boolean): boolean {
  let verdict = judged.get(hint);
  if (!verdict) {
    const split = words(hint);
    const isPrivate =
      [split, simpleWords(hint)].some((text) => PRIVATE_PART_RE.test(text.replace(ORDINARY_WORDS_RE, ' '))) ||
      PRIVATE_WORDS_RE.test(split) || ADDRESS_RE.test(hint);
    verdict = isPrivate ? 'private' : USER_ID_RE.test(split) ? 'user' : 'ordinary';
    if (judged.size >= MAX_JUDGED) judged.clear();
    judged.set(hint, verdict);
  }
  return verdict === 'private' || (verdict === 'user' && !list);
}

export function byId(from: Element, id: string): Element | null {
  const root = from.getRootNode() as Document | ShadowRoot;
  return root.getElementById?.(id) ?? from.ownerDocument.getElementById(id);
}

/** aria-labelledby references can point to any element in the same tree. */
export function ariaLabelsOf(el: Element): Element[] {
  const ids = el.getAttribute('aria-labelledby');
  if (!ids) return [];
  const labels: Element[] = [];
  for (const id of ids.split(/\s+/)) {
    const ref = id && byId(el, id);
    if (ref) labels.push(ref);
  }
  return labels;
}

/** A label's own words, without the choices or text of a control inside it. */
function labelText(label: Element): string {
  if (!label.querySelector('select,textarea,datalist')) return label.textContent ?? '';
  const texts = label.ownerDocument.createTreeWalker(label, NodeFilter.SHOW_TEXT);
  let text = '';
  while (texts.nextNode()) {
    if (!texts.currentNode.parentElement?.closest('select,textarea,datalist')) text += texts.currentNode.nodeValue;
  }
  return text;
}

/** The labels that belong to a field. Chrome walks through the whole page for them. */
const labelsOf = (el: Element): Iterable<Element> => (el as Partial<HTMLInputElement>).labels ?? [];

/** Read the underlying labels without recursively building their descriptors. */
function labelTexts(el: Element, labels = labelsOf(el)): string[] {
  const texts = Array.from(labels, labelText);
  const aria = ariaLabelsOf(el);
  if (aria.length) texts.push(aria.map(labelText).join(' '));
  return texts;
}

/**
 * Fields that are or were for a password: "Show password" makes ordinary text
 * fields of them. The extension's scripts in one page share this list.
 */
const passwords: WeakSet<Element> = ((globalThis as { __prooflinePasswords?: WeakSet<Element> }).__prooflinePasswords ??= new WeakSet());

const typeOf = (el: Element) => (el.getAttribute('type') ?? '').toLowerCase();

export function isPassword(el: Element): boolean {
  if (typeOf(el) === 'password') passwords.add(el);
  return passwords.has(el);
}

/** Remembers fields that stop being for a password, also when nobody asked about them before. */
export function watchPasswords(doc: Document): () => void {
  const shown = new MutationObserver((changes) => {
    for (const { target, oldValue } of changes) if (oldValue?.toLowerCase() === 'password') passwords.add(target as Element);
  });
  shown.observe(doc, { subtree: true, attributeFilter: ['type'], attributeOldValue: true });
  return () => shown.disconnect();
}

/** What a field says about itself. */
function hintsOf(el: Element): string[] {
  return ['name', 'id', 'autocomplete', 'placeholder', 'aria-label'].map((attr) => el.getAttribute(attr) ?? '').filter(Boolean);
}

/** Whether the field, or a label that belongs to it, says that it is private. */
function saysPrivate(el: Element, labels: readonly string[]): boolean {
  return isPassword(el) || ['email', 'tel'].includes(typeOf(el)) || [...hintsOf(el), ...labels].some((hint) => isSensitiveHint(hint, el.localName === 'select'));
}

/** The text of a node, or undefined when it is too long for a name. */
function shortText(node: Node): string | undefined {
  if (node instanceof Text) return node.data.trim().length > MAX_NAME_LENGTH ? undefined : node.data;
  const texts = node.ownerDocument!.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  let text = '';
  while (texts.nextNode()) {
    text = `${text}${texts.currentNode.nodeValue} `.trimStart();
    if (text.trim().length > MAX_NAME_LENGTH) return undefined;
  }
  return text;
}

/** Whether an element is one of these, or has one inside. */
export const has = (el: Element | undefined, selector: string) => !!el && (matches(el, selector) || !!el.querySelector(selector));

/**
 * The name written beside a field that no label belongs to, as in
 * `<td>Login:</td><td><input></td>`: before it, or a label right behind it.
 */
function nameBeside(field: Element): Element | Text | undefined {
  for (let at: Node | null = field, depth = 0; at && depth < MAX_NAME_DEPTH; at = parentOf(at), depth++) {
    if (!(at instanceof Element)) continue;
    if (matches(at, 'form,main,body')) return undefined;
    const names: (Element | Text)[] = [];
    for (let before = at.previousSibling; before; before = before.previousSibling) {
      const element = before instanceof Element ? before : undefined;
      if (!element && !(before instanceof Text)) continue;
      if (element && matches(element, 'select,script,style,template')) continue;
      const text = shortText(before);
      if (text === undefined || has(element, TYPED_FIELDS)) return bestName(names);
      if (!/\p{L}/u.test(text)) continue;
      if (has(element, NOT_A_NAME) || (element instanceof HTMLLabelElement && element.control)) return bestName(names);
      names.push(before as Element | Text);
    }
    if (names.length) return bestName(names);
    const after = at.nextElementSibling;
    if (after instanceof HTMLLabelElement && !after.control && !has(after.nextElementSibling ?? undefined, TYPED_FIELDS)) return after;
    // What is written further out would be the name of all the fields in the box.
    for (let next = after; next; next = next.nextElementSibling) if (has(next, TYPED_FIELDS)) return undefined;
  }
  return undefined;
}

/** A label is a better name than a remark between it and the field. */
const bestName = (names: (Element | Text)[]) => names.find((name) => name instanceof HTMLLabelElement) ?? names[0];

/** Elements besides its labels whose words can say that a field is private. */
export function namesOf(field: Element, labels: Iterable<Element>): Element[] {
  const names = ariaLabelsOf(field);
  if (!names.length && ![...labels].length && matches(field, TYPED_FIELDS)) {
    const name = nameBeside(field);
    if (name) names.push(name instanceof Element ? name : name.parentElement!);
  }
  return names;
}

/** Whether a password comes next. The sign-in name before it can have any name, in any language. */
function isBeforePassword(field: Element): boolean {
  const form = field.closest('form');
  const next = field.ownerDocument.createTreeWalker(form ?? field.getRootNode(), NodeFilter.SHOW_ELEMENT);
  next.currentNode = field;
  for (let left = form ? MAX_BEFORE_PASSWORD.form : MAX_BEFORE_PASSWORD.page; left && next.nextNode(); left--) {
    const other = next.currentNode as Element;
    if (!matches(other, TYPED_FIELDS)) continue;
    if (!isPassword(other)) return false;
    // A form that already has a sign-in name asks for something else here, such as the full name.
    return ![...(form?.querySelectorAll(TYPED_FIELDS) ?? [])]
      .some((known) => known !== field && !isPassword(known) && saysPrivate(known, labelTexts(known)));
  }
  return false;
}

/** Whether a field is one of a row of boxes for one character each. */
function isCodeBox(field: Element): boolean {
  if (field.getAttribute('maxlength') !== '1') return false;
  const boxes = (field.getRootNode() as Document | ShadowRoot).querySelectorAll?.('input[maxlength="1"]').length ?? 0;
  return boxes >= CODE_BOXES.min && boxes <= CODE_BOXES.max;
}

/**
 * True when an element is likely to hold a secret or a sign-in name: its type,
 * its attributes, its label or its place on the page say so. Never for buttons,
 * check boxes and the like, which show nothing that was typed.
 */
export function isSensitiveInput(el: Element, ownLabels?: Iterable<Element>): boolean {
  const input = el.localName === 'input';
  if (input && UNTYPED.includes(typeOf(el))) return false;
  const labels = labelTexts(el, ownLabels);
  if (saysPrivate(el, labels)) return true;
  if (!input && el.localName !== 'textarea') return false;
  const hints = [...hintsOf(el), ...labels].map(words);
  if (hints.some((hint) => PRIVATE_NAME_RE.test(hint)) || isCodeBox(el)) return true;
  if (typeOf(el) === 'search' || hints.some((hint) => SEARCH_RE.test(hint))) return false;
  if (!labels.length) {
    const name = nameBeside(el)?.textContent ?? '';
    if (isSensitiveHint(name, false) || PRIVATE_NAME_RE.test(words(name))) return true;
  }
  return input && isBeforePassword(el);
}
