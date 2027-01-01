#!/usr/bin/env node
// CodeBridge one-command setup.   Usage:  node scripts/codebridge.mjs <setup|start|doctor|fix> [flags]
//   setup   build, package and install the extension, create secrets, deploy or prepare the relay, pair
//   start   local mode only: run the relay (and a Cloudflare quick tunnel if cloudflared is installed)
//   doctor  check every link and say what to fix
//   fix     reinstall the extension into your everyday VS Code and wait until it is online (run from ANY folder)
// Flags: --local | --cloudflare   choose the relay mode (setup)
//        --deploy                (fix) also redeploy the Cloudflare relay
//        --repair                (fix) re-pair the extension with the relay
//        --rotate                 create new secrets (revokes the old device key and passphrase)
//        --dry-run                do everything except deploy to Cloudflare / open editor links
// Zero dependencies: only Node built-ins.
import { spawnSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME_DIR = path.join(os.homedir(), '.codebridge');
const CONFIG = path.join(HOME_DIR, 'config.json');
const PAIRING = path.join(HOME_DIR, 'pairing.json');
const VSIX = path.join(ROOT, 'codebridge.vsix');
const EXT_ID = 'codebridge.codebridge';
const LOCAL_URL = 'http://127.0.0.1:8787';
const EDITORS = [
  { cmd: 'code', scheme: 'vscode', name: 'VS Code' },
  { cmd: 'cursor', scheme: 'cursor', name: 'Cursor' },
  { cmd: 'codium', scheme: 'vscodium', name: 'VSCodium' },
  { cmd: 'windsurf', scheme: 'windsurf', name: 'Windsurf' },
];
const ALLOWED_REDIRECTS = 'claude.ai,chatgpt.com,localhost,127.0.0.1';

const args = process.argv.slice(2);
const command = args[0];
const flag = (f) => args.includes(f);
const dryRun = flag('--dry-run');

const say = (m = '') => console.log(m);
const step = (m) => console.log(`\n==> ${m}`);
const ok = (m) => console.log(`    OK  ${m}`);
const warn = (m) => console.log(`    !!  ${m}`);
function fail(m) { console.error(`\nFAILED: ${m}`); process.exit(1); }

const win = process.platform === 'win32';
const q = (a) => (win && /[\s&()^|<>"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
function run(cmd, a = [], opts = {}) {
  const r = spawnSync(win ? q(cmd) : cmd, win ? a.map(q) : a, {
    cwd: ROOT, shell: win, encoding: 'utf8', stdio: opts.capture ? 'pipe' : 'inherit', ...opts,
  });
  return { status: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch { return undefined; }
}
function writePrivate(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 });
}

// ---- secrets: same scheme as relay/scripts/secrets.mjs, but reused on re-run so upgrades never break pairing
function ensureSecrets(rotate) {
  const cfg = loadConfig() ?? {};
  if (!rotate && cfg.deviceKey && cfg.deviceKeyHash && cfg.tokenSecret && cfg.ownerPassHash && cfg.envelopeSigningKey) {
    return { cfg, passphrase: undefined };
  }
  const passphrase = crypto.randomBytes(16).toString('hex');
  const deviceKey = crypto.randomBytes(32).toString('hex');
  const salt = crypto.randomBytes(16);
  const iterations = 10000;
  const derived = crypto.pbkdf2Sync(passphrase, salt, iterations, 32, 'sha256');
  return {
    passphrase,
    cfg: {
      ...cfg,
      tokenSecret: crypto.randomBytes(32).toString('hex'),
      // Separate HMAC key for authorization envelopes, distinct from the
      // device-authentication key and from the token-signing secret.
      envelopeSigningKey: crypto.randomBytes(32).toString('hex'),
      deviceKey,
      deviceKeyHash: crypto.createHash('sha256').update(deviceKey).digest('hex'),
      ownerPassHash: `${salt.toString('hex')}:${iterations}:${derived.toString('hex')}`,
      rotated: true,
    },
  };
}

function findEditors() {
  return EDITORS.filter((e) => run(e.cmd, ['--version'], { capture: true }).status === 0);
}

function buildAndPackage() {
  step('Building and packaging the extension');
  if (!fs.existsSync(path.join(ROOT, 'node_modules'))) {
    if (run('npm', ['install', '--no-audit', '--no-fund']).status !== 0) fail('npm install failed.');
  }
  if (run('npm', ['run', 'build']).status !== 0) fail('Build failed. Fix the errors above and run setup again.');
  if (run('npm', ['run', 'package', '-w', 'extension']).status !== 0) fail('Packaging the extension failed.');
  if (!fs.existsSync(VSIX)) fail(`Expected ${VSIX} but it was not created.`);
  ok('codebridge.vsix is ready');
}

function installExtension(editors) {
  step('Installing the extension');
  if (editors.length === 0) {
    warn('No VS Code-family command found on PATH (code, cursor, codium, windsurf).');
    warn(`Install manually: open VS Code, Extensions panel, "..." menu, "Install from VSIX...", pick ${VSIX}`);
    return;
  }
  for (const e of editors) {
    const r = run(e.cmd, ['--install-extension', VSIX, '--force'], { capture: true });
    r.status === 0 ? ok(`${e.name}: installed`) : warn(`${e.name}: install failed\n${r.out}`);
  }
}

function pair(editors, relayUrl, deviceKey, envelopeSigningKey) {
  step('Pairing the extension with the relay');
  writePrivate(PAIRING, { relayUrl, deviceKey, ...(envelopeSigningKey ? { envelopeSigningKey } : {}) });
  const e = editors[0];
  if (!e) {
    warn('No editor command found. After installing the .vsix, run this in VS Code: "CodeBridge: Set Device Key"');
    warn(`and set the setting codebridge.relayUrl to ${relayUrl}`);
    return;
  }
  const r = run(e.cmd, ['--open-url', `${e.scheme}://${EXT_ID}/pair`], { capture: true });
  if (r.status === 0) ok(`${e.name} will ask you to approve the pairing. Click "Pair".`);
  else {
    warn(`Could not open ${e.name} automatically. Open it, run "CodeBridge: Set Device Key" and paste the key from ${CONFIG},`);
    warn(`then set the setting codebridge.relayUrl to ${relayUrl}`);
  }
}

async function chooseMode() {
  if (flag('--cloudflare')) return 'cloudflare';
  if (flag('--local')) return 'local';
  if (!process.stdin.isTTY) fail('Choose a mode: add --local or --cloudflare.');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  say('\nWhere should the relay run?');
  say('  1) On this computer (no account needed; web AI tools also need a tunnel)');
  say('  2) On Cloudflare (always on, free plan, needs a Cloudflare account)');
  const a = (await rl.question('Choose 1 or 2 [2]: ')).trim();
  rl.close();
  return a === '1' ? 'local' : 'cloudflare';
}

async function setup() {
  say('CodeBridge setup');
  const mode = await chooseMode();
  if (!dryRun) {
    buildAndPackage();
  } else {
    say('(dry-run: skipping build and package)');
  }
  const editors = findEditors();

  if (!dryRun) {
    installExtension(editors);
  }

  const { cfg, passphrase } = ensureSecrets(flag('--rotate'));
  cfg.mode = mode;
  let relayUrl;

  if (mode === 'cloudflare') {
    if (!dryRun) {
      step('Signing in to Cloudflare');
      const who = run('npx', ['--yes', 'wrangler', 'whoami'], { capture: true });
      if (who.status !== 0 || /not authenticated/i.test(who.out)) {
        if (run('npx', ['--yes', 'wrangler', 'login']).status !== 0) fail('Cloudflare sign-in failed.');
      } else ok('already signed in');

      step('Deploying the relay');
      const dep = run('npx', ['--yes', 'wrangler', 'deploy'], { capture: true });
      say(dep.out);
      if (dep.status !== 0) fail('wrangler deploy failed. See the output above.');
      const m = dep.out.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i);
      const publicUrl = m?.[0] ?? cfg.publicUrl;
      if (!publicUrl) fail('Deployed, but could not read the Worker URL. Re-run and look for the "workers.dev" line.');
      cfg.publicUrl = publicUrl;
      ok(`relay is live at ${publicUrl}`);

      if (cfg.rotated) {
        step('Storing secrets in Cloudflare');
        for (const [name, value] of [
          ['TOKEN_SECRET', cfg.tokenSecret], ['OWNER_PASS_HASH', cfg.ownerPassHash], ['DEVICE_KEY_HASH', cfg.deviceKeyHash],
          ['ENVELOPE_SIGNING_SECRET', cfg.envelopeSigningKey],
        ]) {
          const r = run('npx', ['--yes', 'wrangler', 'secret', 'put', name], { capture: true, input: `${value}\n` });
          if (r.status !== 0) fail(`Could not store ${name}.\n${r.out}`);
          ok(name);
        }
        delete cfg.rotated;
      }
    } else {
      say('(dry-run: skipping Cloudflare sign-in, deploy, and secret storage)');
    }
    relayUrl = `${(cfg.publicUrl ?? 'https://your-worker.workers.dev').replace(/^https/, 'wss')}/connect`;
  } else {
    relayUrl = `${LOCAL_URL.replace(/^http/, 'ws')}/connect`;
    delete cfg.rotated;
  }

  if (!dryRun) {
    cfg.relayUrl = relayUrl;
    writePrivate(CONFIG, cfg);
    pair(editors, relayUrl, cfg.deviceKey, cfg.envelopeSigningKey);

    if (mode === 'cloudflare') {
      step('Checking the live relay');
      run('node', ['relay/scripts/check-relay.mjs', cfg.publicUrl]);
    }

    say('\n==================== DONE ====================');
    if (mode === 'cloudflare') {
      say(`Connector address for Claude / ChatGPT:  ${cfg.publicUrl}/mcp`);
    } else {
      say('Next: run   npm start   to start the relay. It prints the connector address.');
    }
    if (passphrase) {
      say(`\nOwner passphrase (shown once, save it in a password manager):\n  ${passphrase}`);
      say('You type it when Claude or ChatGPT asks you to approve the connection.');
    } else {
      say('\nSecrets were reused, so nothing changed for existing connections. Use --rotate to replace them.');
    }
    say('Check everything any time with:   npm run doctor');
  } else {
    say('\n==================== DRY-RUN DONE ====================');
    say(`Mode: ${mode === 'cloudflare' ? 'Cloudflare' : 'Local'}`);
    say(`Relay URL that would be used: ${relayUrl}`);
    say('(No secrets were stored, no extension was installed, no relay was deployed.)');
    say('Run without --dry-run to execute the full setup.');
  }
}

async function start() {
  const cfg = loadConfig();
  if (!cfg) fail('Not set up yet. Run: npm run setup');
  if (cfg.mode === 'cloudflare') {
    say(`Your relay runs on Cloudflare at ${cfg.publicUrl}. Nothing to start here. Check it with: npm run doctor`);
    return;
  }
  step('Starting the local relay on port 8787');
  const env = {
    ...process.env, PORT: '8787', TOKEN_SECRET: cfg.tokenSecret, OWNER_PASS_HASH: cfg.ownerPassHash,
    DEVICE_KEY_HASH: cfg.deviceKeyHash, ALLOWED_REDIRECT_HOSTS: ALLOWED_REDIRECTS,
    ...(cfg.envelopeSigningKey ? { ENVELOPE_SIGNING_SECRET: cfg.envelopeSigningKey } : {}),
  };
  const relay = spawn(win ? 'npx.cmd' : 'npx', ['tsx', 'relay/src/adapters/node/server.ts'], { cwd: ROOT, env, stdio: 'inherit', shell: win });
  const children = [relay];

  const hasTunnel = run('cloudflared', ['--version'], { capture: true }).status === 0;
  if (hasTunnel) {
    step('Opening a Cloudflare quick tunnel');
    const t = spawn('cloudflared', ['tunnel', '--url', 'http://127.0.0.1:8787'], { cwd: ROOT, shell: win });
    children.push(t);
    let shown = false;
    const watch = (b) => {
      const m = String(b).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
      if (m && !shown) {
        shown = true;
        say(`\nConnector address for Claude / ChatGPT:  ${m[0]}/mcp`);
        say('(This address changes each time you start the tunnel, so add it as a new connector.)');
      }
    };
    t.stdout.on('data', watch); t.stderr.on('data', watch);
  } else {
    say('\nLocal MCP clients can use:  http://127.0.0.1:8787/mcp');
    say('For Claude or ChatGPT on the web, install cloudflared (https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) and run npm start again,');
    say('or choose Cloudflare mode with: npm run setup -- --cloudflare');
  }
  const stop = () => { for (const c of children) { try { c.kill(); } catch {} } process.exit(0); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}

async function doctor() {
  let bad = 0;
  const check = (pass, good, hint) => { if (pass) ok(good); else { bad++; warn(hint); } };

  step('Environment');
  check(Number(process.versions.node.split('.')[0]) >= 18, `Node ${process.versions.node}`, 'Node 18 or newer is required.');
  const cfg = loadConfig();
  check(!!cfg, 'setup has been run', 'No setup found. Run: npm run setup');
  if (!cfg) return process.exit(1);

  step('Extension');
  const editors = findEditors();
  check(editors.length > 0, `found: ${editors.map((e) => e.name).join(', ')}`, 'No editor command on PATH. In VS Code run "Shell Command: Install \'code\' command in PATH".');
  for (const e of editors) {
    const r = run(e.cmd, ['--list-extensions'], { capture: true });
    check(r.out.toLowerCase().includes(EXT_ID), `${e.name}: CodeBridge installed`, `${e.name}: CodeBridge missing. Run: npm run setup`);
  }

  step('Relay');
  const base = cfg.mode === 'cloudflare' ? cfg.publicUrl : LOCAL_URL;
  try {
    const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(8000) });
    const body = await res.json();
    check(res.ok, `relay reachable at ${base}`, `Relay answered ${res.status}.`);
    check(body.online === true, 'a VS Code window is connected', 'Relay is up but no VS Code window is connected. Open VS Code and look for "CodeBridge: Connected" in the status bar; if it says offline, run npm run setup to pair again.');
  } catch (err) {
    check(false, '', cfg.mode === 'local'
      ? `Cannot reach ${base}. Start it with: npm start`
      : `Cannot reach ${base} (${err.message}). Check your internet connection, then: npm run setup`);
  }
  step('Protocol checks');
  if (run('node', ['relay/scripts/check-relay.mjs', base]).status !== 0) bad++;

  say(bad === 0 ? '\nAll good.' : `\n${bad} problem(s) found. Fix the lines marked !! above.`);
  process.exit(bad === 0 ? 0 : 1);
}

const SETTINGS_DIR = { code: 'Code', cursor: 'Cursor', codium: 'VSCodium', windsurf: 'Windsurf' };
function userSettingsPath(cmd) {
  const dir = SETTINGS_DIR[cmd];
  if (win) return path.join(process.env.APPDATA ?? '', dir, 'User', 'settings.json');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', dir, 'User', 'settings.json');
  return path.join(os.homedir(), '.config', dir, 'User', 'settings.json');
}
function readText(file) { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fix() {
  say('CodeBridge fix: make the extension start with VS Code, for every project');
  const cfg = loadConfig();
  if (!cfg) fail(`No setup found on this computer. Run once:\n  node "${path.join(ROOT, 'scripts', 'codebridge.mjs')}" setup --cloudflare`);
  const editors = findEditors();
  if (editors.length === 0) {
    fail('The "code" command was not found. Open VS Code, press Ctrl+Shift+P, run "Shell Command: Install \'code\' command in PATH", open a NEW terminal, then run this again.');
  }

  buildAndPackage();

  if (flag('--deploy') && cfg.mode === 'cloudflare') {
    step('Redeploying the relay');
    const dep = run('npx', ['--yes', 'wrangler', 'deploy'], { capture: true });
    say(dep.out);
    if (dep.status !== 0) fail('wrangler deploy failed. Run "npx wrangler login" and try again.');
    ok('relay updated');
  }

  installExtension(editors);

  step('Checking the extension is installed for every project');
  let repair = flag('--repair');
  const expected = cfg.relayUrl ?? `${(cfg.publicUrl ?? LOCAL_URL).replace(/^http/, 'ws')}/connect`;
  for (const e of editors) {
    const list = run(e.cmd, ['--list-extensions'], { capture: true });
    check2(list.out.toLowerCase().includes(EXT_ID), `${e.name}: CodeBridge is installed (it loads in every window, whatever folder is open)`, `${e.name}: install did not stick`);
    const settings = readText(userSettingsPath(e.cmd));
    const m = settings.match(/"codebridge\.relayUrl"\s*:\s*"([^"]*)"/);
    if (!m) { warn(`${e.name}: no relay address saved yet, will pair`); repair = true; }
    else if (m[1] !== expected) { warn(`${e.name}: relay address is ${m[1]}, expected ${expected}, will pair`); repair = true; }
    else ok(`${e.name}: relay address is correct`);
  }

  const wsSettings = readText(path.join(process.cwd(), '.vscode', 'settings.json'));
  if (/"codebridge\.(relayUrl|deviceKey|projects)"/.test(wsSettings)) {
    warn(`This folder's .vscode/settings.json overrides CodeBridge settings (${process.cwd()}).`);
    warn('Delete the "codebridge.*" lines there, otherwise this project will not use the paired relay.');
  }

  if (repair) pair(editors, expected, cfg.deviceKey);

  say('\n-> In VS Code now: press Ctrl+Shift+P, run "Developer: Reload Window".');
  say('   Waiting up to 2 minutes for the extension to come online...');
  const base = cfg.mode === 'cloudflare' ? cfg.publicUrl : LOCAL_URL;
  const until = Date.now() + 120000;
  while (Date.now() < until) {
    try {
      const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(6000) });
      if ((await res.json()).online === true) {
        say('\n==================== ONLINE ====================');
        say('The extension is connected. It now starts by itself every time VS Code opens.');
        say('One window is active at a time: the one you are working in (click into a window to switch).');
        return;
      }
    } catch {}
    await sleep(3000);
  }
  warn('Still offline. In VS Code open View > Output > "CodeBridge" and send me the last lines.');
  process.exit(1);
}
function check2(pass, good, bad) { if (pass) ok(good); else warn(bad); }

const commands = { setup, start, doctor, fix };
if (!commands[command] || flag('--help')) {
  say('Usage: node scripts/codebridge.mjs <setup|start|doctor|fix> [--local|--cloudflare] [--rotate]');
  process.exit(command ? 1 : 0);
}
await commands[command]();
