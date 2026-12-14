import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import QRCode from 'qrcode';
import { Automation } from './automation.mjs';
import { BACKUP_MAX_BYTES } from './wallet-backup.mjs';
import { WALLET_INPUT_LIMIT, walletId } from './local-wallet.mjs';
import { WindowsAwake } from './windows-awake.mjs';
import { WalletBalance } from './wallet-balance.mjs';
import { createVoucherReader, formatVoucherBalance } from './voucher-balance.mjs';
import { TestnetRuntime } from './testnet-runtime.mjs';

const exec = promisify(execFile);
const random = () => randomBytes(32).toString('base64url');
const MOBILE_PORT = 8443;
const MOBILE_LIFETIME = 7 * 86_400_000;

const ASSETS = new Map([
  ['/', ['index.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/styles.css', ['styles.css', 'text/css']],
]);

function response(res, status, data, contentType = 'application/json') {
  res.writeHead(status, { 'Content-Type': contentType + '; charset=utf-8' });
  res.end(contentType === 'application/json' ? JSON.stringify(data) : data);
}

async function readJson(req, maxBytes = 8192) {
  if (req.headers['content-type'] !== 'application/json') throw new Error('Expected a JSON request.');
  let length = 0;
  const chunks = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length > maxBytes) throw new Error('Request is too large.');
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    throw new Error('Invalid JSON request.');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Expected a JSON object.');
  return body;
}

async function tailscale(args) {
  const candidates = process.platform === 'darwin'
    ? ['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale']
    : process.platform === 'win32' ? ['tailscale.exe', 'C:\\Program Files\\Tailscale\\tailscale.exe'] : ['tailscale'];
  for (const binary of candidates) {
    try {
      const { stdout } = await exec(binary, args, { timeout: 25_000, windowsHide: true });
      return stdout;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw new Error('Tailscale could not complete setup. Check that the laptop is signed in, MagicDNS and HTTPS are enabled, and port 8443 is available.');
      }
    }
  }
  throw new Error('Install and sign in to the Tailscale app on the laptop and phone before pairing.');
}

export function createDashboard({
  directory = join(homedir(), '.flop-dashboard'),
  port = 8765, automation = new Automation(directory),
  mobileOrigin = null, awake = new WindowsAwake(), walletBalance = new WalletBalance(),
  voucherBalance = new WalletBalance(createVoucherReader(), formatVoucherBalance),
  testnetRuntime = new TestnetRuntime(),
} = {}) {
  automation.testnetRuntime = testnetRuntime;
  const desktop = random();
  const local = `http://127.0.0.1:${port}`;
  const sessions = new Map();
  const accountBalances = new Map();
  const startedAt = Date.now();
  let pair, configuring = false;
  let previousPower = awake.status, heartbeatAt = startedAt, lastGap, powerChangedAt;

  function updateWakeRequest() {
    const wanted = automation.keepAwake && Object.values(automation.runs).some(run => run.active || run.busy);
    const now = Date.now();
    const gap = now - heartbeatAt;
    heartbeatAt = now;
    awake.setWanted(wanted);
    const messages = {
      starting: 'Requesting Windows idle-sleep prevention for this run.',
      active: 'Windows accepted the idle-sleep prevention request.',
      idle: 'Windows awake request released.',
      failed: 'Windows awake helper failed. Idle sleep may interrupt the runner.',
    };
    try {
      if (gap >= 30_000 || gap < 0) {
        lastGap = { at: now, duration: gap };
        if (gap >= 30_000 && automation.running) {
          automation.record('live', 'info', `Launcher heartbeat paused for about ${Math.round(gap / 1000)} seconds. Sleep, a system pause, or a clock adjustment can cause this.`);
        }
      }
      if (previousPower !== awake.status) {
        previousPower = awake.status;
        powerChangedAt = now;
        if (messages[awake.status]) automation.record('live', awake.status === 'failed' ? 'error' : 'info', messages[awake.status]);
      }
    } catch {
      // A diagnostic write must not stop or release the wake request.
    }
  }

  function preparePairing() {
    if (!mobileOrigin) throw new Error('Enable private phone access first.');
    pair = { code: random(), until: Date.now() + 5 * 60_000 };
    return mobileOrigin + '/#pair=' + pair.code;
  }

  async function configurePhone() {
    if (mobileOrigin) return preparePairing();
    if (configuring) throw new Error('Phone access setup is already running.');
    configuring = true;
    try {
      const info = JSON.parse(await tailscale(['status', '--json']));
      const name = info.Self?.DNSName?.replace(/\.$/, '');
      if (info.BackendState !== 'Running' || !/^[a-z0-9.-]+\.ts\.net$/.test(name ?? '')) {
        throw new Error('Sign in to Tailscale and enable MagicDNS for this laptop.');
      }
      const status = JSON.parse((await tailscale(['serve', 'status', '--json'])).trim() || '{}');
      const existing = status.Web?.[`${name}:${MOBILE_PORT}`]?.Handlers?.['/']?.Proxy;
      if (status.AllowFunnel?.[`${name}:${MOBILE_PORT}`] ||
          (status.TCP?.[String(MOBILE_PORT)] && existing !== local)) {
        throw new Error('Tailscale port 8443 is already in use. Free that private Serve port before pairing.');
      }
      if (existing !== local) {
        await tailscale(['serve', '--bg', `--https=${MOBILE_PORT}`, '--yes', local]);
      }
      mobileOrigin = `https://${name}:${MOBILE_PORT}`;
      return preparePairing();
    } finally {
      configuring = false;
    }
  }

  async function route(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    const allowedHosts = [new URL(local).host, mobileOrigin && new URL(mobileOrigin).host];
    if (!allowedHosts.includes(req.headers.host)) return response(res, 421, { error: 'Unknown dashboard host.' });
    const path = new URL(req.url, local).pathname;
    const origin = req.headers.origin;
    if (req.method === 'GET' && ASSETS.has(path)) {
      const [file, mime] = ASSETS.get(path);
      return response(res, 200, readFileSync(new URL('public/' + file, import.meta.url)), mime);
    }

    if (req.method === 'POST' && (!origin || ![local, mobileOrigin].includes(origin))) {
      return response(res, 403, { error: 'This request must come from the dashboard.' });
    }
    if (path === '/api/pair' && req.method === 'POST') {
      const body = await readJson(req);
      if (!pair || origin !== mobileOrigin || pair.until < Date.now() || body.code !== pair.code) {
        return response(res, 403, { error: 'This pairing link expired or was used. Make a new link on the laptop.' });
      }
      const token = random();
      for (const [key, until] of sessions) if (until < Date.now()) sessions.delete(key);
      if (sessions.size >= 10) sessions.delete(sessions.keys().next().value);
      sessions.set(token, Date.now() + MOBILE_LIFETIME);
      pair = null;
      return response(res, 200, { token });
    }

    const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    const admin = token === desktop && req.headers.host === new URL(local).host && (!origin || origin === local);
    if (!admin && !(mobileOrigin && (sessions.get(token) ?? 0) > Date.now())) {
      return response(res, 401, { error: 'Open the dashboard from the laptop launcher or use a phone pairing link.' });
    }
    if (path === '/api/state' && req.method === 'GET') {
      const balance = walletBalance.view(automation.address, automation.balanceRevision);
      const accounts = admin && new URL(req.url, local).searchParams.has('accounts') ? automation.listAccounts().map(wallet => {
        const id = walletId(wallet.address);
        const selected = !!automation.address && walletId(automation.address) === id;
        if (selected) return { ...wallet, selected, balance };
        if (!accountBalances.has(id)) accountBalances.set(id, new WalletBalance(walletBalance.read));
        return { ...wallet, selected, balance: accountBalances.get(id).view(wallet.address, automation.balanceRevision) };
      }) : undefined;
      return response(res, 200, {
        desktop: admin, hasBurner: admin && automation.hasBurner(),
        accounts,
        runtime: { node: process.versions.node, platform: process.platform },
        launcher: { startedAt, heartbeatAt, lastGap },
        testnetRuntime: testnetRuntime.state,
        walletBalance: balance,
        voucherBalance: voucherBalance.view(automation.address, automation.balanceRevision),
        power: { supported: awake.supported, enabled: automation.keepAwake, status: awake.status, changedAt: powerChangedAt },
        live: automation.view('live'),
      });
    }
    if (req.method !== 'POST') return response(res, 404, { error: 'Unknown dashboard action.' });

    const laptopWalletRoutes = ['/api/backup', '/api/restore-preview', '/api/restore', '/api/import-wallet',
      '/api/select-wallet', '/api/unlock-wallet', '/api/lock-wallet', '/api/export-wallet'];
    if (laptopWalletRoutes.includes(path) && !admin) return response(res, 403, { error: 'Manage signing wallets on the laptop.' });
    if (path === '/api/import-wallet') {
      return response(res, 200, await automation.importLocalAccount(await readJson(req, 2 * WALLET_INPUT_LIMIT + 8192)));
    }
    if (['/api/backup', '/api/restore-preview', '/api/restore'].includes(path)) {
      const { password, file, address } = await readJson(req, path === '/api/backup' ? 8192 : 2 * BACKUP_MAX_BYTES + 8192);
      if (path === '/api/backup') return response(res, 200, await automation.backupWallet(password));
      if (path === '/api/restore' && typeof address !== 'string') throw new Error('Confirm the backup wallet address first.');
      return response(res, 200, await automation.restoreWallet(file, password, path === '/api/restore' ? address : undefined));
    }
    const body = await readJson(req);
    switch (path) {
      case '/api/check-faucet':
        return response(res, 200, await automation.checkFaucet());
      case '/api/verify-claim':
        return response(res, 200, await automation.verifySavedClaim(body.height));
      case '/api/check-inference':
        return response(res, 200, await automation.checkInference(body.route, body.miner, body.cost));
      case '/api/miners':
        return response(res, 200, await automation.minerDirectory(body.refresh === true));
      case '/api/gateway-catalog':
        return response(res, 200, await automation.gatewayCatalog());
      case '/api/manual-inference':
        automation.manualInference(body);
        updateWakeRequest();
        break;
      case '/api/resume-inference':
        automation.resumeGatewayReceipt();
        updateWakeRequest();
        break;
      case '/api/export-wallet':
        return response(res, 200, await automation.exportKeystore(body.password));
      case '/api/select-wallet':
        automation.selectAccount(body.address);
        break;
      case '/api/unlock-wallet':
        await automation.unlockLocalAccount(body.password);
        break;
      case '/api/lock-wallet':
        automation.lockLocalAccount();
        break;
      case '/api/gateway':
        if (!admin) return response(res, 403, { error: 'Manage the testnet gateway key from the laptop.' });
        await automation.configureGateway(body);
        break;
      case '/api/phone': {
        if (!admin) return response(res, 403, { error: 'Pair the phone from the laptop.' });
        const url = await configurePhone();
        const qr = await QRCode.toDataURL(url, { width: 256, errorCorrectionLevel: 'M' });
        return response(res, 200, { url, qr });
      }
      case '/api/forget-phones':
        if (!admin) return response(res, 403, { error: 'Manage pairing from the laptop.' });
        sessions.clear();
        pair = null;
        break;
      case '/api/power':
        if (!admin || !awake.supported) return response(res, 403, { error: 'The Windows power setting is available on the laptop.' });
        if (typeof body.enabled !== 'boolean') throw new Error('Invalid Windows power setting.');
        automation.setKeepAwake(body.enabled);
        updateWakeRequest();
        break;
      case '/api/wallet':
        automation.wallet(body.address);
        break;
      case '/api/burner':
        if (!admin) return response(res, 403, { error: 'Set up the laptop burner on the laptop.' });
        automation.createBurner();
        break;
      case '/api/inference':
        if (!admin) return response(res, 403, { error: 'Configure the miner on the laptop.' });
        automation.configureInference(body);
        break;
      case '/api/inference-ceiling':
        automation.setInferenceCeiling(body.cost);
        break;
      case '/api/inference-opening-policy':
        if (!admin) return response(res, 403, { error: 'Configure the opening policy on the laptop.' });
        automation.setOpeningPolicy(body);
        break;
      case '/api/approve':
        await automation.approve(body);
        break;
      case '/api/start':
      case '/api/stop':
        if (body.mode !== undefined && body.mode !== 'live') throw new Error('Unknown runner.');
        if (body.target !== undefined && !['claims', 'inference', 'both'].includes(body.target)) throw new Error('Unknown workflow.');
        if (path.endsWith('/start')) {
          const { infer, cap, cost, budget } = body.options ?? {};
          const signedSession = body.signedSession ?? body.singleSession;
          const repeatSigned = signedSession?.repeat === true;
          if (body.target) automation.startWorkflows(body.target, signedSession ? {
            route: 'direct', singleSession: !repeatSigned, repeatSigned, cost: signedSession.escrow,
            openingFeeCeiling: signedSession.openingFeeCeiling,
          } : { route: 'direct', useWalletBalance: true, drain: true, openingMode: body.openingMode });
          else automation.start('live', { infer, route: 'direct', cap, cost, budget });
        } else if (!body.target || body.target === 'both') automation.stop('live');
        else automation.stopWorkflow(body.target === 'claims' ? 'live' : 'inference');
        updateWakeRequest();
        break;
      default:
        return response(res, 404, { error: 'Unknown dashboard action.' });
    }
    return response(res, 200, { ok: true });
  }

  const server = createServer((req, res) => {
    route(req, res).catch(error => {
      if (res.writable) response(res, 400, { error: error.message });
    });
  });
  server.requestTimeout = 35_000;
  const timer = setInterval(updateWakeRequest, 750);
  timer.unref();
  server.on('close', () => {
    clearInterval(timer);
    awake.setWanted(false);
  });
  return { server, desktopUrl: local + '/#access=' + desktop, automation, testnetRuntime };
}

function openBrowser(url) {
  const [command, args] = process.platform === 'win32'
    ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  execFile(command, args, { windowsHide: true, timeout: 10_000 }, error => {
    if (error) console.log('The browser did not open automatically. Use the local address above.');
  });
}

export function startDashboard() {
  const port = Number(process.env.FLOP_DASHBOARD_PORT || 8765);
  const { server, desktopUrl, automation, testnetRuntime } = createDashboard({
    port, directory: process.env.FLOP_DASHBOARD_HOME,
  });
  const showDashboard = () => {
    console.log('FLOP Console is running. Keep this launcher window open. You can minimize it.');
    console.log('Open on this laptop: ' + desktopUrl);
    if (process.env.FLOP_DASHBOARD_NO_OPEN !== '1') openBrowser(desktopUrl);
  };
  server.listen(port, '127.0.0.1', () => {
    void testnetRuntime.check();
    if (process.send) process.send({ type: 'ready' });
    else if (process.argv.includes('--no-open')) console.log(desktopUrl);
    else showDashboard();
  });
  server.on('error', error => {
    const detail = error.code === 'EADDRINUSE' ? 'The dashboard port is in use. Check for another running copy.' : error.message;
    console.error(detail);
    process.exitCode = 1;
    if (process.connected) process.send({ type: 'startup-error', detail });
    void close();
  });
  const runtimeTimer = setInterval(() => void testnetRuntime.check(), 60_000);
  runtimeTimer.unref();
  server.on('close', () => clearInterval(runtimeTimer));
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    automation.stop('live');
    const closed = new Promise(resolve => server.close(resolve));
    while (automation.running) await new Promise(resolve => setTimeout(resolve, 250));
    await closed;
    if (process.connected) process.disconnect();
  };
  if (process.send) {
    process.on('message', message => {
      if (message?.type === 'open' && !closing) showDashboard();
      if (message?.type === 'stop') void close();
    });
    process.on('disconnect', () => void close());
  }
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void close());
  return server;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  startDashboard();
}
