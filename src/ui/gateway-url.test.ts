import { describe, expect, it } from 'vitest';
import { gatewayRequestUrl } from './gateway-url';

describe('gatewayRequestUrl', () => {
  it('should join the route onto a bare host when the address has no trailing slash', () => {
    expect(gatewayRequestUrl('http://127.0.0.1:3000', '/healthz')).toBe('http://127.0.0.1:3000/healthz');
  });

  it('should not double the slash when the address ends in one', () => {
    expect(gatewayRequestUrl('http://127.0.0.1:3000/', '/healthz')).toBe('http://127.0.0.1:3000/healthz');
  });

  it('should drop the user name and password when the address holds them', () => {
    expect(gatewayRequestUrl('http://acme-user:planted-marker@127.0.0.1:3000', '/healthz')).toBe('http://127.0.0.1:3000/healthz');
  });

  it('should keep the route out of the query when the address has one', () => {
    expect(gatewayRequestUrl('http://127.0.0.1:3000/?token=planted-marker', '/healthz')).toBe('http://127.0.0.1:3000/healthz');
  });

  it('should drop the fragment when the address has one', () => {
    expect(gatewayRequestUrl('http://127.0.0.1:3000#frag', '/inbox')).toBe('http://127.0.0.1:3000/inbox');
  });

  it('should keep the path prefix when the address has one without a trailing slash', () => {
    expect(gatewayRequestUrl('http://gateway.acme.example/factory', '/healthz')).toBe('http://gateway.acme.example/factory/healthz');
  });

  it('should keep the path prefix when the address has one with a trailing slash', () => {
    expect(gatewayRequestUrl('http://gateway.acme.example/factory/', '/healthz')).toBe('http://gateway.acme.example/factory/healthz');
  });

  it('should send the route query and not the address query when both are given', () => {
    expect(gatewayRequestUrl('http://acme-user:planted-marker@gateway.acme.example/factory/?token=planted-marker#frag', '/runs?limit=5')).toBe('http://gateway.acme.example/factory/runs?limit=5');
  });

  it('should keep an encoded run id in the path when the route holds one', () => {
    expect(gatewayRequestUrl('http://127.0.0.1:3000', '/runs/run%2F1')).toBe('http://127.0.0.1:3000/runs/run%2F1');
  });

  it('should throw when the address is not a valid web address', () => {
    expect(() => gatewayRequestUrl('not an address', '/healthz')).toThrow(TypeError);
  });
});
