import { describe, expect, it } from 'vitest';
import { MOCK_SECRET_VALUE } from '../cli/__mocks__/makeMockCliContext.mock';
import { UNPARSED_ADDRESS, quotedAddress, safeGatewayError, sdkErrorLine, withoutUserinfo } from './safe-text';

const TOKEN = MOCK_SECRET_VALUE;

describe('withoutUserinfo', () => {
  it('should leave out the query and fragment when the address has them', () => {
    expect(withoutUserinfo('http://127.0.0.1:3000/path?token=planted-marker#planted-marker')).toBe('http://127.0.0.1:3000/path');
  });

  it('should keep the slash after the host when the person wrote one before the query', () => {
    expect(withoutUserinfo('http://127.0.0.1:3000/?token=planted-marker')).toBe('http://127.0.0.1:3000/');
  });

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

  it('should leave out the whole password when the password holds an @', () => {
    expect(withoutUserinfo('https://acme-user:p@ss@factory.acme-widgets.example')).toBe('https://factory.acme-widgets.example');
  });

  it('should leave out every part before the last @ when the address has several', () => {
    expect(withoutUserinfo('http://a@b@c@factory.acme-widgets.example')).toBe('http://factory.acme-widgets.example');
  });

  it('should leave out the user and password when the address has no // after the scheme', () => {
    expect([withoutUserinfo('http:acme-user:planted-marker@remote.acme-widgets.example'), withoutUserinfo('http:/acme-user:planted-marker@remote.acme-widgets.example')]).toEqual(['http://remote.acme-widgets.example', 'http://remote.acme-widgets.example']);
  });

  it('should leave out the user and password when the host is an IPv6 address', () => {
    expect(withoutUserinfo('https://acme-user:planted-marker@[::1]:3000')).toBe('https://[::1]:3000');
  });

  it('should leave out a user with no password and a password with no user', () => {
    expect([withoutUserinfo('http://acme-user@127.0.0.1:3000'), withoutUserinfo('http://:planted-marker@127.0.0.1:3000')]).toEqual(['http://127.0.0.1:3000', 'http://127.0.0.1:3000']);
  });

  it('should leave out a percent-encoded user part', () => {
    expect(withoutUserinfo('http://acme%40user:planted%3Amarker@127.0.0.1:3000/')).toBe('http://127.0.0.1:3000/');
  });

  it('should hide the user part of a second address when it is packed into the path after blank space', () => {
    expect(withoutUserinfo('http://ok.example/x http://acme-user:planted-marker@host.example')).toBe('http://ok.example/x%20http://***@host.example');
  });

  it('should hide the user part of a second address when it is packed into the path after a comma', () => {
    expect(withoutUserinfo('http://ok.example/x,http://acme-user:planted-marker@host.example/y')).toBe('http://ok.example/x,http://***@host.example/y');
  });

  it('should hide the user part of a second address when it is written without // in the path', () => {
    expect(withoutUserinfo('http://ok.example/x,http:acme-user:planted-marker@host.example')).toBe('http://ok.example/x,http:***@host.example');
  });

  it('should keep the address without a trailing slash when it has a fragment after a bare host', () => {
    expect(withoutUserinfo('http://127.0.0.1:3000#frag')).toBe('http://127.0.0.1:3000');
  });

  it('should keep the address without a trailing slash when it has a query after a bare host', () => {
    expect(withoutUserinfo('http://127.0.0.1:3000?token=planted-marker')).toBe('http://127.0.0.1:3000');
  });

  it('should keep the slash after the host when the person wrote one before the fragment', () => {
    expect(withoutUserinfo('http://127.0.0.1:3000/#frag')).toBe('http://127.0.0.1:3000/');
  });

  it('should not show the address at all when it does not parse as a URL', () => {
    expect([withoutUserinfo('acme-user:planted-marker@127.0.0.1:3000'), withoutUserinfo('http://acme-user:planted-marker@'), withoutUserinfo('')]).toEqual([UNPARSED_ADDRESS, UNPARSED_ADDRESS, UNPARSED_ADDRESS]);
  });

  it('should not show an address with no host part when its scheme keeps the rest as plain text', () => {
    expect(withoutUserinfo('acme:acme-user:planted-marker@127.0.0.1')).toBe(UNPARSED_ADDRESS);
  });
});

describe('quotedAddress', () => {
  it('should quote the address without its user part when it parses', () => {
    expect(quotedAddress('https://acme-user:p@ss@factory.acme-widgets.example')).toBe('"https://factory.acme-widgets.example"');
  });

  it('should say the address is not shown, without quotes, when it does not parse', () => {
    expect(quotedAddress('not a url planted-marker')).toBe('an address that is not a valid URL (not shown)');
  });
});

describe('safeGatewayError', () => {
  it('should mask the token and the credential after Bearer when the gateway echoes the header', () => {
    expect(safeGatewayError(`echo: Authorization: Bearer ${TOKEN}`, TOKEN)).toBe('echo: Authorization: Bearer [redacted]');
  });

  it('should mask a Basic credential when the token is not in it', () => {
    expect(safeGatewayError('echo: authorization: Basic YWNtZTppbnZlbnRlZA==', TOKEN)).toBe('echo: authorization: Basic [redacted]');
  });

  it('should mask every copy of the token when it appears several times', () => {
    expect(safeGatewayError(`${TOKEN} and ${TOKEN}`, TOKEN)).toBe('[redacted] and [redacted]');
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

  it('should mask the whole token when a setting value overlaps its start', () => {
    const token = '3000-markervalue-ab';

    expect(sdkErrorLine(new Error('saw http://127.0.0.1:3000-markervalue-ab'), ['http://127.0.0.1:3000', token], token)).toBe('factory mcp: the MCP library reported an error outside a request (Error): saw [redacted]');
  });

  it('should mask both values as one stretch when they only touch', () => {
    expect(sdkErrorLine(new Error('x planted-one-planted-two y'), ['planted-one-', 'planted-two'])).toBe('factory mcp: the MCP library reported an error outside a request (Error): x [redacted] y');
  });

  it('should mask a value that holds another one whole', () => {
    expect(sdkErrorLine(new Error('a planted-marker-long b planted-marker c'), ['planted-marker', 'planted-marker-long'])).toBe('factory mcp: the MCP library reported an error outside a request (Error): a [redacted] b [redacted] c');
  });

  it('should mask the read token when it is shorter than four characters', () => {
    expect(sdkErrorLine(new Error('tok abc in msg'), ['abc'], 'abc')).toBe('factory mcp: the MCP library reported an error outside a request (Error): tok [redacted] in msg');
  });

  it('should mask the token when it is in the error name', () => {
    const error = Object.assign(new Error('m'), { name: `Err ${TOKEN}` });

    expect(sdkErrorLine(error, [], TOKEN)).toBe('factory mcp: the MCP library reported an error outside a request (Err [redacted]): m');
  });

  it('should not throw when the message and name are not strings', () => {
    const hostile = { get name(): string { throw new Error('getter'); }, message: undefined };

    expect([sdkErrorLine({ name: 42, message: { toString: () => `holds ${TOKEN}` } }, [], TOKEN), sdkErrorLine(hostile, [TOKEN]), sdkErrorLine(undefined, []), sdkErrorLine(null, []), sdkErrorLine(`plain ${TOKEN}`, [], TOKEN)]).toEqual([
      'factory mcp: the MCP library reported an error outside a request (42): holds [redacted]',
      'factory mcp: the MCP library reported an error outside a request (Error): no message',
      'factory mcp: the MCP library reported an error outside a request (Error): no message',
      'factory mcp: the MCP library reported an error outside a request (Error): no message',
      'factory mcp: the MCP library reported an error outside a request (Error): plain [redacted]',
    ]);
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
