import { describe, expect, it } from 'vitest';
import { checkContract, ContractOriginRequired } from './contract-check';
import type { NetRequestPayload } from '@/lib/session/types';

const request: NetRequestPayload = {
  requestId: '1', method: 'POST', url: 'https://example.test/orders',
  status: 200, mime: 'application/json', requestHeaders: [], responseHeaders: [],
};
const spec = {
  openapi: '3.1.0', servers: [{ url: 'https://example.test' }],
  paths: { '/orders': { post: { responses: { '200': { content: {
    'application/json': { schema: { $ref: '#/components/schemas/Order' } },
  } } } } } },
  components: { schemas: { Order: { type: 'object', required: ['orderId'], properties: { orderId: { type: 'string' } } } } },
};

describe('recorded response contract check', () => {
  it('reports an invalid field and accepts a matching response', () => {
    expect(checkContract(spec, request, '{"orderId":null}')).toMatch(/\/orderId:.*null.*string/);
    expect(checkContract(spec, request, '{"orderId":"123"}')).toBe('Selected checks passed.');
  });
  it('refuses redacted values and unsupported constraints', () => {
    expect(() => checkContract(spec, request, '{"orderId":"«redacted»"}')).toThrow('redacted');
    const unsupported = structuredClone(spec) as any;
    unsupported.components.schemas.Order.properties.orderId.pattern = '^a';
    expect(() => checkContract(unsupported, request, '{"orderId":"x"}')).toThrow('Unsupported');
  });
  it('distinguishes literal marker text from recorded redactions', () => {
    expect(checkContract(spec, request, '{"orderId":"before «redacted» after"}')).toContain('passed');
    expect(checkContract(spec, request, '{"orderId":"ok","«redacted»":"literal key"}')).toContain('passed');
    const unredacted = { ...request, responseBody: { present: true, redacted: false } };
    expect(checkContract(spec, unredacted, '{"orderId":"«redacted»"}')).toContain('passed');
    const redacted = { ...request, responseBody: { present: true, redacted: true } };
    expect(() => checkContract(spec, redacted, '{"orderId":"ok"}')).toThrow('redacted');
    expect(() => checkContract(spec, request, '{"orderId":"«redacted»"}')).toThrow('redacted');
  });
  it('refuses ambiguous paths', () => {
    const ambiguous = { ...spec, paths: { '/{thing}': spec.paths['/orders'], '/{other}': spec.paths['/orders'] } };
    expect(() => checkContract(ambiguous, request, '{}')).toThrow('unique');
  });
  it('checks the declared server and base path', () => {
    const api = { ...spec, servers: [{ url: 'https://example.test/v1' }] };
    expect(checkContract(api, { ...request, url: 'https://example.test/v1/orders' }, '{"orderId":"1"}')).toContain('passed');
    for (const url of ['https://other.test/v1/orders', 'https://example.test/orders'])
      expect(() => checkContract(api, { ...request, url }, '{}')).toThrow('match');
  });
  it('skips malformed server entries and matches literal text around a parameter', () => {
    const api = { ...spec, servers: [{ url: 'https://' }, ...spec.servers],
      paths: { '/report-{id}.json': spec.paths['/orders'] } };
    const check = (path: string) => checkContract(api, { ...request, url: 'https://example.test/' + path }, '{"orderId":"1"}');
    expect(check('report-123.json')).toContain('passed');
    expect(() => check('report-.json')).toThrow('match');
    expect(() => check('report-123Xjson')).toThrow('match');
  });
  it('matches only the declared default server when variables are present', () => {
    const api = { ...spec, servers: [{ url: 'https://{host}/{version}', variables: {
      host: { default: 'example.test' }, version: { default: 'v1' },
    } }] };
    expect(checkContract(api, { ...request, url: 'https://example.test/v1/orders' }, '{"orderId":"1"}')).toContain('passed');
    expect(() => checkContract(api, { ...request, url: 'https://elsewhere.test/v1/orders' }, '{}')).toThrow('match');
  });
  it('checks depth when the same component is referenced again deeper in the schema', () => {
    let nested: object = { $ref: '#/components/schemas/Shared' };
    for (let i = 0; i < 60; i++) nested = { items: nested };
    let shared: object = { type: 'string' };
    for (let i = 0; i < 8; i++) shared = { items: shared };
    const schemas = { Shared: shared, Order: { properties: { shallow: { $ref: '#/components/schemas/Shared' }, nested } } };
    expect(() => checkContract({ ...spec, components: { schemas } }, request, '{}')).toThrow('complexity');
  });
  it('requires an explicit origin for a relative server', () => {
    const api = { ...spec, servers: [{ url: '/' }] };
    let origin: string | undefined;
    try { checkContract(api, request, '{}'); } catch (error) {
      expect(error).toBeInstanceOf(ContractOriginRequired);
      origin = (error as ContractOriginRequired).origin;
    }
    expect(origin).toBe('https://example.test');
    expect(checkContract(api, request, '{"orderId":"1"}', origin)).toContain('passed');
  });
  it('ignores constraints on unrelated components', () => {
    const api = { ...spec, components: { schemas: { ...spec.components.schemas, Customer: { format: 'email' } } } };
    expect(checkContract(api, request, '{"orderId":"1"}')).toContain('passed');
  });

  it('requires origin confirmation before choosing a more specific relative route', () => {
    const operation = spec.paths['/orders'].post;
    const api = { ...spec, paths: {
      '/orders': { post: { ...operation, servers: [{ url: '/' }] } },
      '/{id}': { post: { responses: { '200': { content: { 'application/json': { schema: { type: 'array' } } } } } } },
    } };
    expect(() => checkContract(api, request, '{"orderId":"1"}')).toThrow('Confirm');
    expect(checkContract(api, request, '{"orderId":"1"}', 'https://example.test')).toContain('passed');
  });
  it('refuses equal matches when one has an unconfirmed relative server', () => {
    const operation = spec.paths['/orders'].post;
    const api = { ...spec, paths: {
      '/{name}': { post: operation },
      '/{id}': { post: { ...operation, servers: [{ url: '/' }] } },
    } };
    expect(() => checkContract(api, request, '{}')).toThrow('unique');
  });
  it('uses exact status before ranges and default and supports JSON media ranges', () => {
    const body = (schema: object) => ({ content: { 'application/*': { schema } } });
    const api = { ...spec, paths: { '/orders': { post: { responses: {
      '200': body({ type: 'string' }),
      '2XX': body({ type: 'object' }),
      default: body({ type: 'array' }),
    } } } } };
    expect(checkContract(api, request, '{}')).toContain('invalid');
    expect(checkContract(api, { ...request, status: 201, mime: 'application/problem+json' }, '{}')).toContain('passed');
    expect(checkContract(api, { ...request, status: 400 }, '[]')).toContain('passed');
  });
  it('prefers the exact content type and requires its schema', () => {
    const api = { ...spec, paths: { '/orders': { post: { responses: { '200': { content: {
      'application/json': {}, 'application/*': { schema: { type: 'object' } },
    } } } } } } };
    expect(() => checkContract(api, request, '{}')).toThrow('Unsupported schema');
  });
  it('validates required fields and array items', () => {
    expect(checkContract(spec, request, '{}')).toMatch(/required property.*orderId/);
    const api = { ...spec, components: { schemas: { Order: {
      type: 'array', items: { type: 'string' },
    } } } };
    expect(checkContract(api, request, '["one", 2]')).toMatch(/\/1:.*string/);
  });
  it('rejects schemas and responses over the supported depth', () => {
    let schema: object = { type: 'string' };
    let data: unknown = 'x';
    for (let i = 0; i < 70; i++) {
      schema = { type: 'array', items: schema };
      data = [data];
    }
    const api = { ...spec, components: { schemas: { Order: schema } } };
    expect(() => checkContract(api, request, '[]')).toThrow('complexity');
    expect(() => checkContract(spec, request, JSON.stringify(data))).toThrow('complexity');
  });
  it('refuses cyclic component references', () => {
    const api = { ...spec, components: { schemas: { Order: { $ref: '#/components/schemas/Order' } } } };
    expect(() => checkContract(api, request, '{}')).toThrow('Recursive');
  });
  it('bounds chains of distinct component references', () => {
    const schemas: Record<string, object> = {};
    for (let i = 0; i < 70; i++) {
      schemas[`Node${i}`] = i === 69 ? { type: 'string' }
        : { $ref: `#/components/schemas/Node${i + 1}` };
    }
    const api = { ...spec, components: { schemas: { ...schemas, Order: { $ref: '#/components/schemas/Node0' } } } };
    expect(() => checkContract(api, request, '"test"')).toThrow('complexity');
  });
});
