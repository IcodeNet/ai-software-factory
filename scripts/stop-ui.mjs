#!/usr/bin/env node
// Stops anything listening on the factory's local ports (UI 4317, gateway's configured PORT, default 3000),
// so `npm run ui` can restart cleanly instead of failing with EADDRINUSE.
import { execSync } from 'node:child_process';

const UI_PORT = 4317;
const GATEWAY_PORT = Number(process.env.PORT) || 3000;

function killPort(port) {
  try {
    const pids = execSync(`lsof -ti tcp:${port}`, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    if (pids === '') {
      console.log(`port ${port}: nothing listening`);
      return;
    }
    for (const pid of pids.split('\n')) {
      execSync(`kill -9 ${pid}`);
      console.log(`port ${port}: killed pid ${pid}`);
    }
  } catch {
    console.log(`port ${port}: nothing listening`);
  }
}

killPort(UI_PORT);
killPort(GATEWAY_PORT);
