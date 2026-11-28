import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inferenceSettings, runInference } from './inference.mjs';
import { decryptBackup, encryptBackup } from './wallet-backup.mjs';
import {
  accountBytes, burnerAddress, challenge, COOLDOWN, preflight, signClaim, submitClaim,
  validateMobileSignature,
} from './testnet.mjs';

const RETRY_PENDING = 60_000;
const FINALITY_CHECK_LIMIT = 10;
const emptyStats = () => ({ claims: 0, received: 0, inferences: 0, spent: 0, issues: 0 });
const demoDelay = 1600;

export class Automation {
  constructor(directory, upstream = { preflight, submitClaim, runInference }) {
    mkdirSync(directory, { mode: 0o700, recursive: true });
    this.directory = directory;
    this.file = join(directory, 'dashboard.json');
    this.keyFile = join(directory, 'testnet-burner.pem');
    this.upstream = upstream;
    this.db = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : {
      demo: { total: emptyStats(), events: [] },
      live: { total: emptyStats(), events: [], claims: {} },
    };
    this.runs = Object.fromEntries(['demo', 'live'].map(mode => [mode, {
      active: false, busy: false, status: 'Stopped', stats: emptyStats(),
    }]));
  }

  save() {
    const temp = this.file + '.tmp';
    const json = JSON.stringify(this.db, (_, value) => typeof value === 'bigint' ? value.toString() : value);
    writeFileSync(temp, json, { mode: 0o600, flush: true });
    renameSync(temp, this.file);
  }

  record(mode, level, message, stats = () => {}, tx = null) {
    const { total, events } = this.db[mode];
    stats(total);
    stats(this.runs[mode].stats);
    if (level === 'error') {
      total.issues++;
      this.runs[mode].stats.issues++;
    }
    events.unshift({ level, message, tx, time: Date.now() });
    events.length = Math.min(events.length, 40);
    this.save();
  }

  get address() {
    return this.db.live.wallet?.address ?? '';
  }

  get claim() {
    if (!this.address) return null;
    // Use the account ID for persistence so alternate SS58 prefixes cannot
    // bypass a pending request or local cooldown for the same public key.
    const id = accountBytes(this.address).toString('hex');
    return this.db.live.claims[id] ??= {};
  }

  wallet(address) {
    if (this.runs.live.active || this.runs.live.busy) {
      throw new Error('Stop the testnet runner before changing the wallet.');
    }
    accountBytes(address);
    this.db.live.wallet = { address, kind: 'mobile' };
    this.runs.live.issue = null;
    this.save();
  }

  createBurner() {
    if (this.runs.live.active || this.runs.live.busy) {
      throw new Error('Stop the testnet runner before changing the wallet.');
    }
    this.assertPrivateDirectory();
    if (!existsSync(this.keyFile)) {
      const { privateKey } = generateKeyPairSync('ed25519');
      writeFileSync(this.keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), {
        flag: 'wx', mode: 0o600, flush: true,
      });
    }
    this.db.live.wallet = { address: burnerAddress(this.readBurner()), kind: 'laptop' };
    this.runs.live.issue = null;
    this.save();
  }

  assertPrivateDirectory() {
    const directory = lstatSync(this.directory);
    if (!directory.isDirectory() || (process.platform !== 'win32' && directory.mode & 0o077)) {
      throw new Error('The dashboard data folder must be private before creating or restoring a laptop burner.');
    }
  }

  readBurner() {
    const key = lstatSync(this.keyFile);
    if (!key.isFile() || (process.platform !== 'win32' && key.mode & 0o077)) {
      throw new Error('The laptop burner file must be private.');
    }
    return readFileSync(this.keyFile);
  }

  hasBurner() {
    return existsSync(this.keyFile);
  }

  get keepAwake() {
    return this.db.keepAwake === true;
  }

  setKeepAwake(enabled) {
    this.db.keepAwake = enabled;
    this.save();
  }

  async backupWallet(password) {
    if (this.runs.live.active || this.runs.live.busy) throw new Error('Stop live automation before backing up the wallet.');
    const privateKey = this.readBurner().toString('utf8');
    return encryptBackup({ privateKey, live: this.db.live }, password);
  }

  async restoreWallet(file, password, confirmedAddress) {
    const payload = await decryptBackup(file, password);
    let key, address;
    try {
      key = createPrivateKey(payload.privateKey);
      if (key.asymmetricKeyType !== 'ed25519') throw new Error('Invalid burner key');
      address = burnerAddress(payload.privateKey);
      const { live } = payload;
      const stats = live.total;
      if (!Object.keys(emptyStats()).every(name => Number.isFinite(stats[name]) && stats[name] >= 0) ||
          !Array.isArray(live.events) || !live.claims || typeof live.claims !== 'object' || Array.isArray(live.claims)) {
        throw new Error('Invalid recovery records');
      }
      if (live.inference) live.inference = inferenceSettings(live.inference);
    } catch {
      throw new Error('The backup does not contain a valid laptop burner and recovery records.');
    }
    if (confirmedAddress === undefined) return { address };
    if (confirmedAddress !== address) throw new Error('Review the address before restoring this wallet.');
    if (this.runs.live.active || this.runs.live.busy) throw new Error('Stop live automation before restoring a wallet.');
    const current = this.db.live;
    if (current.wallet || current.events.length || Object.keys(current.claims).length ||
        (this.hasBurner() && burnerAddress(this.readBurner()) !== address)) {
      throw new Error('This dashboard already has a live wallet or history. Restore on a fresh dashboard.');
    }
    this.assertPrivateDirectory();
    if (!this.hasBurner()) {
      writeFileSync(this.keyFile, key.export({ type: 'pkcs8', format: 'pem' }), { flag: 'wx', mode: 0o600, flush: true });
    }
    this.db.live = { ...payload.live, wallet: { address, kind: 'laptop' } };
    try {
      this.save();
    } catch (error) {
      this.db.live = current;
      throw error;
    }
    return { address };
  }

  configureInference(body) {
    if (this.runs.live.active || this.runs.live.busy) throw new Error('Stop the testnet runner before changing the miner.');
    this.db.live.inference = inferenceSettings(body);
    this.save();
  }

  view(mode) {
    const { busy, active, status, stats, issue, started, due, options } = this.runs[mode];
    const { total, events, wallet } = this.db[mode];
    const claim = mode === 'live' ? this.claim : null;
    const request = claim?.request;
    return {
      mode, busy, active, status, stats, issue, started, due, options, total, events, wallet,
      inference: mode === 'live' ? this.db.live.inference : null,
      inferenceHold: claim?.inference?.intent.channelId ?? null,
      approval: mode === 'live' && active && status === 'Awaiting wallet' && request && !request.signature
        ? { address: request.address, nonce: request.nonce, message: challenge(request.address, request.nonce) }
        : null,
      pending: !!request?.signature,
      tx: request?.tx ?? null,
    };
  }

  start(mode, options = {}) {
    const run = this.runs[mode];
    if (run.active || run.busy) throw new Error('The runner is already active or stopping.');
    if (mode === 'live' && !this.address) throw new Error('Connect a SubWallet account or select the laptop burner first.');
    const cap = Number(options.cap ?? 3);
    const cost = Number(options.cost ?? 1);
    const budget = Number(options.budget ?? 3);
    const infer = mode === 'live' && options.infer === true;
    if (infer && (this.db.live.wallet.kind !== 'laptop' || !this.db.live.inference)) {
      throw new Error('Wallet-funded inference needs the laptop burner and an independent testnet miner configured on the laptop.');
    }
    if (infer && this.claim.inference) {
      throw new Error('The prior inference channel needs reconciliation before the app can spend again.');
    }
    if ((mode === 'demo' || infer) && (![cap, cost, budget].every(Number.isSafeInteger) ||
        cap < 1 || cap > 100 || cost < 1 || cost > 10 || budget < cost || budget > 100)) {
      throw new Error('Use whole numbers. Sessions 1–100, per session 1–10 FLOP, and budget up to 100 FLOP.');
    }
    Object.assign(run, {
      active: true, status: 'Starting', started: Date.now(), stats: emptyStats(), issue: null,
      pendingChecks: 0, reserved: 0,
      options: mode === 'demo' || infer ? { cap, cost, budget, infer } : null,
    });
    this.record(mode, 'info', mode === 'demo' ? 'Simulation started.' : 'Testnet claim monitoring started.');
    this.schedule(mode, 0);
  }

  stop(mode, status = 'Stopped') {
    const run = this.runs[mode];
    clearTimeout(run.timer);
    Object.assign(run, { active: false, status: run.busy ? 'Stopping' : status, due: null, stoppedStatus: status });
  }

  schedule(mode, delay) {
    const run = this.runs[mode];
    if (!run.active) return;
    run.due = Date.now() + delay;
    clearTimeout(run.timer);
    run.timer = setTimeout(() => void this.step(mode), Math.min(delay, 2_147_483_647));
  }

  async step(mode) {
    const run = this.runs[mode];
    if (!run.active || run.busy) return;
    run.busy = true;
    run.due = null;
    try {
      if (mode === 'demo') this.demoStep(run);
      else await this.liveStep(run);
    } catch (error) {
      run.issue = error.message;
      this.record(mode, 'error', error.message);
      this.stop(mode, 'Needs attention');
    } finally {
      run.busy = false;
      if (!run.active) {
        run.status = run.stoppedStatus;
        run.due = null;
      }
    }
  }

  demoStep(run) {
    const { cap, cost, budget } = run.options;
    const { stats } = run;
    if (stats.claims === 0) {
      run.status = 'Simulating inference';
      this.record('demo', 'success', 'Simulated faucet grant · 10 FLOP', s => { s.claims++; s.received += 10; });
    } else if (stats.inferences >= cap || stats.spent + cost > Math.min(stats.received, budget)) {
      this.record('demo', 'info', 'Run completed at the session, balance, or spend limit.');
      this.stop('demo', 'Completed');
      return;
    } else {
      this.record('demo', 'success', `Simulated inference settled · ${cost} FLOP`, s => { s.inferences++; s.spent += cost; });
    }
    this.schedule('demo', demoDelay);
  }

  async liveStep(run) {
    const claim = this.claim;
    if (run.options?.infer && !claim.request?.signature) {
      const { cap, cost, budget } = run.options;
      if (run.stats.inferences >= cap || run.reserved + cost > budget) {
        this.record('live', 'info', 'The inference session limit or escrow budget was reached.');
        this.stop('live', 'Completed');
        return;
      }
      if ((claim.grantRemaining ?? 0) >= cost) {
        await this.infer(run, claim);
        return;
      }
    }
    if (claim.next && claim.next > Date.now() && !claim.request?.signature) {
      run.status = 'Cooling down';
      this.schedule('live', claim.next - Date.now());
      return;
    }
    run.status = 'Verifying faucet';
    const availability = await this.upstream.preflight(!!claim.request?.submitted);
    if (!run.active) return;
    if (availability.wait) {
      const message = 'The faucet is temporarily closed. The laptop will check again in five minutes.';
      if (run.issue !== message) this.record('live', 'error', message);
      run.issue = message;
      run.status = 'Waiting for faucet';
      this.schedule('live', availability.wait);
      return;
    }
    if (!claim.request) {
      const nonce = String(Math.max(Date.now(), Number(claim.lastNonce ?? 0) + 1));
      claim.request = { address: this.address, nonce, grant: availability.grant };
      claim.lastNonce = nonce;
      this.save();
    }
    const request = claim.request;
    if (!request.signature && this.db.live.wallet.kind === 'laptop') {
      const key = this.readBurner();
      if (!accountBytes(burnerAddress(key)).equals(accountBytes(request.address))) {
        throw new Error('The laptop burner and pending request belong to different accounts.');
      }
      request.signature = signClaim(key, challenge(request.address, request.nonce));
      this.save();
    }
    if (!request.signature) {
      run.issue = null;
      run.status = 'Awaiting wallet';
      return;
    }
    run.status = request.tx ? 'Checking finality' : 'Submitting claim';
    const resuming = request.submitted || request.reportedPending;
    request.submitted = true;
    this.save();
    const result = await this.upstream.submitClaim(request);
    if (result.tx) request.tx = result.tx;
    if (result.stage === 'finalized') {
      run.pendingChecks = 0;
      const tx = request.tx;
      const grant = result.grant ?? (Number.isInteger(request.grant) ? request.grant : 0);
      delete claim.request;
      claim.next = Date.now() + COOLDOWN;
      claim.grantRemaining = grant;
      run.issue = null;
      run.status = 'Cooling down';
      this.record('live', 'success', 'Faucet reported a finalized grant.', s => { s.claims++; s.received += grant; }, tx);
      this.schedule('live', run.options?.infer ? 0 : COOLDOWN);
      return;
    }
    if (result.stage === 'pending' || resuming) {
      run.issue = result.stage === 'pending'
        ? result.message : 'The original request is still unresolved. The app will keep its nonce.';
      run.status = 'Checking finality';
      run.pendingChecks = (run.pendingChecks ?? 0) + 1;
      if (run.pendingChecks >= FINALITY_CHECK_LIMIT) {
        run.issue = 'Finality is still unknown. Start again to check the original request.';
        this.record('live', 'error', run.issue, undefined, request.tx);
        this.stop('live', 'Needs attention');
        return;
      }
      if (!request.reportedPending) {
        request.reportedPending = true;
        this.record('live', 'error', result.message, undefined, request.tx);
      } else {
        this.save();
      }
      this.schedule('live', Math.max(RETRY_PENDING, result.delay ?? 0));
      return;
    }
    delete claim.request;
    run.issue = result.message;
    if (result.stage === 'cooldown') {
      claim.next = Date.now() + result.delay;
      run.status = 'Cooling down';
      this.record('live', 'info', result.message);
      this.schedule('live', result.delay);
    } else {
      this.record('live', 'error', result.message);
      this.stop('live', 'Needs attention');
    }
  }

  async infer(run, claim) {
    const { cost } = run.options;
    run.status = 'Verifying miner and running inference';
    const key = this.readBurner();
    if (burnerAddress(key) !== this.address) throw new Error('The selected burner does not match the local key.');
    const result = await this.upstream.runInference(this.db.live.inference, key, {
      cost, index: run.stats.inferences,
      active: () => run.active,
      prepare: async intent => {
        if (!run.active) throw new Error('The runner stopped before escrow was submitted.');
        claim.inference = { intent };
        claim.grantRemaining -= cost;
        run.reserved += cost;
        this.save();
      },
      verify: async (receipt, settlement) => {
        claim.inference.verified = { receipt, settlement };
        this.save();
      },
    });
    if (!result) return;
    delete claim.inference;
    this.record('live', 'success', 'Verified inference settled.', s => {
      s.inferences++;
      s.spent += result.spent;
    }, result.tx);
    this.schedule('live', 5000);
  }

  async approve(body) {
    const run = this.runs.live;
    const request = this.claim?.request;
    if (!run.active || run.busy || run.status !== 'Awaiting wallet' || !request ||
        request.signature || body.nonce !== request.nonce || body.address !== request.address) {
      throw new Error('That wallet request expired or changed. Refresh the dashboard and try again.');
    }
    const signature = await validateMobileSignature(request.address, challenge(request.address, request.nonce), body.signature);
    if (!run.active || this.claim?.request !== request || request.signature) {
      throw new Error('The approval is no longer pending.');
    }
    request.signature = signature;
    this.save();
    this.schedule('live', 0);
  }
}
