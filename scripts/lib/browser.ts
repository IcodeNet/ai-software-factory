/**
 * A tiny Chrome DevTools client for the UI checklist: no browser-driver dependency, only Node's built-in
 * WebSocket and fetch. It starts one headless Chrome, opens one page, and offers the few calls the checklist needs.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

interface Pending {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

export interface Page {
  goto: (url: string) => Promise<void>;
  /** Runs an expression in the page and returns its JSON value. */
  eval: <T>(expression: string) => Promise<T>;
  setViewport: (width: number, height: number) => Promise<void>;
  /** Saves a PNG of what is on screen. */
  screenshot: (file: string) => Promise<void>;
  waitFor: (expression: string, timeoutMs?: number) => Promise<void>;
  close: () => Promise<void>;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Finds a Chrome: the CHROME_BIN override first, then a Playwright download, then common system paths. */
export function findChrome(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.CHROME_BIN !== undefined && fs.existsSync(env.CHROME_BIN)) return env.CHROME_BIN;
  const cache = path.join(os.homedir(), '.cache', 'ms-playwright');
  if (fs.existsSync(cache)) {
    const builds = fs.readdirSync(cache).filter((name) => name.startsWith('chromium-')).sort();
    for (const build of builds.reverse()) {
      const candidate = path.join(cache, build, 'chrome-linux64', 'chrome');
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((candidate) => fs.existsSync(candidate));
}

export async function openPage(chromePath: string, debugPort: number): Promise<Page> {
  const profile = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'ui-check-profile-'));
  const chrome: ChildProcess = spawn(chromePath, ['--headless=new', '--no-sandbox', '--disable-gpu', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });

  let target: { webSocketDebuggerUrl: string } | undefined;
  for (let attempt = 0; attempt < 50 && target === undefined; attempt += 1) {
    await sleep(200);
    try {
      const list = (await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json()) as Array<{ type: string; webSocketDebuggerUrl: string }>;
      target = list.find((entry) => entry.type === 'page');
    } catch {
      // Chrome is still starting.
    }
  }
  if (target === undefined) {
    chrome.kill();
    throw new Error('Chrome did not start');
  }

  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve());
    socket.addEventListener('error', () => reject(new Error('could not connect to Chrome')));
  });
  const pending = new Map<number, Pending>();
  let nextId = 1;
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: { message: string } };
    if (message.id === undefined) return;
    const waiter = pending.get(message.id);
    pending.delete(message.id);
    if (message.error !== undefined) waiter?.reject(new Error(message.error.message));
    else waiter?.resolve(message.result);
  });
  const send = (method: string, params: Record<string, unknown> = {}): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });

  await send('Page.enable');
  await send('Runtime.enable');

  const evaluate = async <T>(expression: string): Promise<T> => {
    const result = (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })) as { result: { value: T }; exceptionDetails?: { exception?: { description?: string }; text: string } };
    if (result.exceptionDetails !== undefined) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };

  return {
    goto: async (url) => {
      await send('Page.navigate', { url });
      await sleep(800);
    },
    eval: evaluate,
    setViewport: async (width, height) => {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 });
    },
    screenshot: async (file) => {
      const shot = (await send('Page.captureScreenshot', { format: 'png' })) as { data: string };
      fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
    },
    waitFor: async (expression, timeoutMs = 8000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        try {
          if ((await evaluate<boolean>(expression)) === true) return;
        } catch {
          // The page is still loading.
        }
        await sleep(150);
      }
      throw new Error(`timed out waiting for: ${expression}`);
    },
    close: async () => {
      socket.close();
      chrome.kill();
      fs.rmSync(profile, { recursive: true, force: true });
    },
  };
}
