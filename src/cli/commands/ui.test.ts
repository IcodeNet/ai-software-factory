import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { formatText } from '../format';
import { makeMockCliContext } from '../__mocks__/makeMockCliContext.mock';
import { missingPageFiles, uiCommand, type UiListener } from './ui';

const listener = () => vi.fn<UiListener>(async () => undefined as never);

/** A folder with every page file, so the "pages are built" check passes. */
function builtPages(): string {
  const distDir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'ui-dist-'));
  for (const file of ['index.html', 'app.js', 'app.css', 'tokens.css', 'flow.css', 'theme-init.js', 'logo-mark.png', 'favicon.png']) fs.writeFileSync(path.join(distDir, file), '');
  return distDir;
}

describe('uiCommand', () => {
  it('should listen on the default port and return a link with a 64-character token when no port is given', async () => {
    const listen = listener();

    const result = await uiCommand(makeMockCliContext(), { distDir: builtPages() }, listen);

    expect(result.data.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#t=[0-9a-f]{64}$/);
    expect(listen).toHaveBeenCalledTimes(1);
  });

  it('should reject a port that is not a whole number when --port is text', async () => {
    await expect(uiCommand(makeMockCliContext(), { port: 'abc' }, listener())).rejects.toThrow('--port must be a whole number');
  });

  it('should leave the user and password out of the refusal when GATEWAY_URL holds them', async () => {
    const context = makeMockCliContext({ env: { GATEWAY_URL: 'https://acme-user:p@ss@factory.acme-widgets.example' } });

    await expect(uiCommand(context, {}, listener())).rejects.toThrow('GATEWAY_URL must point at this machine (127.0.0.1 or localhost), so the read token never leaves it; got "https://factory.acme-widgets.example"');
  });

  it('should refuse a gateway address that is not on this machine when GATEWAY_URL points elsewhere', async () => {
    const context = makeMockCliContext({ env: { GATEWAY_URL: 'http://example.com:3000' } });

    await expect(uiCommand(context, {}, listener())).rejects.toThrow('GATEWAY_URL must point at this machine');
  });

  it('should print the link and the stop hint when the result is formatted', async () => {
    const result = await uiCommand(makeMockCliContext(), { port: '4791', distDir: builtPages() }, listener());

    expect(formatText(result)).toContain('Press Ctrl+C to stop.');
  });

  it('should print the gateway line without the user name and password when GATEWAY_URL holds them', async () => {
    const context = makeMockCliContext({ env: { GATEWAY_URL: 'http://acme-user:planted-marker@127.0.0.1:3000' } });

    const result = await uiCommand(context, { port: '4791', distDir: builtPages() }, listener());

    expect([result.data.gatewayUrl, formatText(result).includes('planted-marker'), formatText(result).includes('acme-user')]).toEqual(['http://127.0.0.1:3000', false, false]);
  });
});

describe('uiCommand when the page files are missing', () => {
  function emptyFolder(): string {
    return fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'ui-dist-'));
  }

  it('should name the missing files and the build command when the pages are not built', async () => {
    const distDir = emptyFolder();

    await expect(uiCommand(makeMockCliContext(), { distDir }, listener())).rejects.toMatchObject({ message: expect.stringContaining('index.html, app.js, app.css, tokens.css, flow.css, theme-init.js, logo-mark.png, favicon.png not found'), fix: 'npm run build:ui' });
  });

  it('should start the server when all three page files exist', async () => {
    const distDir = emptyFolder();
    for (const file of ['index.html', 'app.js', 'app.css', 'tokens.css', 'flow.css', 'theme-init.js', 'logo-mark.png', 'favicon.png']) fs.writeFileSync(path.join(distDir, file), '');
    const listen = listener();

    await uiCommand(makeMockCliContext(), { distDir }, listen);

    expect(listen).toHaveBeenCalledTimes(1);
  });
});

describe('missingPageFiles', () => {
  it('should list only the files that are absent', () => {
    const distDir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'ui-dist-'));
    fs.writeFileSync(path.join(distDir, 'app.js'), '');

    expect(missingPageFiles(distDir)).toEqual(['index.html', 'app.css', 'tokens.css', 'flow.css', 'theme-init.js', 'logo-mark.png', 'favicon.png']);
  });
});
