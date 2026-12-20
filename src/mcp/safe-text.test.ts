import { describe, expect, it } from 'vitest';
import { MOCK_SECRET_VALUE } from '../cli/__mocks__/makeMockCliContext.mock';
import { safeGatewayError, sdkErrorLine, withoutUserinfo } from './safe-text';

const TOKEN = MOCK_SECRET_VALUE;

describe('withoutUserinfo', () => {
  it('should leave out the user and password when the address has them', () => {
    expect(withoutUserinfo(`https://acme-user:${MOCK_SECRET_VALUE}@factory.acme-widgets.example:8443/path`)).toBe('https://factory.acme-widgets.example:8443/path');
  });

  it('should leave out a bare token when the address has one before the host', () => {
    expect(withoutUserinfo('http://invented-token@127.0.0.1:3000')).toBe('http://127.0.0.1:3000');
  });

  it('should keep the address as it is when it has no user part', () => {
    expect(withoutUserinfo('http://127.0.0.1:3000')).toBe('http://127.0.0.1:3000');
  });

  it('should keep an @ in the path when the host has no user part', () => {
    expect(withoutUserinfo('http://127.0.0.1:3000/people/@acme')).toBe('http://127.0.0.1:3000/people/@acme');
  });
});

describe('safeGatewayError', () => {
  it('should mask the token and the credential after Bearer when the gateway echoes the header', () => {
    expect(safeGatewayError(`echo: Authorization: Bearer ${TOKEN}`, TOKEN)).toBe('echo: Authorization: Bearer [redacted]');
  });

  it('should mask a Basic credential when the token is not in it', () => {
    expect(safeGatewayError('echo: authorization: Basic YWNtZTppbnZlbnRlZA==', TOKEN)).toBe('echo: authorization: Basic [redacted]');
  });

  it('should put the text on one line when the gateway sends several', () => {
    expect(safeGatewayError('first line\nsecond line', TOKEN)).toBe('first line second line');
  });
});

describe('sdkErrorLine', () => {
  it('should mask every setting value and name the error when the message holds them', () => {
    const error = new SyntaxError(`Unexpected character in "${TOKEN}" near http://127.0.0.1:3000`);

    expect(sdkErrorLine(error, [TOKEN, 'http://127.0.0.1:3000', undefined])).toBe('factory mcp: the MCP library reported an error outside a request (SyntaxError): Unexpected character in "[redacted]" near [redacted]');
  });

  it('should keep short setting values such as 60 when they appear in the message', () => {
    expect(sdkErrorLine(new Error('position 60'), ['60'])).toBe('factory mcp: the MCP library reported an error outside a request (Error): position 60');
  });

  it('should print one line when the message spans several', () => {
    expect(sdkErrorLine(new Error('stdin closed\n  at read'), [])).toBe('factory mcp: the MCP library reported an error outside a request (Error): stdin closed at read');
  });

  it('should say there is no message when the error has none', () => {
    expect(sdkErrorLine(new Error(''), [])).toBe('factory mcp: the MCP library reported an error outside a request (Error): no message');
  });
});
