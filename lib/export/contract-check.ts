import { Validator, type Schema } from '@cfworker/json-schema';
import type { NetRequestPayload } from '@/lib/session/types';

type Obj = Record<string, unknown>;
const object = (value: unknown): value is Obj =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function matchesPath(template: string, pathname: string) {
  const parts = template.split('/');
  const actual = pathname.split('/');
  return parts.length === actual.length && parts.every((part, index) => {
    const value = actual[index]!;
    const parameter = /^([^{}]*)\{[^{}]+\}([^{}]*)$/.exec(part);
    if (!parameter) return part === value;
    const [, prefix, suffix] = parameter;
    return value.length > prefix!.length + suffix!.length && value.startsWith(prefix!) && value.endsWith(suffix!);
  });
}

export class ContractOriginRequired extends Error {
  constructor(readonly origin: string) {
    super('Confirm the recorded origin for this relative contract server.');
  }
}

function findOperation(spec: Obj, paths: Obj, request: NetRequestPayload, boundOrigin?: string) {
  const url = new URL(request.url);
  const matches: { operation: Obj; literal: boolean; confirmed: boolean }[] = [];
  for (const [path, item] of Object.entries(paths)) {
    if (!object(item)) continue;
    const operation = item[request.method.toLowerCase()];
    if (!object(operation)) continue;
    const servers = operation.servers ?? item.servers ?? spec.servers ?? [];
    if (!Array.isArray(servers)) throw new Error('Invalid contract servers.');
    let candidate: { operation: Obj; literal: boolean; confirmed: boolean } | undefined;
    for (const server of servers.length ? servers : [{ url: '/' }]) {
      if (!object(server) || typeof server.url !== 'string') continue;
      const variables = server.variables;
      const address = server.url.replace(/\{([^{}]+)\}/g, (placeholder, name: string) => {
        const variable = object(variables) && Object.hasOwn(variables, name) ? variables[name] : undefined;
        return object(variable) && typeof variable.default === 'string' ? variable.default : placeholder;
      });
      if (/[{}]/.test(address)) continue;
      const relative = /^\/(?!\/)/.test(address);
      if (!relative && !/^https?:\/\//i.test(address)) continue;
      let base: URL;
      try { base = relative ? new URL(address, url.origin) : new URL(address); }
      catch { continue; }
      const route = base.pathname.replace(/\/$/, '') + path;
      if (base.origin !== url.origin || !matchesPath(route, url.pathname)) continue;
      const confirmed = !relative || boundOrigin === url.origin;
      if (candidate) candidate.confirmed ||= confirmed;
      else candidate = { operation, literal: !path.includes('{'), confirmed };
    }
    if (candidate) matches.push(candidate);
  }
  const literal = matches.filter(match => match.literal);
  const candidates = literal.length ? literal : matches;
  if (candidates.length !== 1)
    throw new Error('The recorded server, path and method have no unique contract match.');
  if (!candidates[0]!.confirmed) throw new ContractOriginRequired(url.origin);
  return candidates[0]!.operation;
}

const supported = new Set(['type', 'properties', 'required', 'items', '$ref', 'description', 'title']);
const types = new Set(['object', 'array', 'string', 'integer', 'number', 'boolean', 'null']);

// Translate reachable OpenAPI components into the validator's JSON Schema definitions.
function responseSchema(root: unknown, components: Obj): Schema {
  const defs: Obj = Object.create(null);
  const active = new Set<string>();
  let nodes = 0;
  function visit(value: unknown, depth = 0): Obj {
    if (depth > 64 || ++nodes > 10000)
      throw new Error('The response schema exceeds the supported complexity limit.');
    if (!object(value)) throw new Error('Unsupported schema.');
    const result: Obj = {};
    for (const [key, child] of Object.entries(value)) {
      if (!supported.has(key)) throw new Error(`Unsupported schema keyword: ${key}`);
      result[key] = child;
      if (key === '$ref') {
        const name = typeof child === 'string' && /^#\/components\/schemas\/([a-zA-Z0-9._-]+)$/.exec(child)?.[1];
        if (!name || !Object.hasOwn(components, name)) throw new Error('Unresolved local component reference.');
        result.$ref = '#/$defs/' + name;
        if (active.has(name)) throw new Error('Recursive component schemas are not supported.');
        // Count every reachable path against the expanded schema budget.
        active.add(name);
        defs[name] = visit(components[name], depth + 1);
        active.delete(name);
      } else if (key === 'properties') {
        if (!object(child)) throw new Error('Invalid properties.');
        result.properties = Object.fromEntries(Object.entries(child).map(([name, schema]) => [name, visit(schema, depth + 1)]));
      } else if (key === 'items') {
        result.items = visit(child, depth + 1);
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
  const response = operation.responses[String(request.status)]
    ?? operation.responses[`${Math.floor(request.status / 100)}XX`]
    ?? operation.responses.default;
  const mime = (request.responseBody?.mime ?? request.mime ?? '').split(';')[0]!.trim().toLowerCase();
  if (!(mime === 'application/json' || /^application\/[a-z0-9!#$&^_.+-]+\+json$/.test(mime)) || !object(response) || !object(response.content))
    throw new Error('No supported JSON response schema for this status and media type.');
  const content = response.content[mime] ?? response.content['application/*'] ?? response.content['*/*'];
  if (!object(content)) throw new Error('No supported JSON response schema for this status and media type.');
  if (request.responseBody?.redacted === true) throw new Error('The response contains redacted values.');
  const components = object(spec.components) && object(spec.components.schemas) ? spec.components.schemas : {};
  const schema = responseSchema(content.schema, components);
  const data: unknown = JSON.parse(text);
  const pending: { value: unknown; depth: number }[] = [{ value: data, depth: 0 }];
  let count = 0;
  while (pending.length) {
    const current = pending.pop()!;
    if (current.depth > 64 || ++count > 100000)
      throw new Error('The response exceeds the supported complexity limit.');
    // Older recordings lack provenance. Preserve the conservative check for
    // exact marker values, but do not mistake property names or longer strings for redaction.
    if (request.responseBody?.redacted === undefined && current.value === '«redacted»')
      throw new Error('The response may contain redacted values.');
    if (current.value && typeof current.value === 'object') {
      for (const value of Object.values(current.value)) pending.push({ value, depth: current.depth + 1 });
    }
  }
  const result = new Validator(schema, '2020-12', false).validate(data);
  if (result.valid) return 'Selected checks passed.';
  return result.errors.filter(error => ['required', 'type'].includes(error.keyword))
    .map(error => `${error.instanceLocation.slice(1) || '/'}: ${error.error}`).join('\n') || 'The response violates the selected schema.';
}
