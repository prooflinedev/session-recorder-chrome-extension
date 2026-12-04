import { Validator, type Schema } from '@cfworker/json-schema';
import type { NetRequestPayload } from '@/lib/session/types';

type Obj = Record<string, unknown>;
const object = (value: unknown): value is Obj =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function matchesPath(template: string, pathname: string) {
  const parts = template.split('/');
  const actual = pathname.split('/');
  return parts.length === actual.length && parts.every((part, i) =>
    /^\{[^{}]+\}$/.test(part) ? !!actual[i] : part === actual[i]);
}

export class ContractOriginRequired extends Error {
  constructor(readonly origin: string) {
    super('Confirm the recorded origin for this relative contract server.');
  }
}

function findOperation(spec: Obj, paths: Obj, request: NetRequestPayload, boundOrigin?: string) {
  const url = new URL(request.url);
  const matches: { operation: Obj; literal: boolean }[] = [];
  let needsOrigin = false;
  for (const [path, item] of Object.entries(paths)) {
    if (!object(item)) continue;
    const operation = item[request.method.toLowerCase()];
    if (!object(operation)) continue;
    const servers = operation.servers ?? item.servers ?? spec.servers ?? [];
    if (!Array.isArray(servers)) throw new Error('Invalid contract servers.');
    for (const server of servers.length ? servers : [{ url: '/' }]) {
      if (!object(server) || typeof server.url !== 'string' || /[{}]/.test(server.url)) continue;
      const relative = /^\/(?!\/)/.test(server.url);
      if (!relative && !/^https?:\/\//i.test(server.url)) continue;
      const base = new URL(server.url, url.origin);
      const route = base.pathname.replace(/\/$/, '') + path;
      if (base.origin !== url.origin || !matchesPath(route, url.pathname)) continue;
      if (relative && boundOrigin !== url.origin) {
        needsOrigin = true;
        continue;
      }
      matches.push({ operation, literal: !path.includes('{') });
      break;
    }
  }
  const literal = matches.filter(match => match.literal);
  const candidates = literal.length ? literal : matches;
  if (!candidates.length && needsOrigin)
    throw new ContractOriginRequired(url.origin);
  if (candidates.length !== 1)
    throw new Error('The recorded server, path and method have no unique contract match.');
  return candidates[0]!.operation;
}

const supported = new Set(['type', 'properties', 'required', 'items', '$ref', 'description', 'title']);
const types = new Set(['object', 'array', 'string', 'integer', 'number', 'boolean', 'null']);

// Translate reachable OpenAPI components into the validator's JSON Schema definitions.
function responseSchema(root: unknown, components: Obj): Schema {
  const defs: Obj = Object.create(null);
  function visit(value: unknown): Obj {
    if (!object(value)) throw new Error('Unsupported schema.');
    const result: Obj = {};
    for (const [key, child] of Object.entries(value)) {
      if (!supported.has(key)) throw new Error(`Unsupported schema keyword: ${key}`);
      result[key] = child;
      if (key === '$ref') {
        const name = typeof child === 'string' && /^#\/components\/schemas\/([a-zA-Z0-9._-]+)$/.exec(child)?.[1];
        if (!name || !Object.hasOwn(components, name)) throw new Error('Unresolved local component reference.');
        result.$ref = '#/$defs/' + name;
        if (!Object.hasOwn(defs, name)) {
          defs[name] = {};
          defs[name] = visit(components[name]);
        }
      } else if (key === 'properties') {
        if (!object(child)) throw new Error('Invalid properties.');
        result.properties = Object.fromEntries(Object.entries(child).map(([name, schema]) => [name, visit(schema)]));
      } else if (key === 'items') {
        result.items = visit(child);
      } else if (key === 'required') {
        if (!Array.isArray(child) || !child.every(name => typeof name === 'string'))
          throw new Error('Invalid required field list.');
      } else if (key === 'type') {
        const names = Array.isArray(child) ? child : [child];
        if (!names.length || !names.every(name => types.has(name))) throw new Error('Invalid schema type.');
      }
    }
    return result;
  }
  return { ...visit(root), $defs: defs } as Schema;
}

export function checkContract(spec: unknown, request: NetRequestPayload, text: string, boundOrigin?: string): string {
  if (!object(spec) || typeof spec.openapi !== 'string' || !/^3\.1\.\d+$/.test(spec.openapi) || !object(spec.paths))
    throw new Error('Select an OpenAPI 3.1 JSON contract.');
  const operation = findOperation(spec, spec.paths, request, boundOrigin);
  if (!object(operation.responses) || !request.status) throw new Error('Missing response status or definition.');
  const response = operation.responses[String(request.status)];
  const mime = (request.responseBody?.mime ?? request.mime ?? '').split(';')[0]!.trim().toLowerCase();
  if (mime !== 'application/json' || !object(response) || !object(response.content) || !object(response.content[mime]))
    throw new Error('No supported JSON response schema for this status and media type.');
  if (text.includes('«redacted»')) throw new Error('The response contains redacted values.');
  const components = object(spec.components) && object(spec.components.schemas) ? spec.components.schemas : {};
  const schema = responseSchema(response.content[mime].schema, components);
  const result = new Validator(schema, '2020-12', false).validate(JSON.parse(text));
  if (result.valid) return 'Selected checks passed.';
  return result.errors.filter(error => ['required', 'type'].includes(error.keyword))
    .map(error => `${error.instanceLocation.slice(1) || '/'}: ${error.error}`).join('\n') || 'The response violates the selected schema.';
}
