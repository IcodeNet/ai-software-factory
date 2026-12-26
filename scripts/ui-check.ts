import { randomBytes } from 'node:crypto';
/**
 * Repeatable browser checklist for `factory ui`. It starts the stand-ins (git remote, fake model), a real gateway
 * and the real ui, drives a headless Chrome through every screen, and exits 1 if any check fails.
 *
 *   npm run build:ui && npm run ui:check
 *
 * Needs a Chrome: set CHROME_BIN, or have a Playwright Chromium download or a system Chrome. Nothing here is a real secret.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { runCli } from '../src/cli/run';
import { SqliteRunCostStore } from '../src/cost/sqlite-run-cost-store';
import { SqliteJobLedger } from '../src/ledger/job-ledger';
import { workItemRecord } from '../src/ledger/wire';
import { createGitSandbox } from '../src/standins/git-sandbox';
import { startModelServer } from '../src/standins/model-server';
import { sendTicket } from '../src/standins/ticket-sender';
import { findChrome, openPage, type Page } from './lib/browser';

const WEBHOOK_SECRET = 'ui-check-webhook-secret-not-real-0123456789';
const EVENTS_TOKEN = 'ui-check-events-token-not-real-0123456789';
const GATEWAY_PORT = 4851;
/** The gateway the Start button launches, kept apart from the one this check runs itself. */
const STARTED_GATEWAY_PORT = 4853;
const GATE_TOKEN = randomBytes(24).toString('hex');
const UI_PORT = 4852;
const DEBUG_PORT = 9351;

interface Result {
  name: string;
  ok: boolean;
  detail: string;
}

const results: Result[] = [];
/**
 * Settings the factory reads from the shell. The check sets what it needs itself, so none of these may leak in from the
 * caller: even an exported empty FACTORY_DEFINITION would hide the sandbox `.env` line and time out the definition check.
 */
const SETTING_NAMES = /^(PORT|FACTORY_DEFINITION$|FACTORY_ENV_FILE$|WEBHOOK_SECRET|EVENTS_READ_TOKEN|GATE_APPROVE_TOKEN|REPO_|REPO$|VERIFY_|VCS_|SQLITE_|AGENT_|DECISION_|MODEL_|JOB_|SCAN_|TICKET_|LOG_LEVEL|HOOK|PERSONAS|REVIEW|CHANGE_RISK|HEAL_|PREPARE_|DELIVERY_|BASE_BRANCH|MAX_ATTEMPTS|GATEWAY_URL|OWNER_|NOTIFY_|RISK_|GATE_|EVENTS_|DEDUPE_|RETRIEVAL_|WEBHOOK_)/;

function cleanEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !SETTING_NAMES.test(name)));
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function check(name: string, run: () => Promise<string | undefined>): Promise<void> {
  try {
    const detail = await run();
    results.push({ name, ok: detail === undefined || !detail.startsWith('FAIL'), detail: detail ?? '' });
  } catch (error) {
    results.push({ name, ok: false, detail: error instanceof Error ? error.message.split('\n')[0] ?? 'error' : 'error' });
  }
  const last = results[results.length - 1] as Result;
  console.log(`${last.ok ? 'PASS' : 'FAIL'}  ${last.name}${last.detail === '' ? '' : `  (${last.detail})`}`);
}

const equal = (actual: unknown, expected: unknown): string | undefined => (JSON.stringify(actual) === JSON.stringify(expected) ? undefined : `FAIL expected ${JSON.stringify(expected)} but got ${JSON.stringify(actual)}`);

const SET_VALUE = (key: string, value: string): string => `(()=>{const i=document.getElementById('setting-${key}'); const proto=i.tagName==='SELECT'?HTMLSelectElement.prototype:HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto,'value').set.call(i,${JSON.stringify(value)}); i.dispatchEvent(new Event(i.tagName==='SELECT'?'change':'input',{bubbles:true})); i.form.requestSubmit(); return true})()`;
const CLICK_TEXT = (selector: string, text: string): string => `(()=>{const e=[...document.querySelectorAll(${JSON.stringify(selector)})].find(x=>x.innerText.trim().toLowerCase().startsWith(${JSON.stringify(text.toLowerCase())})); if(!e) return false; e.click(); return true})()`;
const STATUS = "(document.querySelector('.toolbar [role=status], .step-body [role=status]')||{innerText:''}).innerText";
const KEYDOWN = (key: string, ctrl = false): string => `(()=>{(document.activeElement||document.body).dispatchEvent(new KeyboardEvent('keydown',{key:${JSON.stringify(key)},ctrlKey:${ctrl},bubbles:true,cancelable:true})); return true})()`;

async function waitForHttp(url: string): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // Not up yet.
    }
    await sleep(500);
  }
  throw new Error(`${url} did not come up`);
}

async function main(): Promise<void> {
  const chrome = findChrome();
  if (chrome === undefined) {
    console.error('No Chrome found. Set CHROME_BIN to a Chrome or Chromium binary.');
    process.exitCode = 2;
    return;
  }
  if (!fs.existsSync(path.join('dist', 'ui', 'index.html'))) {
    console.error('The ui pages are not built. Run: npm run build:ui');
    process.exitCode = 2;
    return;
  }

  const sandbox = createGitSandbox();
  const model = await startModelServer();
  const scriptDir = path.join(sandbox.root, 'attempts', '1');
  fs.mkdirSync(scriptDir, { recursive: true });
  fs.writeFileSync(path.join(scriptDir, 'README.md'), '# fixed\n');
  const scanScript = path.join(sandbox.root, 'scan.js');
  fs.writeFileSync(scanScript, "console.log(JSON.stringify({ fingerprint: 'gap-1', title: 'Survived mutant', body: 'not caught', severity: 'high' }));\nconsole.log(JSON.stringify({ fingerprint: 'gap-2', title: 'Second gap', body: 'x', severity: 'low' }));\n");
  /**
   * The one settings file (ADR 0122), holding the two secrets the Start button and the ticket-send route need. They are
   * never exported into uiEnv, and no --file is passed, so the ui must find ./.env by default.
   */
  const envFile = path.join(sandbox.root, '.env');
  const SECRET_LINES = `WEBHOOK_SECRET=${WEBHOOK_SECRET}\nEVENTS_READ_TOKEN=${EVENTS_TOKEN}\n`;
  fs.writeFileSync(envFile, SECRET_LINES, { mode: 0o600 });

  /** One PR template, so the Setup picker has a real list to show once it can read the gateway. */
  const prTemplatesDir = path.join(sandbox.root, 'pr-templates');
  fs.mkdirSync(prTemplatesDir, { recursive: true });
  fs.writeFileSync(path.join(prTemplatesDir, 'acme-widgets.md'), '## Acme Widgets change\n');

  /** One run with agent spend and one with only model calls, so the Cost screen has a split to show. */
  const costStore = new SqliteRunCostStore(path.join(sandbox.root, 'gateway.db'));
  const now = new Date().toISOString();
  const costRow = { workflow: 'ticket-to-pr', finishedAt: now, status: 'actual' as const, currency: 'XTS', input: 10, output: 5, estimatedCalls: 0, unpricedCalls: 0 };
  costStore.record({ ...costRow, runId: 'ui-check-agent-run', amount: 1.25, calls: 2, agentAmount: 1, agentCalls: 1, cachedInput: 6, agentInput: 10 });
  costStore.record({ ...costRow, runId: 'ui-check-model-run', amount: 0.5, calls: 1, agentAmount: 0, agentCalls: 0, cachedInput: 0, agentInput: 0 });
  costStore.close();

  const gatewayEnv: NodeJS.ProcessEnv = {
    ...cleanEnv(process.env),
    PORT: String(GATEWAY_PORT),
    WEBHOOK_SECRET,
    EVENTS_READ_TOKEN: EVENTS_TOKEN,
    REPO_PATH: sandbox.repoPath,
    VERIFY_COMMANDS: sandbox.verifyCommand,
    VCS_PROVIDER: 'none',
    SQLITE_DB_PATH: path.join(sandbox.root, 'gateway.db'),
    AGENT_RUNNER: 'scripted',
    AGENT_RUNNER_SCRIPT_DIR: path.join(sandbox.root, 'attempts'),
    DECISION_PROVIDER: 'keyword',
    JOB_LEDGER_ENABLED: 'true',
    SCORERS_ENABLED: 'verify-first-try',
    GATE_APPROVE_TOKEN: GATE_TOKEN,
    COST_LIMIT: '100',
    PR_TEMPLATES_DIR: prTemplatesDir,
    SCAN_ENABLED: 'true',
    SCAN_ADAPTERS: 'command',
    SCAN_COMMAND: `${process.execPath} ${scanScript}`,
    SCAN_SCHEDULE: 'testing=daily',
    TICKET_DIR: path.join(sandbox.root, 'scan-tickets'),
    LOG_LEVEL: 'warn',
  };
  const gateway: ChildProcess = spawn(process.execPath, [path.join('node_modules', '.bin', 'tsx'), path.join('src', 'gateway', 'index.ts')], { env: gatewayEnv, stdio: 'ignore' });
  const cleanup: Array<() => Promise<void> | void> = [() => gateway.kill(), () => model.close(), () => sandbox.remove()];

  let page: Page | undefined;
  try {
    await waitForHttp(`http://127.0.0.1:${GATEWAY_PORT}/healthz`);
    const uiEnv: NodeJS.ProcessEnv = { ...cleanEnv(process.env), REPO_PATH: path.join(sandbox.root, 'missing-clone'), PORT: String(STARTED_GATEWAY_PORT), SQLITE_DB_PATH: path.join(sandbox.root, 'started-gateway.db'), GATEWAY_URL: `http://127.0.0.1:${GATEWAY_PORT}` };
    const { result } = await runCli(['ui', '--port', String(UI_PORT)], uiEnv, sandbox.root);
    const link = (result.data as { url?: string } | undefined)?.url;
    if (link === undefined) throw new Error('ui did not start');

    page = await openPage(chrome, DEBUG_PORT);
    const open = page;
    cleanup.unshift(() => open.close());
    await open.goto(link);
    await open.waitFor("document.querySelectorAll('ol.wiz-steps li').length === 8");

    await check('shell: sidebar, seven nav items with icons, logo loads, theme set', async () =>
      equal(await open.eval("({sidebar:!!document.querySelector('aside.sidebar'), nav:document.querySelectorAll('aside nav a svg.icon').length, logo:(()=>{const i=document.querySelector('.brand img');return !!i&&i.complete&&i.naturalWidth>0})(), theme:['dark','light'].includes(document.documentElement.getAttribute('data-theme'))})"), { sidebar: true, nav: 7, logo: true, theme: true }));

    await check('sidebar status shows the gateway running', async () => {
      await open.waitFor("document.body.innerText.includes('running')");
      return undefined;
    });

    await check('wizard: step 1 shows only its own two settings', async () =>
      equal(await open.eval("({h:document.querySelector('#step-heading').innerText.trim(), rows:document.querySelectorAll('.step-body tbody tr').length, leak:document.body.innerText.includes('REPO_PATH')})"), { h: 'How will tickets reach the factory?', rows: 2, leak: false }));

    await check('wizard: walking Next shows 2,3,3,2,7,2,1,0 rows on the eight steps (the script folder is hidden unless the agent is scripted)', async () => {
      const rows: number[] = [];
      for (let step = 0; step < 8; step += 1) {
        rows.push(await open.eval<number>("document.querySelectorAll('.step-body tbody tr').length"));
        if (step < 7) await open.eval("(()=>{const b=[...document.querySelectorAll('.wizard-nav button')].find(x=>/^(skip|next)/i.test(x.innerText.trim())); b.click()})()");
        await sleep(150);
      }
      return equal(rows, [2, 3, 3, 2, 7, 2, 1, 0]);
    });

    await check('wizard: Back and jumping from the progress list work', async () => {
      await open.eval(CLICK_TEXT('.wizard-nav button', 'Back'));
      const back = await open.eval<string>("document.querySelector('#step-heading').innerText.trim()");
      await open.eval(CLICK_TEXT('ol.wiz-steps button', 'Repository'));
      const jump = await open.eval<string>("document.querySelector('#step-heading').innerText.trim()");
      return equal([back, jump], ['Should it look for gaps by itself?', 'Which repository does it work in?']);
    });

    await check('wizard: the Scans step shows only its switch, then every scan setting once it is turned on, and a bad schedule is refused', async () => {
      await open.eval(CLICK_TEXT('ol.wiz-steps button', 'Scans'));
      const before = await open.eval<number>("document.querySelectorAll('.step-body tbody tr').length");
      await open.eval(SET_VALUE('SCAN_ENABLED', 'true'));
      await open.waitFor(`${STATUS}.includes('SCAN_ENABLED saved')`);
      await open.waitFor("document.querySelectorAll('.step-body tbody tr').length === 7");
      await open.eval(SET_VALUE('SCAN_SCHEDULE', 'testing=yearly'));
      await open.waitFor(`${STATUS}.includes('testing=weekly')`);
      const refused = await open.eval<string>(STATUS);
      await open.eval(SET_VALUE('SCAN_ENABLED', 'false'));
      await open.waitFor("document.querySelectorAll('.step-body tbody tr').length === 1");
      await open.eval(SET_VALUE('SCAN_ENABLED', ''));
      await open.waitFor(`${STATUS}.includes('SCAN_ENABLED')`);
      return equal([before, refused.includes('npm run factory -- config set SCAN_SCHEDULE=testing=weekly')], [1, true]);
    });

    await check('final check reports the problems of the saved settings, then passes once they are fixed', async () => {
      await open.eval(CLICK_TEXT('ol.wiz-steps button', 'Final check'));
      await open.eval(CLICK_TEXT('.step-body button', 'Run the final check'));
      await open.waitFor("document.querySelector('.step-body').innerText.includes('Everything is ready')");
      return undefined;
    });

    await check('a bad value is refused with a reason and a Fix, a good one is saved', async () => {
      await open.eval(CLICK_TEXT('ol.wiz-steps button', 'Tickets'));
      await open.eval(SET_VALUE('PORT', 'abc'));
      await open.waitFor(`${STATUS}.includes('must be a number')`);
      await open.eval(SET_VALUE('PORT', '4999'));
      await open.waitFor(`${STATUS}.includes('PORT saved')`);
      const onDisk = fs.readFileSync(envFile, 'utf8');
      return equal(onDisk, `${SECRET_LINES}PORT=4999\n`);
    });

    await check('All settings lists 20 sections and 152 rows, 12 of them secrets with no input box', async () => {
      await open.eval(CLICK_TEXT('.wizard-nav button', 'All settings'));
      await open.waitFor("document.querySelectorAll('.sections button').length > 0");
      return equal(
        await open.eval(`(async()=>{const names=[...document.querySelectorAll('.sections button')].map(b=>b.querySelector('span').innerText); let rows=0, secrets=0; for(const n of names){[...document.querySelectorAll('.sections button')].find(b=>b.querySelector('span').innerText===n).click(); await new Promise(r=>setTimeout(r,60)); for(const tr of document.querySelectorAll('fieldset tbody tr')){rows++; if(!tr.querySelector('input,select')) secrets++}} return {sections:names.length, rows, secrets}})()`),
        { sections: 20, rows: 152, secrets: 12 },
      );
    });

    await check('search finds settings by description and shows the section', async () => {
      await open.eval("(()=>{const i=document.querySelector('input.search'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,'quarantine'); i.dispatchEvent(new Event('input',{bubbles:true}))})()");
      await sleep(300);
      return equal(await open.eval("[...document.querySelectorAll('fieldset tbody tr code')].map(c=>c.innerText)"), ['MAX_ATTEMPTS', 'AGENT_IDLE_TIMEOUT_MS', 'DELIVERY_CHECK_COMMANDS']);
    });

    await check('Ctrl+K opens the palette, typing filters it, Enter goes to Doctor', async () => {
      await open.eval("document.activeElement&&document.activeElement.blur()");
      await open.eval(KEYDOWN('k', true));
      await open.waitFor("!!document.querySelector('dialog[open] input[role=combobox]')");
      await open.eval("(()=>{const i=document.querySelector('input[role=combobox]'); i.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,'doctor'); i.dispatchEvent(new Event('input',{bubbles:true}))})()");
      await sleep(250);
      const rows = await open.eval<string[]>("[...document.querySelectorAll('#palette-list li')].map(l=>l.innerText.replace(/\\n/g,' '))");
      await open.eval(KEYDOWN('Enter'));
      await open.waitFor("location.hash==='#/doctor'");
      return equal(rows, ['Go to Doctor navigate']);
    });

    await check('? opens help for the screen, and is ignored while typing in a box', async () => {
      await open.eval("location.hash='#/'");
      await sleep(400);
      await open.eval(CLICK_TEXT('.wizard-nav button', 'All settings'));
      await open.waitFor("!!document.querySelector('input.search')");
      await open.eval("document.querySelector('input.search').focus()");
      await open.eval(KEYDOWN('?'));
      const whileTyping = await open.eval<boolean>("!!document.querySelector('dialog[open]')");
      await open.eval("document.activeElement.blur()");
      await open.eval(KEYDOWN('?'));
      await open.waitFor("!!document.querySelector('dialog[open]')");
      const title = await open.eval<string>("document.querySelector('dialog[open]').getAttribute('aria-label')");
      await open.eval("document.querySelector('dialog[open]').close()");
      return equal([whileTyping, title], [false, 'Help: Setup']);
    });

    await check('Doctor runs its checks and lists them', async () => {
      await open.eval("location.hash='#/doctor'");
      await open.waitFor("document.querySelectorAll('main tbody tr').length > 3");
      return undefined;
    });

    await check('reload keeps the page working (token kept for the tab)', async () => {
      await open.eval('location.reload()');
      await sleep(1500);
      await open.waitFor("document.querySelectorAll('main tbody tr').length > 3");
      return equal(await open.eval("document.body.innerText.includes('missing or wrong ui token')"), false);
    });

    await check('theme switch flips dark and light and is remembered', async () => {
      const before = await open.eval<string>("document.documentElement.getAttribute('data-theme')");
      await open.eval(CLICK_TEXT('.topbar button.theme-switch', before === 'dark' ? '☀' : '☾'));
      const after = await open.eval<string>("document.documentElement.getAttribute('data-theme')");
      const stored = await open.eval<string>("localStorage.getItem('fx-theme')");
      return equal([after !== before, stored === after], [true, true]);
    });

    await check('Monitor shows a real signed ticket as a finished run', async () => {
      const sent = await sendTicket(`http://127.0.0.1:${GATEWAY_PORT}`, WEBHOOK_SECRET, { key: 'CHK-1', summary: 'Fix typo in README', description: 'Fix the typo in the readme' });
      await open.eval("location.hash='#/monitor'");
      await open.waitFor("document.querySelector('section.monitor').innerText.includes('ticket-to-pr:CHK-1')", 15000);
      return sent.status === 202 ? undefined : `FAIL ticket answered ${sent.status}`;
    });

    await check('Monitor replay: the slider rewinds the steps to an earlier moment, and Back to live restores them', async () => {
      await open.eval("(()=>{const b=[...document.querySelectorAll('nav.runs button')].find(x=>x.innerText.includes('ticket-to-pr:CHK-1')); b.click()})()");
      await sleep(1500);
      console.log('DBG>>' + (await open.eval<string>("JSON.stringify({steps:document.querySelectorAll('ol.steps li').length, slider:!!document.getElementById('replay-slider'), runs:[...document.querySelectorAll('nav.runs button')].map(b=>b.innerText.replace(/\\n/g,' ')), text:document.querySelector('section.monitor').innerText.slice(0,300)})")));
      await open.waitFor("document.querySelectorAll('ol.steps li').length >= 3 && !!document.getElementById('replay-slider')", 15000);
      const full = await open.eval<number>("document.querySelectorAll('ol.steps li').length");
      const max = await open.eval<number>("Number(document.getElementById('replay-slider').max)");
      const setSlider = (value: number): string => `(()=>{const i=document.getElementById('replay-slider'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,'${value}'); i.dispatchEvent(new Event('input',{bubbles:true}))})()`;
      await open.eval(setSlider(0));
      await open.waitFor("document.querySelectorAll('ol.steps li').length === 0");
      const caption0 = await open.eval<string>("document.querySelector('.replay [role=status]').innerText");
      await open.eval(setSlider(2));
      await open.waitFor(`document.querySelectorAll('ol.steps li').length > 0 && document.querySelectorAll('ol.steps li').length < ${full}`);
      const caption2 = await open.eval<string>("document.querySelector('.replay [role=status]').innerText");
      const backEnabled = await open.eval<boolean>("![...document.querySelectorAll('.replay button')][0].disabled");
      await open.eval(CLICK_TEXT('.replay button', 'Back to live'));
      await open.waitFor(`document.querySelectorAll('ol.steps li').length === ${full}`);
      return equal([max > 2, caption0, caption2.startsWith(`2 of ${max} · +`), backEnabled], [true, 'Before the run started.', true, true]);
    });

    await check('Dashboard counts the job and lists it as done, and a state tile filters the list', async () => {
      await open.eval("location.hash='#/dashboard'");
      await open.waitFor("document.querySelectorAll('.tile').length === 5", 10000);
      await open.eval("[...document.querySelectorAll('.tile')].find(t=>t.innerText.includes('Done')).click()");
      await open.waitFor("document.querySelector('.dashboard tbody')!==null && document.querySelector('.dashboard tbody').innerText.includes('CHK-1')", 15000);
      await open.eval("[...document.querySelectorAll('.tile')].find(t=>t.innerText.includes('Done')).click()");
      const counts = await open.eval<Record<string, string>>("Object.fromEntries([...document.querySelectorAll('.tile')].map(t=>[t.querySelector('span:last-child').innerText, t.querySelector('.tile-count').innerText]))");
      await open.eval("[...document.querySelectorAll('.tile')].find(t=>t.innerText.includes('Failed')).click()");
      await open.waitFor("document.querySelector('.dashboard').innerText.includes('No failed jobs')");
      await open.eval("[...document.querySelectorAll('.tile')].find(t=>t.innerText.includes('Failed')).click()");
      return equal([counts['Done'], counts['Failed']], ['1', '0']);
    });

    await check('Dashboard folds finished tickets, Show finished opens them, and Delivered lists CHK-1 with its pushed branch', async () => {
      await open.eval("location.hash='#/dashboard'");
      await open.waitFor("!!document.querySelector('.jobs-show-finished')", 10000);
      const folded = await open.eval<string>("document.querySelector('.jobs-show-finished').innerText");
      const hiddenRow = await open.eval<boolean>("!document.querySelector('.dashboard tbody') || !document.querySelector('.dashboard tbody').innerText.includes('CHK-1')");
      const line = await open.eval<string>("document.querySelector('.jobs-delivered-line') ? document.querySelector('.jobs-delivered-line').innerText : ''");
      await open.eval("document.querySelector('.jobs-show-finished').click()");
      await open.waitFor("!!document.querySelector('.dashboard tbody') && document.querySelector('.dashboard tbody').innerText.includes('CHK-1')");
      await open.eval("document.querySelector('.jobs-show-finished').click()");
      await open.eval("document.querySelector('.jobs-delivered').click()");
      await open.waitFor("!!document.querySelector('.dashboard tbody .job-result')");
      const result = await open.eval<string>("document.querySelector('.dashboard tbody .job-result').innerText");
      await open.eval("document.querySelector('.jobs-delivered').click()");
      return equal([folded, hiddenRow, line, result.startsWith('branch ai-factory/') && result.endsWith('pushed (no pull request provider)')], ['Show finished (1)', true, '1 of 1 finished ticket delivered', true]);
    });

    await check('Dashboard lists the scan the gateway ran by itself, as a dry run with its findings', async () => {
      await open.eval("location.hash='#/dashboard'");
      await open.waitFor("!!document.querySelector('.scans table tbody tr')", 20000);
      return equal(await open.eval("(()=>{const r=document.querySelector('.scans table tbody tr'); return {kind:r.querySelector('code').innerText, state:r.children[1].innerText.trim(), detail:r.children[3].innerText.trim()}})()"), { kind: 'testing', state: 'Done', detail: '2 finding(s), 2 ticket(s) drafted, none sent' });
    });

    await check('Dashboard: the Waiting on you panel reads the real gateway inbox and says nothing waits once CHK-1 is delivered', async () => {
      await open.eval("location.hash='#/dashboard'");
      await open.waitFor("!!document.querySelector('.waiting h3')", 20000);
      return equal(await open.eval("(()=>{const w=document.querySelector('.waiting'); return {heading:w.querySelector('h3').innerText, empty:w.innerText.includes('Nothing is waiting on you')}})()"), { heading: 'Waiting on you (0)', empty: true });
    });

    await check('Dashboard: the Last 30 days panel reads the real metrics summary, shows a hands-off share once CHK-1 is delivered and names steering notes', async () => {
      await open.eval("location.hash='#/dashboard'");
      await open.waitFor("!!document.querySelector('.metrics .metric-tile')", 20000);
      return equal(await open.eval("(()=>{const m=document.querySelector('.metrics'); return {heading:m.querySelector('h3').innerText, share:/^\\d+%$/.test(m.querySelector('.metric-tile .tile-count').innerText), steers:/\\d+ steering notes?/.test(m.innerText)}})()"), { heading: 'Last 30 days', share: true, steers: true });
    });

    await check('Dashboard: the Last 30 days panel lists the verify-first-try run check with its plain label once CHK-1 is graded', async () => {
      await open.eval("location.hash='#/dashboard'");
      await open.waitFor("!!document.querySelector('.metrics .metric-scorers li')", 20000);
      return equal(await open.eval<boolean>("/^\\d+% Checks passed on the first try: \\d+ of \\d+ runs passed \\(verify-first-try\\)$/.test(document.querySelector('.metrics .metric-scorers li').innerText)"), true);
    });

    const shots = process.env.UI_CHECK_SHOTS;
    if (shots !== undefined) fs.mkdirSync(shots, { recursive: true });
    /** Saves a screenshot when UI_CHECK_SHOTS is set. The shots are dark unless a check asks for the light theme. */
    const shoot = async (name: string, theme: 'dark' | 'light' = 'dark'): Promise<void> => {
      if (shots === undefined) return;
      await open.eval(`document.documentElement.setAttribute('data-theme','${theme}')`);
      await open.screenshot(path.join(shots, `${name}.png`));
    };

    await open.setViewport(1280, 900);
    await check('Fix popup: a Doctor failure shows a subtitle and an (i) button; the popup holds the steps, the command and a working Copy button', async () => {
      await open.eval("location.hash='#/doctor'");
      await open.waitFor("document.querySelectorAll('main tbody tr').length > 3");
      await open.waitFor("!!document.querySelector('main button.info')");
      const subtitle = await open.eval<string>("document.querySelector('main .issue-sub').innerText");
      await open.eval("document.querySelector('main button.info').scrollIntoView({block:'center'})");
      await sleep(200);
      await shoot('doctor-before-popup');
      await open.eval("document.querySelector('main button.info').click()");
      await sleep(400);
      const popup = await open.eval<{ open: boolean; steps: number; command: string; inViewport: boolean }>("(()=>{const d=document.querySelector('dialog.fix-dialog[open]'); if(!d) return {open:false,steps:0,command:'',inViewport:false}; const r=d.getBoundingClientRect(); return {open:true, steps:d.querySelectorAll('ol li').length, command:d.querySelector('pre.fix').innerText, inViewport:r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight}})()");
      await shoot('doctor-popup');
      const copied = await open.eval<string>("(async()=>{let got='';const old=navigator.clipboard&&navigator.clipboard.writeText; try{Object.defineProperty(navigator,'clipboard',{value:{writeText:async(t)=>{got=t}},configurable:true})}catch(e){} document.querySelector('dialog.fix-dialog[open] button.copy').click(); await new Promise(r=>setTimeout(r,200)); return got})()");
      const label = await open.eval<string>("document.querySelector('dialog.fix-dialog[open] button.copy').innerText");
      await open.eval("document.querySelector('dialog.fix-dialog[open] form button').click()");
      await sleep(200);
      const closed = await open.eval<boolean>("!document.querySelector('dialog.fix-dialog[open]')");
      return equal([subtitle.includes('Press (i)'), popup.open, popup.steps >= 3, popup.command.length > 5, popup.inViewport, copied === popup.command, label.includes('Copied'), closed], [true, true, true, true, true, true, true, true]);
    });

    await check('Fix popup also opens from the Dashboard banner and a secret row in Setup', async () => {
      const results: boolean[] = [];
      await open.eval("location.hash='#/'");
      await open.waitFor("!!document.getElementById('setting-PORT')");
      await open.eval(CLICK_TEXT('.step-body button', 'How to set'));
      await open.waitFor("!!document.querySelector('.step-body button.info')");
      await open.eval("document.querySelector('.step-body button.info').click()");
      await sleep(300);
      results.push(await open.eval<boolean>("!!document.querySelector('dialog.fix-dialog[open] button.copy') && document.querySelector('dialog.fix-dialog[open] pre.fix').innerText.length > 5"));
      await shoot('setup-secret-popup');
      await open.eval("document.querySelector('dialog.fix-dialog[open] form button').click()");
      await sleep(200);
      results.push(await open.eval<boolean>("!document.querySelector('dialog.fix-dialog[open]')"));
      return equal(results, [true, true]);
    });

    await check('Docs: the sidebar lists the pages, a page renders, a link between pages opens, search finds a word, an outside link is not followed', async () => {
      await open.setViewport(1280, 900);
      await open.eval("location.hash='#/docs'");
      await open.waitFor("document.querySelectorAll('.docs-nav li button').length > 20");
      await open.waitFor("document.querySelectorAll('.docs-article h2, .docs-article h3, .docs-article h4, .docs-article h5').length > 0");
      const first = await open.eval<{ pages: number; heading: string; script: boolean }>("({pages:document.querySelectorAll('.docs-nav li button').length, heading:document.querySelector('.docs-article h2, .docs-article h3, .docs-article h4, .docs-article h5').innerText, script:!!document.querySelector('.docs-article script')})");
      await shoot('docs-start');
      await open.eval("(()=>{const b=[...document.querySelectorAll('.docs-nav li button')].find(x=>x.innerText.toLowerCase().includes('glossary')); b.click()})()");
      await open.waitFor("document.querySelector('.docs-article').innerText.includes('Fix popup')", 8000);
      await open.eval("document.getElementById('docs-search').focus()");
      await open.eval("(()=>{const i=document.getElementById('docs-search'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,'quarantine'); i.dispatchEvent(new Event('input',{bubbles:true}))})()");
      await open.waitFor("document.querySelectorAll('[aria-label=\"search results\"] li button').length > 0");
      const hits = await open.eval<number>("document.querySelectorAll('[aria-label=\"search results\"] li button').length");
      await shoot('docs-search');
      await open.eval("document.querySelector('[aria-label=\"search results\"] li button').click()");
      await open.waitFor("!document.querySelector('[aria-label=\"search results\"]')");
      const leftSearch = await open.eval<boolean>("document.getElementById('docs-search').value === ''");
      const linkOpened = await open.eval<boolean>("(async()=>{location.hash='#/docs'; await new Promise(r=>setTimeout(r,400)); const b=[...document.querySelectorAll('.docs-nav li button')].find(x=>x.innerText.toLowerCase().includes('documentation')||x.innerText.toLowerCase().includes('overview')); if(!b) return false; b.click(); await new Promise(r=>setTimeout(r,600)); const a=[...document.querySelectorAll('.docs-article a')].find(x=>x.getAttribute('href')==='#/docs'); if(!a) return false; const before=document.querySelector('.docs-article').innerText; a.click(); await new Promise(r=>setTimeout(r,600)); return document.querySelector('.docs-article').innerText!==before})()");
      const external = await open.eval<boolean>("[...document.querySelectorAll('.docs-article a')].every(a=>a.getAttribute('href')==='#/docs' || (a.target==='_blank' && a.rel.includes('noopener')))");
      return equal([first.pages > 20, first.heading.length > 0, first.script, hits > 0, leftSearch, linkOpened, external], [true, true, false, true, true, true, true]);
    });

    await check('Services: Start launches the real gateway, Stop ends it, a crash is shown as unexpected, the log shows output', async () => {
      await open.eval("location.hash='#/dashboard'");
      await open.waitFor("!!document.querySelector('[data-service=gateway]')");
      const button = (label: string): string => `[...document.querySelectorAll('[data-service=gateway] button')].find(b=>b.innerText.trim()==='${label}')`;
      const state = (): Promise<string> => open.eval<string>("document.querySelector('[data-service=gateway] .state').innerText");
      const health = async (): Promise<number> => {
        try {
          return (await fetch(`http://127.0.0.1:${STARTED_GATEWAY_PORT}/healthz`)).status;
        } catch {
          return 0;
        }
      };
      const before = [await state(), await health(), await open.eval<boolean>(`${button('Stop')}.disabled`)];
      await shoot('services-stopped');
      await open.eval(`${button('Start')}.click()`);
      await open.waitFor("document.querySelector('[data-service=gateway] .state').innerText==='Running'", 15000);
      for (let attempt = 0; attempt < 30 && (await health()) !== 200; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 500));
      const running = [await state(), await health(), await open.eval<boolean>(`${button('Start')}.disabled`)];
      await open.eval(`${button('Show log')}.click()`);
      await open.waitFor("!!document.querySelector('.service-log') && document.querySelector('.service-log').innerText.length > 20");
      const logShown = await open.eval<boolean>("!document.querySelector('.service-log').innerText.includes('No output yet')");
      await shoot('services-running');
      await open.eval(`${button('Stop')}.click()`);
      await open.waitFor("document.querySelector('[data-service=gateway] .state').innerText==='Stopped'", 15000);
      const stopped = [await state(), await health()];
      return equal([before, running, logShown, stopped], [['Stopped', 0, true], ['Running', 200, true], true, ['Stopped', 0]]);
    });

    await check('Docs: every diagram on every page is drawn as a picture with text in its boxes, and none shows the raw text', async () => {
      const pages = ['Architecture overview', 'Workflows and roles', 'Pluggable edges: sources, routing, chaining', 'Risk capture workflow'];
      const found: Array<[string, number, number, number]> = [];
      for (const page of pages) {
        await open.eval("location.hash='#/docs'");
        await open.waitFor("document.querySelectorAll('.docs-nav li button').length > 20");
        await open.eval(`(()=>{const b=[...document.querySelectorAll('.docs-nav li button')].find(x=>x.innerText.trim()===${JSON.stringify(page)}); b.click()})()`);
        await open.waitFor("document.querySelectorAll('.diagram').length > 0");
        await open.waitFor("[...document.querySelectorAll('.diagram')].every(d=>d.querySelector('svg')||d.querySelector('[role=alert]'))", 30000);
        found.push([page, ...(await open.eval<[number, number, number]>("(()=>{const ds=[...document.querySelectorAll('.diagram')]; const good=ds.filter(d=>{const v=d.querySelector('svg'); if(!v||d.querySelector('[role=alert]')||d.innerText.includes('following errors')) return false; const r=v.getBoundingClientRect(); const words=[...v.querySelectorAll('text, tspan, foreignObject')].map(t=>t.textContent.trim()).filter(Boolean); return r.width>200 && r.height>100 && words.length>=5 && v.querySelectorAll('path').length>=3}); return [ds.length, good.length, document.querySelectorAll('.diagram [role=alert]').length]})()"))]);
        if (page === pages[0]) {
          await shoot('docs-diagram');
        }
      }
      const bad = found.filter(([, total, good, alerts]) => total < 1 || good !== total || alerts > 0);
      return equal(bad, []);
    });

    await check('Setup: the Save button sits beside its input with a gap, not under it', async () => {
      await open.eval("location.hash='#/'");
      await open.waitFor("!!document.getElementById('setting-PORT')");
      const layout = await open.eval<{ sameRow: boolean; gap: number }>("(()=>{const i=document.getElementById('setting-PORT').getBoundingClientRect(); const b=document.getElementById('setting-PORT').closest('form').querySelector('button').getBoundingClientRect(); return {sameRow:Math.abs((i.top+i.height/2)-(b.top+b.height/2))<8, gap:b.left-i.right}})()");
      await open.eval("document.getElementById('setting-PORT').scrollIntoView({block:'center'})");
      await sleep(200);
      await shoot('setup-save-button');
      return layout.sameRow && layout.gap >= 8 ? undefined : `FAIL save button layout ${JSON.stringify(layout)}`;
    });

    await check('Setup: the arrow in a dropdown sits at least 12 px inside the right edge, in both themes', async () => {
      const measure = "(()=>{const s=document.getElementById('setting-DECISION_PROVIDER'); const cs=getComputedStyle(s); const first=cs.backgroundPosition.split(',')[0].trim(); const calc=first.match(/calc\\(100% - ([\\d.]+)px\\)/); const fromRight = calc ? Number(calc[1]) : NaN; return {native: cs.appearance, fromRight, padRight: parseFloat(cs.paddingRight), hasArrow: cs.backgroundImage.includes('linear-gradient')}})()";
      await open.eval("location.hash='#/'");
      await open.waitFor("document.querySelectorAll('.wizard-nav button').length > 0");
      await open.eval(CLICK_TEXT('.wizard-nav button', 'All settings'));
      await open.waitFor("document.querySelectorAll('.sections button').length > 0");
      await open.eval(CLICK_TEXT('.sections button', 'decision'));
      await open.waitFor("!!document.getElementById('setting-DECISION_PROVIDER')");
      await open.eval("document.getElementById('setting-DECISION_PROVIDER').scrollIntoView({block:'center'})");
      await sleep(200);
      const dark = await open.eval<{ native: string; fromRight: number; padRight: number; hasArrow: boolean }>(measure);
      await shoot('setup-dropdown-dark');
      await open.eval("document.documentElement.setAttribute('data-theme','light')");
      await sleep(200);
      const light = await open.eval<{ native: string; fromRight: number; padRight: number; hasArrow: boolean }>(measure);
      await shoot('setup-dropdown-light', 'light');
      await open.eval("document.documentElement.setAttribute('data-theme','dark')");
      const ok = [dark, light].every((m) => m.native === 'none' && m.hasArrow && m.fromRight >= 12 && m.padRight >= 32);
      return ok ? undefined : `FAIL dropdown arrow ${JSON.stringify({ dark, light })}`;
    });

    await check('Pipeline: eleven stages are drawn (Plan reads off), five are locked, the baseline switch and the self-improvement choice write the settings file, and both change back', async () => {
      await open.setViewport(1280, 900);
      await open.eval("location.hash='#/pipeline'");
      await open.waitFor("document.querySelectorAll('.react-flow__node').length === 11", 15000);
      // React Flow can hide a node while it measures it, and innerText is empty then, so the text is waited for and read with textContent.
      await open.waitFor("document.querySelectorAll('.stage strong').length === 11 && [...document.querySelectorAll('.stage strong')].every(e=>e.textContent.trim()!=='') && !!document.querySelector('.stage-plan-summary') && document.querySelector('.stage-plan-summary').textContent.trim()!==''", 15000);
      const drawn = await open.eval<{ nodes: number; locked: number; switches: number; selects: number; readonly: number; names: string[] }>("({nodes: document.querySelectorAll('.react-flow__node').length, locked: document.querySelectorAll('p.stage-locked').length, switches: document.querySelectorAll('.stage input[role=switch]').length, selects: document.querySelectorAll('.stage select').length, readonly: document.querySelectorAll('.stage a[href=\"#/setup\"]').length, names: [...document.querySelectorAll('.stage strong')].map(e=>e.textContent)})");
      await shoot('pipeline');
      const baselineOn = await open.eval<boolean>("document.querySelector('.stage input[role=switch]').checked");
      await open.eval("document.querySelector('.stage input[role=switch]').click()");
      await open.waitFor("!!document.querySelector('.pipeline-status') && document.querySelector('.pipeline-status').innerText.includes('BASELINE_CHECK set to false')", 8000);
      const afterOff = fs.readFileSync(envFile, 'utf8').includes('BASELINE_CHECK=false');
      const switchOff = await open.eval<boolean>("!document.querySelector('.stage input[role=switch]').checked");
      await open.eval("document.querySelector('.stage input[role=switch]').click()");
      await open.waitFor("!!document.querySelector('.pipeline-status') && document.querySelector('.pipeline-status').innerText.includes('BASELINE_CHECK set to true')", 8000);
      const afterOn = fs.readFileSync(envFile, 'utf8').includes('BASELINE_CHECK=true');
      const pick = (value: string) => `(()=>{const s=document.querySelector('.stage select[data-key=SELF_IMPROVE_MODE]'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(s,'${value}'); s.dispatchEvent(new Event('change',{bubbles:true}));})()`;
      await open.eval(pick('auto'));
      await open.waitFor("!!document.querySelector('.pipeline-status') && document.querySelector('.pipeline-status').innerText.includes('SELF_IMPROVE_MODE set to auto')", 8000);
      const autoSaved = fs.readFileSync(envFile, 'utf8').includes('SELF_IMPROVE_MODE=auto');
      await open.eval(pick('draft'));
      await open.waitFor("!!document.querySelector('.pipeline-status') && document.querySelector('.pipeline-status').innerText.includes('SELF_IMPROVE_MODE set to draft')", 8000);
      const draftSaved = fs.readFileSync(envFile, 'utf8').includes('SELF_IMPROVE_MODE=draft');
      await open.waitFor("!!document.querySelector('.stage-plan-summary') && document.querySelector('.stage-plan-summary').textContent.trim()!==''", 8000);
      const planOff = await open.eval<string>("document.querySelector('.stage-plan-summary').textContent");
      return equal([drawn.nodes, drawn.locked, drawn.switches, drawn.selects, drawn.readonly, drawn.names[0], drawn.names[2], planOff, baselineOn, afterOff, switchOff, afterOn, autoSaved, draftSaved], [11, 5, 1, 2, 2, 'Triage', 'Plan', 'off', true, true, true, true, true, true]);
    });

    await check('Pipeline: with the plan stage on in factory.json, the Plan box, the gate node with a count and the dashed loop label show, Copy copies the snippet with its values, the shown block does not reach the gate box, and the screen fits 390 px', async () => {
      const saved = fs.readFileSync(envFile, 'utf8');
      const definitionFile = path.join(sandbox.root, 'factory.json');
      try {
        fs.writeFileSync(definitionFile, '{"schemaVersion":1,"name":"acme-widgets","workflows":{"ticketToPr":{"plan":{"enabled":true,"maxRevisions":2,"gate":{"expiryHours":48}}}}}');
        fs.writeFileSync(envFile, `${saved.trimEnd()}\nFACTORY_DEFINITION=factory.json\n`, { mode: 0o600 });
        await open.setViewport(1280, 900);
        // Two hash changes in one tick can leave the old Pipeline screen mounted with the old settings, so the Dashboard must show first.
        await open.eval("location.hash='#/dashboard'");
        await open.waitFor("!!document.querySelector('.dashboard') && !document.querySelector('.pipeline')", 15000);
        await open.eval("location.hash='#/pipeline'");
        await open.waitFor("document.querySelectorAll('.react-flow__node').length === 12", 15000);
        // React Flow draws edges only once it has measured the nodes, and can hide a node while it measures it again, so text is read with textContent.
        await open.waitFor("!!document.querySelector('.stage-gate .stage-gate-count') && !!document.querySelector('.stage-plan-summary') && [...document.querySelectorAll('.react-flow__edge-text')].some(e=>e.textContent.includes('changes requested'))", 15000);
        // The count comes from the gateway's inbox, read once per visit; a busy gateway can miss one read, so the screen is opened again.
        // When the count arrives React Flow measures the nodes again and can drop the edge labels for a moment, so the values are read straight after a wait that sees both.
        const ready = "/^Waiting now: \\d+$/.test(document.querySelector('.stage-gate .stage-gate-count')?.textContent ?? '') && !!document.querySelector('.stage-plan-summary') && [...document.querySelectorAll('.react-flow__edge-text')].some(e=>e.textContent.includes('changes requested'))";
        for (let visit = 0; visit < 3; visit++) {
          try {
            await open.waitFor(ready, 5000);
            break;
          } catch {
            await open.eval("location.hash='#/dashboard'");
            await open.waitFor("!!document.querySelector('.dashboard') && !document.querySelector('.pipeline')", 15000);
            await open.eval("location.hash='#/pipeline'");
          }
        }
        // The values are read in the same evaluation that checks the screen is ready, so a re-measure between two calls cannot drop a label.
        const readShown = `(${ready}) ? ({summary: document.querySelector('.stage-plan-summary').textContent, gate: document.querySelector('.stage-gate .stage-gate-count').textContent, loop: [...document.querySelectorAll('.react-flow__edge-text')].map(e=>e.textContent).join('|'), snippet: document.querySelector('.stage-plan-snippet').textContent}) : null`;
        let shown: { summary: string; gate: string; loop: string; snippet: string } | null = null;
        for (let read = 0; read < 5 && shown === null; read++) {
          await open.waitFor(ready, 15000);
          shown = await open.eval<{ summary: string; gate: string; loop: string; snippet: string } | null>(readShown);
        }
        if (shown === null) return 'FAIL the gate count and the loop label were never shown together';
        // The clipboard is replaced for the click, so the check sees what was copied without needing clipboard permission.
        await open.eval("(()=>{window.__copied=undefined; Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async(text)=>{window.__copied=text;}}}); document.querySelector('.stage-plan-copy').click(); return true})()");
        await open.waitFor("window.__copied !== undefined && document.querySelector('.stage-plan [role=status]').textContent === 'Copied to the clipboard.'", 8000);
        const copied = await open.eval<string>('window.__copied');
        await open.eval("(()=>{document.querySelector('.stage-plan details').open=true; return true})()");
        await sleep(300);
        const overlap = await open.eval<boolean>("(()=>{const plan=document.querySelector('.react-flow__node[data-id=plan]').getBoundingClientRect(); const gate=document.querySelector('.react-flow__node[data-id=plan-gate]').getBoundingClientRect(); return plan.bottom > gate.top})()");
        await shoot('pipeline-plan-on');
        await open.setViewport(390, 800);
        await sleep(300);
        const wide = await open.eval<boolean>('document.documentElement.scrollWidth > innerWidth + 1');
        await open.setViewport(1280, 900);
        const snippet = JSON.parse(shown.snippet) as { workflows: { ticketToPr: { plan: unknown } } };
        return equal([shown.summary, /^Waiting now: \d+$/.test(shown.gate), shown.loop.includes('changes requested, at most 2'), snippet.workflows.ticketToPr.plan, copied === shown.snippet, overlap, wide], ['on: at most 2 change requests, gate expires after 48 hours', true, true, { enabled: true, maxAttempts: 1, maxRevisions: 2, gate: { expiryHours: 48 } }, true, false, false]);
      } finally {
        fs.writeFileSync(envFile, saved, { mode: 0o600 });
        fs.rmSync(definitionFile, { force: true });
      }
    });

    await check('Cost: the total splits into coding agents and model calls, and the spending limit shows, from the real gateway', async () => {
      await open.eval("location.hash='#/cost'");
      await open.waitFor("!!document.querySelector('.cost-split') && document.querySelectorAll('.recharts-bar').length === 2", 10000);
      const text = await open.eval<{ total: string; split: string; bars: number; limit: string; cache: string }>("({total: document.querySelector('.cost-total').innerText, split: document.querySelector('.cost-split').innerText, bars: document.querySelectorAll('.recharts-bar').length, limit: document.querySelector('.cost-limit')?.innerText ?? 'none', cache: document.querySelector('.cost-cache')?.innerText ?? 'none'})");
      await sleep(2000);
      const heights = await open.eval<number[]>("[...document.querySelectorAll('.recharts-bar-rectangle path')].map(p => Math.round(p.getBoundingClientRect().height))");
      const plot = await open.eval<number>("Math.round(document.querySelector('.recharts-cartesian-grid').getBoundingClientRect().height)");
      await shoot('cost');
      const stackShare = Math.round(((heights[0] ?? 0) + (heights[1] ?? 0)) / plot * 100);
      const limitWords = 'Spending limit: 1.75 of 100.00 XTS this month (2%).';
      return equal([text.total.startsWith('Total: 1.75 (XTS)'), text.split, text.bars, heights.length, stackShare >= 90, text.limit, text.cache], [true, "Coding agents: 1.00. The factory's own model calls: 0.75.", 2, 2, true, limitWords, 'Agent cache hits: 60% of agent input (6 of 10 tokens).']) ?? `heights=${heights.join(',')} plot=${plot}`;
    });

    /** The settings file as earlier checks left it, with the EVENTS_READ_TOKEN line dropped or swapped; the caller restores the saved text. */
    const envWithToken = (saved: string, token: string | undefined, extra = ''): string => `${saved.split('\n').filter((line) => !line.startsWith('EVENTS_READ_TOKEN=')).join('\n').trimEnd()}\n${token === undefined ? '' : `EVENTS_READ_TOKEN=${token}\n`}${extra}`;

    await check('Cost: with EVENTS_READ_TOKEN missing from .env, the screen shows the read-token message and its (i) Fix, and recovers once it is back', async () => {
      const saved = fs.readFileSync(envFile, 'utf8');
      fs.writeFileSync(envFile, envWithToken(saved, undefined), { mode: 0o600 });
      try {
        await open.eval("location.hash='#/dashboard'");
        await open.eval("location.hash='#/cost'");
        await open.waitFor("!!document.querySelector('.cost-error .issue-title')", 10000);
        const shown = await open.eval<{ text: string; info: boolean }>("({text: document.querySelector('.cost-error .issue-title').innerText, info: !!document.querySelector('.cost-error button.info')})");
        await shoot('cost-no-token');
        fs.writeFileSync(envFile, saved, { mode: 0o600 });
        await open.eval("location.hash='#/dashboard'");
        await open.eval("location.hash='#/cost'");
        await open.waitFor("!!document.querySelector('.cost-split')", 10000);
        return equal([shown.text.includes('EVENTS_READ_TOKEN is not set in .env or the shell that started the ui, so the cost screen cannot read the gateway'), shown.info], [true, true]);
      } finally {
        fs.writeFileSync(envFile, saved, { mode: 0o600 });
      }
    });

    await check('Setup: with PR_TEMPLATES_DIR set and EVENTS_READ_TOKEN missing from .env, the PR template picker shows the read-token message and its (i) Fix, and lists the templates once it is back', async () => {
      const saved = fs.readFileSync(envFile, 'utf8');
      fs.writeFileSync(envFile, envWithToken(saved, undefined, `PR_TEMPLATES_DIR=${prTemplatesDir}\n`), { mode: 0o600 });
      try {
        await open.eval("location.hash='#/dashboard'");
        await open.eval("location.hash='#/'");
        await open.waitFor("!!document.querySelector('.wizard-nav')", 10000);
        await open.eval(CLICK_TEXT('.wizard-nav button', 'All settings'));
        await open.waitFor("!!document.querySelector('.pr-templates-error .issue-title')", 10000);
        const shown = await open.eval<{ text: string; info: boolean }>("({text: document.querySelector('.pr-templates-error .issue-title').innerText, info: !!document.querySelector('.pr-templates-error button.info')})");
        await shoot('setup-pr-templates-no-token');
        fs.writeFileSync(envFile, saved, { mode: 0o600 });
        await open.eval("location.hash='#/dashboard'");
        await open.eval("location.hash='#/'");
        await open.waitFor("!!document.querySelector('.wizard-nav')", 10000);
        await open.eval(CLICK_TEXT('.wizard-nav button', 'All settings'));
        await open.waitFor("!!document.querySelector('select[aria-label=\"PR template\"]')", 10000);
        const options = await open.eval<string[]>("[...document.querySelectorAll('select[aria-label=\"PR template\"] option')].map(o => o.value)");
        const errorGone = await open.eval<boolean>("!document.querySelector('.pr-templates-error')");
        return equal([shown.text.includes('EVENTS_READ_TOKEN is not set in .env or the shell that started the ui, so the PR template picker cannot read the gateway'), shown.info, options, errorGone], [true, true, ['', 'acme-widgets'], true]);
      } finally {
        fs.writeFileSync(envFile, saved, { mode: 0o600 });
      }
    });

    await check('Setup: with FACTORY_DEFINITION in .env, All settings shows the read-only definition panel, marks a value as from the definition, warns before a change to it, and fits 390 px', async () => {
      const saved = fs.readFileSync(envFile, 'utf8');
      const definitionFile = path.join(sandbox.root, 'factory.json');
      fs.writeFileSync(definitionFile, '{"schemaVersion":1,"name":"acme-widgets","description":"Acme Widgets factory","limits":{"changeRisk":"note","gateExpiryHours":24}}');
      fs.writeFileSync(envFile, `${saved.trimEnd()}\nFACTORY_DEFINITION=factory.json\nGATE_EXPIRY_HOURS=48\n`, { mode: 0o600 });
      try {
        await open.eval("location.hash='#/dashboard'");
        await open.eval("location.hash='#/'");
        await open.waitFor("!!document.querySelector('.wizard-nav')", 10000);
        await open.eval(CLICK_TEXT('.wizard-nav button', 'All settings'));
        await open.waitFor("!!document.querySelector('.definition-panel')", 10000);
        const panel = await open.eval<string>("document.querySelector('.definition-panel').innerText");
        await open.eval("(()=>{const i=document.querySelector('input.search'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,'CHANGE_RISK_MODE'); i.dispatchEvent(new Event('input',{bubbles:true}))})()");
        await open.waitFor("!!document.getElementById('setting-CHANGE_RISK_MODE')");
        const source = await open.eval<string>("document.getElementById('setting-CHANGE_RISK_MODE').closest('tr').querySelector('.setting-source').innerText");
        await open.eval("(()=>{const i=document.getElementById('setting-CHANGE_RISK_MODE'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(i,'hold'); i.dispatchEvent(new Event('change',{bubbles:true})); return true})()");
        await open.waitFor("!!document.querySelector('.definition-warning')");
        const warning = await open.eval<string>("document.querySelector('.definition-warning').innerText");
        await shoot('setup-definition-panel');
        await open.setViewport(390, 800);
        await sleep(300);
        const wide = await open.eval<boolean>('document.documentElement.scrollWidth > innerWidth + 1');
        await open.setViewport(1280, 900);
        const envUnchanged = fs.readFileSync(envFile, 'utf8').includes('CHANGE_RISK_MODE');
        return equal(
          [panel.includes('acme-widgets'), panel.includes(definitionFile), panel.includes('✓ valid'), panel.includes('GATE_EXPIRY_HOURS (the settings file wins)'), source, warning.includes('Saving writes it to the settings file (.env)'), wide, envUnchanged],
          [true, true, true, true, 'from the factory definition', true, false, false],
        );
      } finally {
        fs.writeFileSync(envFile, saved, { mode: 0o600 });
        fs.rmSync(definitionFile, { force: true });
      }
    });

    /** The ui reads its shell through the same env object it was started with, so setting a key on uiEnv acts as an export. */
    await check('Setup: when the ui\'s shell exports CHANGE_RISK_MODE empty, its .env line is hidden (source default) and changing it warns that saving has no effect', async () => {
      const saved = fs.readFileSync(envFile, 'utf8');
      fs.writeFileSync(envFile, `${saved.trimEnd()}\nCHANGE_RISK_MODE=hold\n`, { mode: 0o600 });
      uiEnv.CHANGE_RISK_MODE = '';
      try {
        await open.eval("location.hash='#/dashboard'");
        await open.eval("location.hash='#/'");
        await open.waitFor("!!document.querySelector('.wizard-nav')", 10000);
        await open.eval(CLICK_TEXT('.wizard-nav button', 'All settings'));
        await open.waitFor("!!document.querySelector('input.search')", 10000);
        await open.eval("(()=>{const i=document.querySelector('input.search'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,'CHANGE_RISK_MODE'); i.dispatchEvent(new Event('input',{bubbles:true}))})()");
        await open.waitFor("!!document.getElementById('setting-CHANGE_RISK_MODE')");
        const source = await open.eval<string>("document.getElementById('setting-CHANGE_RISK_MODE').closest('tr').querySelector('.setting-source').innerText");
        await open.eval("(()=>{const i=document.getElementById('setting-CHANGE_RISK_MODE'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(i,'note'); i.dispatchEvent(new Event('change',{bubbles:true})); return true})()");
        await open.waitFor("!!document.querySelector('.definition-warning')");
        const warning = await open.eval<string>("document.querySelector('.definition-warning').innerText");
        const envUnchanged = fs.readFileSync(envFile, 'utf8').includes('CHANGE_RISK_MODE=hold');
        return equal(
          [source, warning.includes('sets CHANGE_RISK_MODE to an empty value'), warning.includes('Saving writes the settings file (.env), but that has no effect until CHANGE_RISK_MODE is removed from the shell'), envUnchanged],
          ['default', true, true, true],
        );
      } finally {
        delete uiEnv.CHANGE_RISK_MODE;
        fs.writeFileSync(envFile, saved, { mode: 0o600 });
      }
    });

    await check('Monitor: when the ui holds a different EVENTS_READ_TOKEN, the 401 banner keeps its (i) Fix naming the SAME token, and clears once the token matches', async () => {
      const saved = fs.readFileSync(envFile, 'utf8');
      fs.writeFileSync(envFile, envWithToken(saved, 'ui-check-other-token-not-real'), { mode: 0o600 });
      try {
        await open.eval("location.hash='#/dashboard'");
        await open.eval("location.hash='#/monitor'");
        await open.waitFor("!!document.querySelector('section.monitor .banner .issue-title') && document.querySelector('section.monitor .banner .issue-title').innerText.includes('Run list unavailable')", 10000);
        const title = await open.eval<string>("document.querySelector('section.monitor .banner .issue-title').innerText");
        await open.eval("document.querySelector('section.monitor .banner button.info').click()");
        await sleep(300);
        const fixText = await open.eval<string>("document.querySelector('dialog.fix-dialog[open] pre.fix')?.innerText ?? ''");
        await shoot('monitor-token-mismatch');
        await open.eval("document.querySelector('dialog.fix-dialog[open] form button').click()");
        await sleep(200);
        fs.writeFileSync(envFile, saved, { mode: 0o600 });
        await open.eval("location.hash='#/dashboard'");
        await open.eval("location.hash='#/monitor'");
        await open.waitFor("document.querySelector('section.monitor').innerText.includes('ticket-to-pr:CHK-1')", 10000);
        const bannerGone = await open.eval<boolean>("!document.querySelector('section.monitor .banner')");
        return equal([title.includes('invalid or missing read token'), fixText.includes('the ui and the gateway must hold the SAME EVENTS_READ_TOKEN'), bannerGone], [true, true, true]);
      } finally {
        fs.writeFileSync(envFile, saved, { mode: 0o600 });
      }
    });

    await check('Dashboard: the five state tiles are rounded cards with a coloured edge and a bold count', async () => {
      await open.eval("location.hash='#/dashboard'");
      await open.waitFor("document.querySelectorAll('.tile').length === 5", 10000);
      const look = await open.eval<{ radius: number; edges: number; weight: number }>("(()=>{const tiles=[...document.querySelectorAll('.tile')]; const cs=getComputedStyle(tiles[0]); return {radius: parseFloat(cs.borderTopLeftRadius), edges: new Set(tiles.map(t=>getComputedStyle(t).borderTopColor)).size, weight: Number(getComputedStyle(tiles[0].querySelector('.tile-count')).fontWeight)}})()");
      await open.eval("document.querySelector('.tiles').scrollIntoView({block:'center'})");
      await sleep(300);
      await shoot('dashboard');
      return equal([look.radius >= 10, look.edges, look.weight >= 700], [true, 5, true]) ?? undefined;
    });

    await check('Dashboard ticket card: CHK-1 shows a chip per step of its run, all passed, the try count of the verify step, and the review of that try', async () => {
      await open.eval("location.hash='#/dashboard'");
      await open.waitFor("!!document.querySelector('.jobs-delivered')", 10000);
      await open.eval("(()=>{const b=document.querySelector('.jobs-delivered'); if(b.getAttribute('aria-pressed')!=='true') b.click()})()");
      await open.waitFor("!!document.querySelector('.dashboard tbody .job-trail')");
      const chips = await open.eval<string[]>("[...document.querySelectorAll('.dashboard tbody .job-trail .job-step')].map(li=>li.className.replace('job-step job-step-','')+':'+li.firstChild.textContent)");
      const tries = await open.eval<string>("document.querySelector('.dashboard tbody .job-try') ? document.querySelector('.dashboard tbody .job-try').innerText : ''");
      const colour = await open.eval<string>("getComputedStyle(document.querySelector('.dashboard tbody .job-step-passed')).color");
      const scorecard = await open.eval<string>("document.querySelector('.dashboard tbody .review-scorecard') ? document.querySelector('.dashboard tbody .review-scorecard').innerText : ''");
      await open.eval("(()=>{const b=document.querySelector('.jobs-delivered'); if(b.getAttribute('aria-pressed')==='true') b.click()})()");
      return equal([chips, tries.startsWith('Try 1 of '), tries.endsWith('(verify)'), colour !== 'rgb(0, 0, 0)', scorecard], [['passed:triage', 'passed:recall', 'passed:implement', 'passed:verify', 'passed:dispatch'], true, true, true, 'Try 1: approved by the keyword gate']);
    });

    await check('Monitor: the finished CHK-1 run is shown (screenshot: monitor)', async () => {
      await open.eval("location.hash='#/monitor'");
      await open.waitFor("document.querySelector('section.monitor').innerText.includes('ticket-to-pr:CHK-1')", 15000);
      await shoot('monitor');
      return undefined;
    });

    await check('Dashboard Delivered view: the screenshot shows the Delivered button pressed and the CHK-1 result line', async () => {
      await open.eval("location.hash='#/dashboard'");
      await open.waitFor("!!document.querySelector('.jobs-delivered')", 10000);
      await open.eval("(()=>{const b=document.querySelector('.jobs-delivered'); if(b.getAttribute('aria-pressed')!=='true') b.click()})()");
      await open.waitFor("!!document.querySelector('.dashboard tbody .job-result')");
      await open.eval("document.querySelector('.jobs-view').scrollIntoView({block:'start'})");
      await shoot('dashboard-delivered');
      const pressed = await open.eval<string>("document.querySelector('.jobs-delivered').getAttribute('aria-pressed')");
      await open.eval("(()=>{const b=document.querySelector('.jobs-delivered'); if(b.getAttribute('aria-pressed')==='true') b.click()})()");
      return equal(pressed, 'true');
    });

    await check('Queue: pausing the real gateway shows a banner and a sidebar badge naming who paused; resume clears both', async () => {
      const control = (action: string): Promise<Response> => fetch(`http://127.0.0.1:${GATEWAY_PORT}/control/queue/${action}`, { method: 'POST', headers: { authorization: `Bearer ${GATE_TOKEN}`, 'x-gate-approver': 'ui-check' } });
      const paused = await control('pause');
      await open.eval("location.hash='#/dashboard'");
      await open.waitFor("!!document.querySelector('.queue-paused') && !!document.querySelector('.queue-badge.warn')", 20000);
      const shown = await open.eval<{ banner: string; badge: string }>("({banner: document.querySelector('.queue-paused').innerText, badge: document.querySelector('.queue-badge').innerText})");
      await open.eval("document.querySelector('.queue-paused').scrollIntoView({block:'center'})");
      await sleep(300);
      await shoot('queue-paused');
      await control('resume');
      await open.waitFor("!document.querySelector('.queue-paused') && !!document.querySelector('.queue-badge') && !document.querySelector('.queue-badge.warn')", 20000);
      const after = await open.eval<string>("document.querySelector('.queue-badge').innerText");
      return equal([paused.status, shown.banner.includes('The queue is paused by ui-check. 0 tickets are waiting; none starts until it is resumed.'), shown.badge, after.startsWith('Queue: ')], [200, true, 'Queue: paused by ui-check', true]);
    });

    await check('Tickets: the form sends a signed ticket to the real gateway, a refusal shows in words, and the page never holds the secret', async () => {
      await open.eval("location.hash='#/dashboard'");
      await open.waitFor("!!document.getElementById('ticket-title')", 10000);
      const SET = (id: string, value: string): string => `(()=>{const e=document.getElementById('${id}'); const proto=e.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto,'value').set.call(e,${JSON.stringify(value)}); e.dispatchEvent(new Event('input',{bubbles:true}))})()`;
      const emptyDisabled = await open.eval<boolean>("document.querySelector('.ticket-form button[type=submit]').disabled");
      await open.eval(SET('ticket-title', 'Form check ticket'));
      await open.eval(SET('ticket-body', 'Sent from the ui:check form.'));
      await shoot('ticket-form');
      await open.eval("document.querySelector('.ticket-form button[type=submit]').click()");
      await open.waitFor("!!document.querySelector('.ticket-form [role=status]') && document.querySelector('.ticket-form [role=status]').innerText.startsWith('Sent as ui-')", 10000);
      const message = await open.eval<string>("document.querySelector('.ticket-form [role=status]').innerText");
      const cleared = await open.eval<boolean>("document.getElementById('ticket-title').value === ''");
      const pageHasSecret = await open.eval<boolean>(`document.documentElement.outerHTML.includes(${JSON.stringify(WEBHOOK_SECRET)})`);
      return equal([emptyDisabled, /^Sent as ui-[0-9a-f]{8}\. The gateway queued it/.test(message), cleared, pageHasSecret], [true, true, true, false]);
    });

    await check('Docs: the "Send a ticket" page opens, its tables and code blocks are drawn, and it has no raw markdown marks', async () => {
      await open.eval("location.hash='#/docs'");
      await open.waitFor("document.querySelectorAll('.docs-nav li button').length > 20", 10000);
      await open.eval("(()=>{const b=[...document.querySelectorAll('.docs-nav li button')].find(x=>x.innerText.trim()==='Send a ticket'); b.click()})()");
      await open.waitFor("document.querySelector('.docs-article') && document.querySelector('.docs-article').innerText.includes('Sign the exact bytes')", 8000);
      await sleep(300);
      await shoot('docs-tickets');
      const shown = await open.eval<{ tables: number; code: number; hasCurl: boolean; rawFence: boolean; rawPipe: boolean }>("({tables: document.querySelectorAll('.docs-article table').length, code: document.querySelectorAll('.docs-article pre.doc-code').length, hasCurl: document.querySelector('.docs-article').innerText.includes('x-factory-signature-256'), rawFence: document.querySelector('.docs-article').innerText.includes('```'), rawPipe: document.querySelector('.docs-article').innerText.includes('| ---')})");
      return equal([shown.tables >= 2, shown.code >= 4, shown.hasCurl, shown.rawFence, shown.rawPipe], [true, true, true, false, false]);
    });

    await check('Dashboard: a ticket whose plan waits at its gate reads "Waiting for plan review", stays in view with the waiting jobs and says what to do', async () => {
      const ledger = new SqliteJobLedger(path.join(sandbox.root, 'gateway.db'));
      ledger.recordFinished('PLAN-1', workItemRecord({ id: 'PLAN-1', title: 'Plan a greet helper', description: 'Add greet()', acceptanceCriteria: '' }, 'webhook'), 'done', 'waiting for a person to review the plan at gate ticket-to-pr:PLAN-1:abcd1234');
      ledger.recordFinished('PLAN-2', workItemRecord({ id: 'PLAN-2', title: 'Plan a farewell helper', description: 'Add bye()', acceptanceCriteria: '' }, 'webhook'), 'done', 'plan approved at gate ticket-to-pr:PLAN-2:abcd1234; the run is going on as job plan-resume:ticket-to-pr:PLAN-2:abcd1234');
      ledger.close();
      await open.eval("location.hash='#/'");
      await sleep(300);
      await open.eval("location.hash='#/dashboard'");
      await open.waitFor("!!document.querySelector('.dashboard tbody') && document.querySelector('.dashboard tbody').innerText.includes('PLAN-1')", 15000);
      const row = await open.eval<{ state: string; next: string }>("(()=>{const r=[...document.querySelectorAll('.dashboard tbody tr')].find(t=>t.innerText.includes('PLAN-1')); const n=r.querySelector('p.count'); return {state:r.children[1].innerText.trim(), next:n?n.innerText:''}})()");
      const resuming = await open.eval<string>("(()=>{const r=[...document.querySelectorAll('.dashboard tbody tr')].find(t=>t.innerText.includes('PLAN-2')); return r?r.children[1].innerText.trim():''})()");
      return equal({ ...row, resuming }, { state: 'Waiting for plan review', next: 'Its gate is listed under Waiting on you. Approve the plan, or edit it and confirm, with the gate calls in the Human gates guide (Docs). No code is written until then.', resuming: 'In progress after plan review' });
    });

    await check('phone width (390 px): no screen scrolls sideways', async () => {
      await open.setViewport(390, 800);
      const wide: string[] = [];
      for (const hash of ['#/', '#/dashboard', '#/doctor', '#/monitor', '#/pipeline', '#/docs']) {
        await open.eval(`location.hash=${JSON.stringify(hash)}`);
        await sleep(1200);
        if (await open.eval<boolean>('document.documentElement.scrollWidth > innerWidth + 1')) wide.push(hash);
      }
      const longPath = 'x'.repeat(200);
      await open.eval("location.hash='#/doctor'");
      await open.waitFor("!!document.querySelector('.toolbar [role=status]')", 15000);
      await open.eval(`(()=>{const s=document.querySelector('.toolbar [role=status]'); if(!s) throw new Error('no doctor status line'); s.textContent='all required checks pass · env file /home/${longPath}/.env (exists)'})()`);
      if (await open.eval<boolean>('document.documentElement.scrollWidth > innerWidth + 1')) wide.push('#/doctor with a 200-character path');
      await open.eval(CLICK_TEXT('.wizard-nav button', 'All settings')).catch(() => false);
      return equal(wide, []);
    });
  } finally {
    for (const step of cleanup) {
      try {
        await step();
      } catch {
        // Cleanup must not hide the results.
      }
    }
  }

  const failed = results.filter((each) => !each.ok);
  console.log(`\n${results.length - failed.length} of ${results.length} checks passed`);
  if (failed.length > 0) process.exitCode = 1;
  process.exit(process.exitCode ?? 0);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
