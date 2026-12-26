/**
 * Reads the GraphQL operation and its errors from a captured request (pure).
 *
 * A GraphQL API sends every operation through one endpoint, usually
 * `POST /graphql`, so the method and path do not say which operation ran. A
 * failed operation usually still answers HTTP 200, with a top-level `errors`
 * array in the body. The trimmer uses both facts: requests for different
 * operations are not "the same endpoint", and an answer with `errors` is an
 * anomaly even though its status looks fine.
 */

import type { NetBody, NetRequestPayload } from '@/lib/session/types';

export interface GraphQLInfo {
  /** Operation names in request order; several for a batched request. */
  operations: string[];
  /** Entries in the response's top-level `errors` arrays, summed over a batch. */
  errors: number;
  /**
   * True when the response was cut short at capture before its errors could
   * all be counted, so `errors` is a lower bound.
   */
  errorsCut?: boolean;
}

/** Name for an operation that has none, such as `{ viewer { id } }`. */
export const ANONYMOUS_OPERATION = '(anonymous)';

/**
 * Start of a GraphQL document, after optional `#` comments: `{ field`,
 * `query Name {`, `mutation (`, `fragment F on`. Plain text such as
 * "query builder" or a JSON string does not match.
 */
const DOCUMENT_RE =
  /^\s*(?:#[^\n]*\n\s*)*(?:\{\s*[_A-Za-z]|(?:query|mutation|subscription)\b\s*(?:[_A-Za-z][_0-9A-Za-z]*\s*)?[({@]|fragment\s+[_A-Za-z][_0-9A-Za-z]*\s+on\b)/;
/** A named operation at the top level: at the start or after a definition's `}`. */
const NAMED_OPERATION_RE =
  /(?:^|\})\s*(?:#[^\n]*\n\s*)*(?:query|mutation|subscription)\s+([_A-Za-z][_0-9A-Za-z]*)/;
/** A GraphQL Name. Page-supplied text that is not one never becomes a label. */
const NAME_RE = /^[_A-Za-z][_0-9A-Za-z]*$/;
const NAME_IN_TEXT_RE = /"operationName"\s*:\s*"([_A-Za-z][_0-9A-Za-z]*)"/;
/** A cut JSON body that starts a GraphQL document or names a persisted query. */
const CUT_GRAPHQL_RE =
  /"query"\s*:\s*"\s*(?:#|\{|(?:query|mutation|subscription|fragment)\b)|"persistedQuery"\s*:/;
/** A body that starts with its `errors` array, as the spec suggests; ends before `[`. */
const ERRORS_FIRST_RE = /^\s*(\[)?\s*\{\s*"errors"\s*:\s*(?=\[)/;

type ErrorCount = Pick<GraphQLInfo, 'errors' | 'errorsCut'>;

/** Operations and errors of a GraphQL request, or undefined for any other request. */
export function graphqlInfo(p: NetRequestPayload): GraphQLInfo | undefined {
  const operations = requestOperations(p);
  if (!operations) return undefined;
  return { operations, ...responseErrors(p.responseBody) };
}

/** The trimmer's record when present; otherwise read from the bodies. */
export function graphqlOf(p: NetRequestPayload): GraphQLInfo | undefined {
  return p.graphql ?? graphqlInfo(p);
}

/** `GetCart`, or `GetCart, GetUser` for a batch. */
export function operationLabel(info: GraphQLInfo): string {
  return info.operations.join(', ');
}

/** `1 GraphQL error`, `3 GraphQL errors`, or `2+ GraphQL errors` for a lower bound. */
export function graphqlErrorText(info: GraphQLInfo): string {
  const plural = info.errors === 1 && !info.errorsCut ? '' : 's';
  return `${info.errors}${info.errorsCut ? '+' : ''} GraphQL error${plural}`;
}

/**
 * What a report says about a GraphQL response: its errors, or that capture cut
 * it before errors could be ruled out. Undefined when it is known to have none.
 */
export function graphqlErrorNote(info: GraphQLInfo): string | undefined {
  if (info.errors > 0) return graphqlErrorText(info);
  return info.errorsCut ? 'response cut at capture, GraphQL errors may be missing' : undefined;
}

function requestOperations(p: NetRequestPayload): string[] | undefined {
  const fromBody = bodyOperations(p);
  if (fromBody) return fromBody;
  // Only GraphQL over GET puts the request in the query string.
  if (p.method.toUpperCase() !== 'GET') return undefined;
  let params: URLSearchParams;
  try {
    params = new URL(p.url).searchParams;
  } catch {
    return undefined;
  }
  let extensions: unknown;
  try {
    extensions = JSON.parse(params.get('extensions') ?? 'null');
  } catch {
    extensions = null;
  }
  const op = operation({
    operationName: params.get('operationName'),
    query: params.get('query'),
    extensions,
  });
  return op === undefined ? undefined : [op];
}

function bodyOperations(p: NetRequestPayload): string[] | undefined {
  const body = p.requestBody;
  if (!body?.present || body.base64 || typeof body.text !== 'string') return undefined;
  const text = body.text;
  const mime = (body.mime ?? header(p, 'content-type') ?? '').toLowerCase();
  // `application/graphql` sends the document itself.
  if (mime.startsWith('application/graphql') && DOCUMENT_RE.test(text)) {
    return [documentName(text)];
  }
  // Skip parsing JSON bodies that cannot be GraphQL.
  if (!/"(?:query|operationName|extensions)"/.test(text)) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // A body cut short at capture can still name its operation, when it also
    // starts a GraphQL document or carries a persisted-query hash.
    const name = NAME_IN_TEXT_RE.exec(text)?.[1];
    return name !== undefined && CUT_GRAPHQL_RE.test(text) ? [name] : undefined;
  }
  const requests = Array.isArray(value) ? value : [value];
  const operations: string[] = [];
  for (const request of requests) {
    const op = operation(request);
    if (op === undefined) return undefined;
    operations.push(op);
  }
  return operations.length ? operations : undefined;
}

/**
 * The operation of one GraphQL request object. Only a GraphQL document or a
 * persisted-query hash marks it as GraphQL; `operationName` only names it. A
 * search API's `{ "query": "red shoes" }` or a bare `{ "operationName": … }`
 * is not one.
 */
function operation(request: unknown): string | undefined {
  if (!isRecord(request)) return undefined;
  const { operationName, query, extensions } = request;
  const document = typeof query === 'string' && DOCUMENT_RE.test(query);
  const hash = persistedHash(extensions);
  if (!document && hash === undefined) return undefined;
  if (typeof operationName === 'string' && NAME_RE.test(operationName)) {
    return operationName;
  }
  if (document) return documentName(query as string);
  return `persisted ${(hash as string).slice(0, 12)}`;
}

function documentName(document: string): string {
  return NAMED_OPERATION_RE.exec(document)?.[1] ?? ANONYMOUS_OPERATION;
}

function persistedHash(extensions: unknown): string | undefined {
  if (!isRecord(extensions) || !isRecord(extensions.persistedQuery)) return undefined;
  const hash = extensions.persistedQuery.sha256Hash;
  return typeof hash === 'string' && /^[0-9a-f]+$/i.test(hash) ? hash : undefined;
}

function responseErrors(body: NetBody | undefined): ErrorCount {
  if (!body?.present || body.base64 || typeof body.text !== 'string') {
    return { errors: 0 };
  }
  let value: unknown;
  try {
    value = JSON.parse(body.text);
  } catch {
    // A body cut short before any error was seen may still hold some past the
    // cut, so zero is only a lower bound there.
    return (
      leadingErrors(body.text) ??
      (body.truncated ? { errors: 0, errorsCut: true } : { errors: 0 })
    );
  }
  const responses = Array.isArray(value) ? value : [value];
  let count = 0;
  for (const response of responses) {
    if (isRecord(response) && Array.isArray(response.errors)) {
      count += response.errors.length;
    }
  }
  return { errors: count };
}

/**
 * Counts the `errors` array a body cut short at capture starts with, by
 * matching brackets outside strings. When the array closes inside the
 * captured text, its count is exact. When it does not, or later responses of
 * a batch are missing, the count is a lower bound and `errorsCut` says so.
 * Undefined when the body does not start with `errors`, or when no error began
 * before the text ended or the batch went on: that zero is not a count.
 */
function leadingErrors(text: string): ErrorCount | undefined {
  const match = ERRORS_FIRST_RE.exec(text);
  if (!match) return undefined;
  const batch = match[1] !== undefined;
  let depth = 0;
  let entries = 0;
  let inString = false;
  for (let i = match[0].length; i < text.length; i += 1) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i += 1;
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
    } else if (c === '[' || c === '{') {
      depth += 1;
    } else if (c === ']' || c === '}') {
      depth -= 1;
      if (depth === 1) entries += 1;
      if (depth === 0) {
        if (!batch) return { errors: entries };
        break;
      }
    }
  }
  // Cut inside the array: count the entry it was cut in, which did begin.
  const atLeast = entries + (depth > 1 ? 1 : 0);
  return atLeast ? { errors: atLeast, errorsCut: true } : undefined;
}

function header(p: NetRequestPayload, name: string): string | undefined {
  return p.requestHeaders.find((h) => h.name.toLowerCase() === name)?.value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
