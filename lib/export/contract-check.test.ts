import { describe, expect, it } from 'vitest';
import { checkContract } from './contract-check';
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
  it('requires an explicit origin for a relative server', () => {
    const api = { ...spec, servers: [{ url: '/' }] };
    expect(() => checkContract(api, request, '{}')).toThrow('Confirm');
    expect(checkContract(api, request, '{"orderId":"1"}', 'https://example.test')).toContain('passed');
  });
  it('ignores constraints on unrelated components', () => {
    const api = { ...spec, components: { schemas: { ...spec.components.schemas, Customer: { format: 'email' } } } };
    expect(checkContract(api, request, '{"orderId":"1"}')).toContain('passed');
  });
});
