// Hides private values in parsed JSON and keeps everything that is evidence:
// its structure, flags, counts, and what a server says is wrong with a value.
import { words } from '@/lib/privacy/private-words';
import { EMAIL_IN_TEXT, isPrivateValue, PERSONAL_KEY_PATTERN, type PrivateKeys } from './private-keys';

/** Marker substituted for any redacted value. */
export const REDACTED = '«redacted»';

/** Keys whose value lists people, perhaps in groups: usernames, emails. */
const PEOPLE_LIST_KEY = /(?:mails|names|identifiers|hints)$/i;
/** Keys whose value holds a record per person: byEmail, usernameToId, email_map. */
const PEOPLE_MAP_KEY = /by_?(?:e-?mail|user_?name|identifier)$|_to_|_(?:map|lookup|index)$/i;
const PEOPLE_MAP_CAMEL_KEY = /[a-z](?:To[A-Z]|(?:Map|Lookup|Index)$)/;

/** Whether the keys inside a value are people: in a list also below a group, in a map only once. */
type People = 'list' | 'map' | undefined;

function peopleUnder(key: string): People {
  if (PEOPLE_MAP_KEY.test(key) || PEOPLE_MAP_CAMEL_KEY.test(key)) return 'map';
  return PEOPLE_LIST_KEY.test(key) ? 'list' : undefined;
}

/** An address anywhere in a key, also "Jane <jane@x.com>" or one without a public domain. */
const HAS_ADDRESS = /[^\s@]@[^\s@]/;

/** Fields that show an object in a list is a record, not a set of names. */
const RECORD_KEY = /^(?:(?:first|last|full|display)?_?name|role)$/i;

/** Key names that say what a value is, also in a list of people. */
const STRUCTURE_KEY =
  /^(?:id|type|kind|label|e-?mail|user_?name|identifier|value|values|items|data|results|count|total|(?:is_?)?(?:primary|default|verified|confirmed|valid|active|enabled|disabled|public|visible)|status|state|none|address|domain|(?:created|updated|verified)_?at)$/i;

/** What a server says is wrong. */
const ERRORS = /\b(?:errors?|violations|issues)$/i;
/** Where it says so. Anything else beside it can be the wrong value itself. */
const MESSAGE = /^(?:(?:error )?(?:message|code)|msg|error|reason|type|kind|rule|description|detail|title)$/i;
/** `too_short`, `ERR_INVALID`. */
const ERROR_CODE = /^[a-z]+(?:[_.-][a-z]+)*$/i;

/** Where a list of fields says which field a value belongs to: { name: 'password', value: '…' }. */
const FIELD_NAME_KEYS = ['name', 'key', 'field', 'path', 'param', 'property', 'id', 'loc', 'type'];
const FIELD_VALUE = /^(?:values?|content|input|received|actual|rejected ?value)$/i;

/** Lists of sessions can be talks at a conference. The ids of those of a user are secret. */
const SESSIONS = /sessions$/i;
const ID_KEY = /^_?(?:id|sid|key|uuid|guid)$/i;

/** What is known about a value from what it is in. */
type Inside = {
  /** Strings and numbers are private here. */
  personal?: boolean;
  people?: People;
  errors?: boolean;
  sessions?: boolean;
  parent?: string;
};
type Result = { value: unknown; redacted: boolean };

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** `text`: hides private values within a string that holds something else, such as JSON or an address. */
export function redactJson(value: unknown, keys: PrivateKeys, text: (value: string) => string, inside: Inside = {}): Result {
  const hidden: Result = { value: REDACTED, redacted: true };
  const next = (inner: unknown, more: Inside) => redactJson(inner, keys, text, more);

  if (Array.isArray(value)) {
    let redacted = false;
    const list = value.map((item) => {
      const isRecord = isObject(item) && Object.keys(item).some((key) => STRUCTURE_KEY.test(key) || RECORD_KEY.test(key));
      const r = next(item, { ...inside, people: isRecord ? undefined : inside.people });
      if (r.redacted) redacted = true;
      return r.value;
    });
    return { value: list, redacted };
  }

  if (isObject(value)) {
    const names = Object.keys(value);
    const signsIn = keys.signsIn(names);
    const field = FIELD_NAME_KEYS.map((key) => value[key]).find((name) => (typeof name === 'string' || Array.isArray(name)) && keys.kindOf(String(name), ''));
    let redacted = false;
    let hiddenKeys = 0;
    const obj: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
      const isPersonal = PERSONAL_KEY_PATTERN.test(key);
      const isAddress = HAS_ADDRESS.test(key);
      const isStructure = STRUCTURE_KEY.test(key);
      let name = key;
      if (inside.personal && (isAddress || (inside.people && !isStructure))) {
        hiddenKeys += 1;
        name = hiddenKeys === 1 ? REDACTED : `${REDACTED} ${hiddenKeys}`;
      }
      const single = typeof val !== 'object' || val === null;
      const split = words(key);
      const errors = ERRORS.test(split) || (inside.errors && (!inside.personal || MESSAGE.test(split)));
      // Something with only numbers inside counts: prompt_tokens_details.
      const counts = isObject(val) && /tokens/i.test(key) && Object.values(val).every((count) => typeof count === 'number');
      const kind = counts ? undefined : single ? keys.kindOf(key, val, inside.parent) : keys.kind(key, inside.parent);
      const beside = (single && signsIn(key)) || (field !== undefined && FIELD_VALUE.test(split)) ||
        (inside.sessions && typeof val === 'string' && ID_KEY.test(key));
      const sessions = kind === 'secret' && SESSIONS.test(key) && Array.isArray(val) && val.length > 0 && val.every(isObject);

      let r: Result;
      if ((typeof val === 'boolean' || val === null) && !keys.isAdded(key)) r = { value: val, redacted: false };
      else if (beside || (kind === 'secret' && !sessions && !errors)) r = hidden;
      else {
        // A list can have groups of people, and both can have wrappers such as "data" around the names.
        const keepsPeople = isStructure || (inside.people === 'list' && !isAddress);
        r = next(val, {
          personal: inside.personal || kind === 'personal' || (kind === 'secret' && !sessions) || (kind === 'value' && !isObject(val)),
          people: (name === key && isPersonal && peopleUnder(key)) || (keepsPeople ? inside.people : undefined),
          errors, sessions, parent: key,
        });
      }
      if (r.redacted || name !== key) redacted = true;
      obj[name] = r.value;
    }
    return { value: obj, redacted };
  }

  if (typeof value === 'number') return inside.personal || isPrivateValue(String(value)) ? hidden : { value, redacted: false };
  if (typeof value !== 'string') return { value, redacted: false };
  if (isPrivateValue(value)) return hidden;
  if (!inside.personal) {
    const clean = text(value);
    return { value: clean, redacted: clean !== value };
  }
  if (!inside.errors || !(/\s/.test(value) || ERROR_CODE.test(value))) return hidden;
  const clean = text(value.replace(EMAIL_IN_TEXT, REDACTED));
  return { value: clean, redacted: clean !== value };
}
