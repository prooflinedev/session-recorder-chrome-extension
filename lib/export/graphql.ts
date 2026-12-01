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
  /**
   * Entries in the response's top-level `errors` arrays, summed over a batch.
   * A response cut short at capture counts 1 when it starts with `errors`.
   */
  errors: number;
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
const ERRORS_FIRST_RE = /^\s*\[?\s*\{\s*"errors"\s*:\s*\[\s*[^\]\s]/;

/** Operations and errors of a GraphQL request, or undefined for any other request. */
export function graphqlInfo(p: NetRequestPayload): GraphQLInfo | undefined {
  const operations = requestOperations(p);
  if (!operations) return undefined;
  return { operations, errors: responseErrors(p.responseBody) };
}

/** The trimmer's record when present; otherwise read from the bodies. */
export function graphqlOf(p: NetRequestPayload): GraphQLInfo | undefined {
  return p.graphql ?? graphqlInfo(p);
}

/** `GetCart`, or `GetCart, GetUser` for a batch. */
export function operationLabel(info: GraphQLInfo): string {
  return info.operations.join(', ');
}

/** `1 GraphQL error`, `3 GraphQL errors`. */
export function graphqlErrorText(errors: number): string {
  return `${errors} GraphQL error${errors === 1 ? '' : 's'}`;
}

function requestOperations(p: NetRequestPayload): string[] | undefined {
  const fromBody = bodyOperations(p);
  if (fromBody) return fromBody;
  // GraphQL over GET puts the request in the query string.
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
    // A body cut short at capture can still name its operation.
    const name = NAME_IN_TEXT_RE.exec(text)?.[1];
    return name === undefined ? undefined : [name];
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
 * The operation of one GraphQL request object. Only `operationName`, a
 * persisted-query hash or a GraphQL document marks it as GraphQL, so a search
 * API's `{ "query": "red shoes" }` is not one.
 */
function operation(request: unknown): string | undefined {
  if (!isRecord(request)) return undefined;
  const { operationName, query, extensions } = request;
  const document = typeof query === 'string' && DOCUMENT_RE.test(query);
  const hash = persistedHash(extensions);
  if (typeof operationName === 'string' && NAME_RE.test(operationName)) {
    if (document || hash !== undefined || query === undefined || query === null) {
      return operationName;
    }
    return undefined;
  }
  if (document) return documentName(query as string);
  if (hash !== undefined) return `persisted ${hash.slice(0, 12)}`;
  return undefined;
}

function documentName(document: string): string {
  return NAMED_OPERATION_RE.exec(document)?.[1] ?? ANONYMOUS_OPERATION;
}

function persistedHash(extensions: unknown): string | undefined {
  if (!isRecord(extensions) || !isRecord(extensions.persistedQuery)) return undefined;
  const hash = extensions.persistedQuery.sha256Hash;
  return typeof hash === 'string' && /^[0-9a-f]+$/i.test(hash) ? hash : undefined;
}

function responseErrors(body: NetBody | undefined): number {
  if (!body?.present || body.base64 || typeof body.text !== 'string') return 0;
  let value: unknown;
  try {
    value = JSON.parse(body.text);
  } catch {
    // The spec suggests serializing `errors` first, so a cut body can still show it.
    return ERRORS_FIRST_RE.test(body.text) ? 1 : 0;
  }
  const responses = Array.isArray(value) ? value : [value];
  let count = 0;
  for (const response of responses) {
    if (isRecord(response) && Array.isArray(response.errors)) {
      count += response.errors.length;
    }
  }
  return count;
}

function header(p: NetRequestPayload, name: string): string | undefined {
  return p.requestHeaders.find((h) => h.name.toLowerCase() === name)?.value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
