import { createHash, createPrivateKey, generateKeyPairSync, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inferenceSettings, probeMiner, runInference } from './inference.mjs';
import { createGateway, gatewayCredential } from './gateway.mjs';
import { readFinalizedGrant } from './claim-proof.mjs';
import { readPaidInference } from './claim-conditions.mjs';
import { flopMicros, MICROS_PER_FLOP } from './inference-budget.mjs';
import { decryptBackup, encryptBackup } from './wallet-backup.mjs';
import {
  accountBytes, burnerAddress, challenge, preflight, signClaim, submitClaim,
  TestnetError, temporaryTestnetError, validateMobileSignature,
} from './testnet.mjs';

const RETRY_PENDING = 60_000;
const RETRY_STATUS_MAX = 300_000;
const RETRY_ENROLLMENT = 300_000;
const FINALITY_CHECK_LIMIT = 10;
const SETTLEMENT_CHECK_INTERVAL = 300_000;
const emptyStats = () => ({ claims: 0, received: 0, inferences: 0, spent: 0, gatewaySpent: 0, issues: 0 });
const TESTNET_STEPS = {
  wallet: 'Wallet', rpc: 'Testnet RPC', faucet: 'Faucet', claim: 'Submit claim',
  finality: 'Claim confirmation', inference: 'Inference', receipt: 'Inference settlement',
};
const emptyRun = () => ({ active: false, busy: false, status: 'Stopped', steps: {} });
const publicRun = ({ active, busy, status, issue, issueCode, due }) => ({ active, busy, status, issue, issueCode, due });
const credentialId = key => createHash('sha256').update(key).digest('hex');

export class Automation {
  constructor(directory, upstream = { preflight, submitClaim, runInference, readFinalizedGrant, readPaidInference }, gateway = createGateway()) {
    mkdirSync(directory, { mode: 0o700, recursive: true });
    this.directory = directory;
    this.file = join(directory, 'dashboard.json');
    this.keyFile = join(directory, 'testnet-burner.pem');
    this.gatewayFile = join(directory, 'testnet-gateway.json');
    this.gateway = gateway;
    this.upstream = upstream;
    this.balanceRevision = 0;
    this.db = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : {
      live: { total: emptyStats(), events: [], claims: {} },
    };
    this.db.live.total = { ...emptyStats(), ...this.db.live.total };
    this.runs = { live: emptyRun(), inference: emptyRun() };
    this.stats = emptyStats();
  }

  get running() {
    return Object.values(this.runs).some(run => run.active || run.busy || run.configuring);
  }

  report(id, state, detail, code) {
    const run = this.runs[id === 'inference' || id === 'receipt' ? 'inference' : 'live'];
    run.steps ??= {};
    run.steps[id] = { state, detail, code };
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
    stats(this.stats);
    if (level === 'error') {
      total.issues++;
      this.stats.issues++;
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
    if (this.running) {
      throw new Error('Stop the testnet runner before changing the wallet.');
    }
    accountBytes(address);
    this.db.live.wallet = { address, kind: 'mobile' };
    this.runs.live.issue = null;
    this.save();
  }

  createBurner() {
    if (this.running) {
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

  async exportKeystore(password) {
    if (typeof password !== 'string' || [...password].length < 12 || Buffer.byteLength(password) > 1024) {
      throw new Error('Use an export password of at least 12 characters.');
    }
    const [{ Keyring }, { cryptoWaitReady }] = await Promise.all([
      import('@polkadot/keyring'), import('@polkadot/util-crypto'),
    ]);
    await cryptoWaitReady();
    const source = this.readBurner();
    const seed = Buffer.from(createPrivateKey(source).export({ format: 'jwk' }).d, 'base64url');
    const pair = new Keyring({ type: 'ed25519', ss58Format: 42 }).addFromSeed(seed);
    try {
      if (pair.address !== burnerAddress(source)) throw new Error('The exported key did not match the laptop burner.');
      return pair.toJson(password);
    } finally {
      pair.lock();
      seed.fill(0);
      source.fill(0);
    }
  }

  readGateway() {
    if (!existsSync(this.gatewayFile)) return null;
    const file = lstatSync(this.gatewayFile);
    if (!file.isFile() || (process.platform !== 'win32' && file.mode & 0o077)) {
      throw new Error('The testnet gateway credential file must be private.');
    }
    const saved = JSON.parse(readFileSync(this.gatewayFile, 'utf8'));
    return saved.address === this.address ? gatewayCredential(saved.key, saved.model) : null;
  }

  saveGateway(config) {
    this.assertPrivateDirectory();
    const temp = this.gatewayFile + '.' + randomUUID();
    writeFileSync(temp, JSON.stringify({ ...config, address: this.address }), { flag: 'wx', mode: 0o600, flush: true });
    renameSync(temp, this.gatewayFile);
    this.db.live.gatewayModel = { address: this.address, model: config.model };
    this.save();
  }

  async configureGateway(body) {
    const run = this.runs.live;
    if (this.running) {
      throw new Error('Stop the testnet runner before changing the key.');
    }
    if (this.db.live.wallet?.kind !== 'laptop') throw new Error('Select the laptop burner first.');
    const config = gatewayCredential(body.key, body.model);
    const pending = this.claim?.gatewayRequest;
    if (pending && (pending.model !== config.model || pending.credentialId !== credentialId(config.key))) {
      throw new Error('A pending gateway request can be recovered only with its original key and model.');
    }
    const address = this.address;
    run.configuring = true;
    try {
      await this.gateway.discover();
      if (!pending) await this.gateway.inspect(config);
      if (address !== this.address) throw new Error('The selected wallet changed while the key was checked.');
      this.saveGateway(config);
    } finally {
      run.configuring = false;
    }
  }

  get keepAwake() {
    return this.db.keepAwake === true;
  }

  setKeepAwake(enabled) {
    this.db.keepAwake = enabled;
    this.save();
  }

  async backupWallet(password) {
    if (this.running) throw new Error('Stop live automation before backing up the wallet.');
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
      if (!Object.keys(emptyStats()).filter(name => name !== 'gatewaySpent').every(name => Number.isFinite(stats[name]) && stats[name] >= 0) ||
          (stats.gatewaySpent !== undefined && !(Number.isFinite(stats.gatewaySpent) && stats.gatewaySpent >= 0)) ||
          !Array.isArray(live.events) || !live.claims || typeof live.claims !== 'object' || Array.isArray(live.claims)) {
        throw new Error('Invalid recovery records');
      }
      if (live.inference) live.inference = inferenceSettings(live.inference);
    } catch {
      throw new Error('The backup does not contain a valid laptop burner and recovery records.');
    }
    if (confirmedAddress === undefined) return { address };
    if (confirmedAddress !== address) throw new Error('Review the address before restoring this wallet.');
    if (this.running) throw new Error('Stop live automation before restoring a wallet.');
    const current = this.db.live;
    if (current.wallet || current.events.length || Object.keys(current.claims).length ||
        (this.hasBurner() && burnerAddress(this.readBurner()) !== address)) {
      throw new Error('This dashboard already has a live wallet or history. Restore on a fresh dashboard.');
    }
    this.assertPrivateDirectory();
    if (!this.hasBurner()) {
      writeFileSync(this.keyFile, key.export({ type: 'pkcs8', format: 'pem' }), { flag: 'wx', mode: 0o600, flush: true });
    }
    this.db.live = { ...payload.live, total: { ...emptyStats(), ...payload.live.total }, wallet: { address, kind: 'laptop' } };
    try {
      this.save();
    } catch (error) {
      this.db.live = current;
      throw error;
    }
    return { address };
  }

  configureInference(body) {
    if (this.runs.inference.active || this.runs.inference.busy) throw new Error('Stop inference before changing the miner.');
    this.db.live.inference = inferenceSettings(body);
    this.save();
  }

  async checkFaucet() {
    const availability = await this.upstream.preflight(false);
    return availability.wait
      ? { message: availability.message || 'Faucet is waiting.', next: Date.now() + availability.wait }
      : { message: `Faucet is open and reports a ${availability.grant} test FLOP grant. Wallet eligibility is checked when claiming.` };
  }

  async verifySavedClaim(height) {
    const run = this.runs.live;
    if (run.active || run.busy) throw new Error('Stop claims before verifying a saved claim block.');
    const claim = this.claim;
    const request = claim?.request;
    if (!request?.submitted || !request.tx) throw new Error('There is no saved claim transaction to verify.');
    run.busy = true;
    try {
      const result = await this.upstream.readFinalizedGrant(request, height);
      if (this.claim?.request !== request) throw new Error('The pending claim changed during verification.');
      this.completeClaim(run, claim, request, result, 'Finalized testnet block confirmed');
      return { message: `Verified ${result.grant} test FLOP in finalized block ${height}. The pending claim is now recorded.` };
    } finally {
      run.busy = false;
    }
  }

  completeClaim(run, claim, request, result, source) {
    const { tx, grant } = result;
    run.pendingChecks = 0;
    delete claim.request;
    claim.grantConfirmedAt = result.confirmedAt ?? Date.now();
    const cooldown = result.cooldown ?? request.cooldown;
    claim.next = cooldown === undefined ? Date.now() + RETRY_STATUS_MAX : claim.grantConfirmedAt + cooldown;
    claim.grantRemaining = grant;
    delete claim.condition;
    delete claim.spendProofsChecked;
    delete claim.spendCheckedAfterGrant;
    this.balanceRevision++;
    run.issue = null;
    run.issueCode = null;
    run.status = run.active ? 'Cooling down' : 'Stopped';
    this.report('claim', 'done', 'Faucet accepted the signed claim.');
    const detail = `${source} a grant of ${grant} test FLOP.`;
    this.report('finality', 'done', detail);
    this.record('live', 'success', detail, s => { s.claims++; s.received += grant; }, tx);
    this.schedule('live', Math.max(0, claim.next - Date.now()));
    if (this.runs.inference.active && this.runs.inference.status === 'Waiting for funds') this.schedule('inference', 0);
  }

  async checkInference(route) {
    if (route === 'direct') {
      const settings = this.db.live.inference;
      if (!settings) return { message: 'Configure a direct miner to check its session endpoint.' };
      const status = await probeMiner(settings);
      return { message: `Miner session endpoint responded (HTTP ${status}). The direct route verifies model, calibration and balance before spending.` };
    }
    if (route !== 'gateway') throw new Error('Choose a supported inference route.');
    const service = await this.gateway.discover();
    const credential = this.readGateway();
    if (credential) {
      await this.gateway.inspect(credential);
      return { message: `Gateway, credential and model ${credential.model} verified. This check spent no test FLOP.` };
    }
    return {
      message: service.enrollment
        ? 'Gateway is reachable and advertises enrollment. The runner can request a key after a finalized grant.'
        : 'Gateway is reachable. FLOP is currently offering inference to existing keys. New wallet enrollment is unavailable.',
    };
  }

  async gatewayCatalog() {
    const [status, models] = await Promise.all([this.gateway.discover(), this.gateway.models()]);
    return { models, enrollment: status.enrollment, checkedAt: Date.now() };
  }

  manualInference({ route, cost, prompt }) {
    const message = typeof prompt === 'string' ? prompt.trim() : '';
    if (!message || Buffer.byteLength(message) > 4096) throw new Error('Enter a prompt up to 4,096 bytes.');
    this.start('live', { infer: true, manual: true, route, cost, budget: cost, cap: 1, prompt: message });
  }

  resumeGatewayReceipt() {
    const pending = this.claim?.gatewayRequest;
    if (!pending) throw new Error('There is no saved gateway request to check.');
    this.start('live', { infer: true, manual: true, resume: true, route: 'gateway', cost: pending.cost, budget: pending.cost, cap: 1 });
  }

  traceInference(run, phase, message, detail = {}, persist = true) {
    const previous = this.db.live.lastInference;
    const current = run.inferenceStartedAt && previous?.startedAt === run.inferenceStartedAt
      ? previous : {
        address: this.address, phase, route: run.options.route, mode: run.options.manual ? 'Manual' : 'Automatic',
        startedAt: Date.now(), cost: run.options.cost, history: [],
      };
    run.inferenceStartedAt = current.startedAt;
    const at = Date.now();
    if (current.phase !== phase || current.message !== message) {
      current.history.push({ phase, message, at });
      current.history = current.history.slice(-12);
    }
    this.db.live.lastInference = { ...current, ...detail, phase, message, updatedAt: at };
    if (persist) this.save();
  }

  view(mode) {
    const claimRun = this.runs.live;
    const inferenceRun = this.runs.inference;
    const summary = claimRun.active || claimRun.busy ? claimRun : inferenceRun.started ? inferenceRun : claimRun;
    const { status, issue, issueCode, started, due } = summary;
    const { lastFaucetCheck, lastClaimCheck } = claimRun;
    const { options } = inferenceRun;
    const steps = { ...claimRun.steps, ...inferenceRun.steps };
    const active = claimRun.active || inferenceRun.active;
    const busy = claimRun.busy || inferenceRun.busy;
    const { total, events, wallet } = this.db[mode];
    const claim = mode === 'live' ? this.claim : null;
    const request = claim?.request;
    const lastInference = this.db.live.lastInference;
    return {
      mode, busy, active, status, stats: this.stats, issue, issueCode, started, due,
      claimRun: publicRun(claimRun),
      inferenceRun: publicRun(inferenceRun),
      options: options && { cap: options.cap, cost: options.cost, budget: options.budget, route: options.route, manual: options.manual, drain: options.drain },
      total, events, wallet,
      latestInference: lastInference && lastInference.address === wallet?.address ? lastInference : null,
      lastFaucetCheck, lastClaimCheck,
      gatewayModel: this.db.live.gatewayModel?.address === this.address && existsSync(this.gatewayFile) ? this.db.live.gatewayModel.model : null,
      gatewayPending: !!claim?.gatewayRequest,
      steps: Object.entries(TESTNET_STEPS).map(([id, label]) => ({
        id, label, state: 'waiting', ...steps?.[id],
      })),
      inference: mode === 'live' ? this.db.live.inference : null,
      inferenceHold: claim?.inference?.intent.channelId ?? null,
      approval: mode === 'live' && claimRun.active && claimRun.status === 'Awaiting wallet' && request && !request.signature
        ? { address: request.address, nonce: request.nonce, message: challenge(request.address, request.nonce) }
        : null,
      pending: !!request?.signature,
      tx: request?.tx ?? null,
    };
  }

  start(mode, options = {}) {
    const target = options.manual ? 'inference' : options.infer ? 'both' : 'claims';
    this.startWorkflows(target, options);
  }

  startWorkflows(target, options = {}) {
    if (!['claims', 'inference', 'both'].includes(target)) throw new Error('Choose claims, inference, or both.');
    if (!this.address) throw new Error('Connect a SubWallet account or select the laptop burner first.');
    const claimRun = this.runs.live;
    const inferenceRun = this.runs.inference;
    if (claimRun.configuring) throw new Error('Wait for wallet configuration to finish.');
    const startClaim = target !== 'inference' && !claimRun.active;
    const startInference = target !== 'claims' && !inferenceRun.active;
    if ((startClaim && claimRun.busy) || (startInference && inferenceRun.busy)) throw new Error('Wait for the in-flight request to finish.');
    if (options.manual && inferenceRun.active) throw new Error('Stop inference before sending a manual request.');
    const settings = startInference ? this.inferenceOptions(options) : null;
    if (!startClaim && !startInference) return false;
    if (!this.running) this.stats = emptyStats();
    if (startClaim) {
      Object.assign(claimRun, emptyRun(), { active: true, status: 'Starting', started: Date.now(),
        pendingChecks: 0, faucetFailures: 0, issue: null, issueCode: null, lastFaucetCheck: null, lastClaimCheck: null });
      this.report('wallet', 'done', this.db.live.wallet.kind === 'laptop' ? 'Laptop burner selected' : 'SubWallet selected');
      this.record('live', 'info', 'Claim monitoring started.');
      this.schedule('live', 0);
    }
    if (startInference) {
      Object.assign(inferenceRun, emptyRun(), { active: true, status: 'Starting', started: Date.now(),
        sessions: 0, gatewayChecks: 0, reservedMicros: 0, issue: null, issueCode: null, inferenceStartedAt: null, options: settings });
      this.record('live', 'info', settings.resume ? 'Checking saved gateway receipt.' : settings.manual
        ? 'Manual inference requested.' : 'Burner inference automation started.');
      this.schedule('inference', 0);
    } else if (startClaim && inferenceRun.active && inferenceRun.status === 'Waiting for funds') {
      this.schedule('inference', 0);
    }
    return true;
  }

  inferenceOptions(options) {
    const manual = options.manual === true;
    const resume = options.resume === true;
    const drain = options.drain === true && !manual;
    const route = options.route ?? (this.db.live.inference ? 'direct' : 'gateway');
    if (!['gateway', 'direct'].includes(route)) throw new Error('Choose a supported inference route.');
    if (this.db.live.wallet.kind !== 'laptop') throw new Error('Select the laptop burner before starting inference.');
    if (route === 'direct' && !this.db.live.inference) {
      throw new Error('Set up a direct miner in Inference before starting burner-funded inference.');
    }
    if (this.claim.inference) throw new Error('The prior inference channel needs reconciliation before the app can spend again.');
    if (!resume && this.claim.gatewayRequest) throw new Error('Use Check saved receipt in Inference to resolve the pending gateway request.');
    const cap = Number(options.cap ?? 1);
    const costMicros = flopMicros(options.cost ?? 0.1);
    const budgetMicros = flopMicros(options.budget ?? options.cost ?? 0.1);
    const cost = costMicros / MICROS_PER_FLOP;
    const budget = budgetMicros / MICROS_PER_FLOP;
    if (!Number.isSafeInteger(costMicros) || costMicros < 1 || cost > 10) {
      throw new Error('Set a per-session escrow cap between 0.000001 and 10 test FLOP.');
    }
    if (!drain && (![cap, budgetMicros].every(Number.isSafeInteger) ||
        cap < 1 || cap > 100 || budgetMicros < costMicros || budget > 100)) {
      throw new Error('Use 1–100 sessions and a budget between the per-session cap and 100 test FLOP.');
    }
    return { cap, cost, budget, costMicros, budgetMicros, route, manual, resume, drain, prompt: options.prompt };
  }

  stop(mode) {
    this.stopWorkflow('live');
    this.stopWorkflow('inference');
  }

  stopWorkflow(mode, status = 'Stopped') {
    const run = this.runs[mode];
    clearTimeout(run.timer);
    Object.assign(run, { active: false, status: run.busy ? 'Stopping' : status, due: null, stoppedStatus: status });
    if (mode === 'live' && this.runs.inference.active && this.runs.inference.status === 'Waiting for funds') this.schedule('inference', 0);
  }

  schedule(mode, delay) {
    const run = this.runs[mode];
    if (!run.active) return;
    run.due = Date.now() + delay;
    clearTimeout(run.timer);
    const wake = () => {
      if (!run.active) return;
      const remaining = run.due - Date.now();
      if (remaining > 0) run.timer = setTimeout(wake, Math.min(remaining, 2_147_483_647));
      else if (run.busy) run.timer = setTimeout(wake, 250);
      else void this.step(mode);
    };
    run.timer = setTimeout(wake, Math.min(delay, 2_147_483_647));
  }

  async step(mode) {
    const run = this.runs[mode];
    if (!run.active || run.busy) return;
    run.busy = true;
    run.due = null;
    try {
      if (mode === 'live') await this.liveStep(run);
      else await this.inferenceStep(run);
    } catch (error) {
      let description = error.path
        ? 'Could not read or save the local runner data (' + error.code + ').'
        : String(error.message).replace(/flop_[A-Za-z0-9_-]{12,512}/g, '[gateway key removed]');
      if (run.options?.prompt) description = description.replaceAll(run.options.prompt, '[manual prompt omitted]');
      const firstReport = run.issue !== description;
      run.issue = description;
      run.issueCode = error.code ?? null;
      if (error.refunded && this.claim?.inference && run.options?.route === 'direct') {
        delete this.claim.inference;
        this.balanceRevision++;
        this.report('receipt', 'done', 'Testnet confirmed the escrow refund.');
      }
      if (run.active && ['GATEWAY_ENROLLMENT_UNAVAILABLE', 'GATEWAY_UNAVAILABLE'].includes(error.code)) {
        if (firstReport) this.record('live', 'error', description);
        this.report('inference', 'waiting', description, error.code);
        run.status = error.code === 'GATEWAY_UNAVAILABLE' ? 'Waiting for gateway' : 'Waiting for gateway enrollment';
        if (run.inferenceStartedAt) this.traceInference(run, run.options?.manual ? 'Needs attention' : 'Waiting', description, { code: error.code });
        if (run.options?.manual) {
          this.stopWorkflow(mode, 'Needs attention');
          return;
        }
        this.schedule('inference', RETRY_ENROLLMENT);
        return;
      }
      if (mode === 'inference' && run.active && !run.options.manual && !this.claim.inference && !error.refunded &&
          (temporaryTestnetError(error.code) || ['MINER_UNREACHABLE', 'INFERENCE_RPC_UNREACHABLE'].includes(error.code))) {
        run.status = 'Waiting for testnet';
        this.traceInference(run, 'Waiting', description, { code: error.code });
        this.report('inference', 'waiting', description, error.code);
        if (firstReport) this.record('live', 'error', description);
        this.schedule('inference', RETRY_STATUS_MAX);
        return;
      }
      for (const [id, stage] of Object.entries(run.steps ?? {})) {
        if (stage.state === 'working') this.report(id, 'failed', description, error.code);
      }
      if (run.inferenceStartedAt) this.traceInference(run, 'Needs attention', description, { code: error.code ?? null });
      this.record('live', 'error', description);
      this.stopWorkflow(mode, 'Needs attention');
    } finally {
      run.busy = false;
      if (!run.active) {
        run.status = run.stoppedStatus;
        run.due = null;
      }
    }
  }

  async inferenceStep(run) {
    const claim = this.claim;
    const { route, resume, manual, drain, cap, costMicros, budgetMicros } = run.options;
    if (resume || claim.gatewayRequest) return this.reconcileGateway(run, claim);
    if (!drain && (run.sessions >= cap || run.reservedMicros + costMicros > budgetMicros)) {
      this.stopWorkflow('inference', 'Completed');
      return;
    }
    if (route === 'gateway') {
      if (!manual && !claim.grantConfirmedAt && !this.readGateway()) {
        run.status = 'Waiting for funds';
        this.schedule('inference', RETRY_PENDING);
        return;
      }
      return this.inferWithGateway(run, claim);
    }
    if (await this.infer(run, claim) || !run.active) return;
    if (!this.runs.live.active) {
      this.stopWorkflow('inference', 'Balance too low');
      return;
    }
    run.status = 'Waiting for funds';
    this.schedule('inference', RETRY_PENDING);
  }

  async liveStep(run) {
    const claim = this.claim;
    if (claim.next && claim.next > Date.now() && !claim.request?.signature) {
      const quota = claim.condition?.kind === 'quota';
      run.status = quota ? 'Waiting for quota' : 'Cooling down';
      run.issue = claim.condition?.message ?? 'Waiting for the faucet cooldown to end.';
      run.issueCode = claim.condition?.code ?? 'address_cooldown';
      if (!run.steps?.claim || claim.condition) this.report('claim', 'waiting', run.issue, run.issueCode);
      this.schedule('live', claim.next - Date.now());
      return;
    }
    if (claim.condition?.kind === 'spend' && !claim.request?.signature && !(await this.checkSpendCondition(run, claim))) return;
    if (!run.active) return;
    const reconciling = !!(claim.request?.signature && (claim.request.submitted || claim.request.reportedPending));
    run.status = reconciling ? 'Checking finality' : 'Verifying faucet';
    run.lastFaucetCheck = Date.now();
    let availability;
    try {
      availability = await this.upstream.preflight(reconciling, this.report.bind(this));
      run.faucetFailures = 0;
    } catch (error) {
      if (!run.active) return;
      if (!temporaryTestnetError(error.code)) throw error;
      run.faucetFailures++;
      const delay = Math.max(error.delay ?? 0, Math.min(RETRY_STATUS_MAX, RETRY_PENDING * 2 ** Math.min(run.faucetFailures - 1, 4)));
      const message = error.message + (reconciling ? ' The saved claim will be checked again.' : ' The runner will try the status check again.');
      if (run.issue !== message) this.record('live', 'error', message);
      run.issue = message;
      run.issueCode = error.code;
      run.status = reconciling ? 'Waiting to check claim' : 'Waiting for faucet';
      const check = Object.entries(run.steps).find(([, stage]) => stage.state === 'failed')?.[0] ?? 'faucet';
      this.report(check, 'waiting', message, error.code);
      if (reconciling) this.report('finality', 'waiting', 'Original signed claim saved for recovery.');
      this.schedule('live', delay);
      return;
    }
    if (!run.active) return;
    if (availability.wait) {
      const message = availability.message || 'The faucet is temporarily closed.';
      if (run.issue !== message) this.record('live', 'info', message);
      run.issue = message;
      run.issueCode = availability.reason ?? null;
      run.status = availability.reason === 'daily_cap_reached' ? 'Waiting for quota' : 'Waiting for faucet';
      this.report('faucet', 'waiting', message);
      this.schedule('live', availability.wait);
      return;
    }
    if (!claim.request && claim.grantConfirmedAt && Number.isSafeInteger(availability.cooldown)) {
      const next = claim.grantConfirmedAt + availability.cooldown;
      if (next > Date.now()) {
        claim.next = next;
        this.save();
        run.status = 'Cooling down';
        run.issue = null;
        run.issueCode = null;
        this.report('claim', 'waiting', 'Waiting for the cooldown in FLOP’s current claim settings.');
        this.schedule('live', next - Date.now());
        return;
      }
    }
    if (!claim.request && claim.grantConfirmedAt && availability.rolloverRequiresSpend &&
        !(claim.spendCheckedAfterGrant === claim.grantConfirmedAt) && !(claim.paidInference?.at > claim.grantConfirmedAt)) {
      claim.condition = { kind: 'spend', code: 'agent_spend_missing', after: claim.grantConfirmedAt,
        message: 'FLOP requires a finalized inference payment from this wallet before a refill.' };
      this.save();
      if (!(await this.checkSpendCondition(run, claim)) || !run.active) return;
    }
    if (!claim.request) {
      const nonce = String(Math.max(Date.now(), Number(claim.lastNonce ?? 0) + 1));
      claim.request = { address: this.address, nonce, grant: availability.grant, cooldown: availability.cooldown };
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
      run.issueCode = null;
      run.status = 'Awaiting wallet';
      this.report('claim', 'waiting', 'Review and sign this claim in SubWallet.');
      return;
    }
    const resuming = request.submitted || request.reportedPending;
    run.issue = null;
    run.issueCode = null;
    run.status = resuming ? 'Checking finality' : 'Submitting claim';
    this.report(resuming ? 'finality' : 'claim', 'working',
      resuming ? 'Checking the original signed request' : 'Sending the signed claim to the faucet');
    request.submitted = true;
    if (claim.paidInference?.at > (claim.grantConfirmedAt ?? 0)) {
      claim.spendProofsChecked = [...new Set([...(claim.spendProofsChecked ?? []), claim.paidInference.id])].slice(-24);
    }
    this.save();
    run.lastClaimCheck = Date.now();
    const result = await this.upstream.submitClaim(request);
    if (result.tx) request.tx = result.tx;
    if (result.stage === 'finalized') {
      this.completeClaim(run, claim, request, result, 'Faucet finalized');
      return;
    }
    if (result.stage === 'pending' || (resuming && (request.tx || result.stage !== 'condition'))) {
      run.issue = result.stage === 'pending' ? result.message : result.message + ' The original signed claim is still saved.';
      run.status = 'Checking finality';
      run.issueCode = result.code ?? null;
      this.report('claim', request.tx ? 'done' : 'waiting', request.tx ? 'The faucet issued a transaction.' : 'Preserving the signed claim while the outcome is unknown.');
      this.report('finality', 'waiting', run.issue, run.issueCode);
      run.pendingChecks = (run.pendingChecks ?? 0) + 1;
      if (resuming && result.stage === 'refused') {
        this.report('finality', 'failed', run.issue, run.issueCode);
        this.record('live', 'error', run.issue, undefined, request.tx);
        this.stopWorkflow('live', 'Needs attention');
        return;
      }
      if (request.lastPendingCode !== (result.code ?? null) || !request.reportedPending) {
        request.reportedPending = true;
        request.lastPendingCode = result.code ?? null;
        this.record('live', temporaryTestnetError(result.code) ? 'error' : 'info', run.issue, undefined, request.tx);
      } else {
        this.save();
      }
      const interval = run.pendingChecks >= FINALITY_CHECK_LIMIT ? RETRY_STATUS_MAX : RETRY_PENDING;
      this.schedule('live', Math.max(interval, result.delay ?? 0));
      return;
    }
    delete claim.request;
    run.issue = result.message;
    run.issueCode = result.code ?? null;
    if (result.stage === 'condition' || result.stage === 'cooldown') {
      const kind = result.kind ?? 'cooldown';
      const walletWindow = kind === 'quota' && /^(agent|address|ip)_/.test(result.code);
      const cooldownRemaining = Number.isSafeInteger(request.cooldown) && claim.grantConfirmedAt
        ? Math.max(0, claim.grantConfirmedAt + request.cooldown - Date.now()) : 0;
      const delay = result.delay || (walletWindow ? 86_400_000 : Math.max(cooldownRemaining, RETRY_STATUS_MAX));
      const consumed = claim.spendProofsChecked ?? [];
      claim.condition = { kind, code: result.code, message: result.message,
        ...(kind === 'spend' ? { after: claim.grantConfirmedAt ?? Date.now(), ignored: consumed,
          notBefore: Date.now() + (result.delay ?? 0) } : {}) };
      if (kind !== 'spend') claim.next = Date.now() + delay;
      run.status = kind === 'spend' ? 'Waiting for qualifying spend' : kind === 'quota' ? 'Waiting for quota' : 'Cooling down';
      this.report('claim', 'waiting', result.message, result.code);
      this.record('live', 'info', result.message);
      this.schedule('live', kind === 'spend' ? Math.max(delay, SETTLEMENT_CHECK_INTERVAL) : delay);
    } else {
      this.report('claim', 'failed', result.message, result.code);
      this.record('live', 'error', result.message);
      this.stopWorkflow('live', 'Needs attention');
    }
  }

  async checkSpendCondition(run, claim) {
    const condition = claim.condition;
    const ignored = condition.ignored ?? [];
    const usable = proof => proof?.at > condition.after && !ignored.includes(proof.id);
    let proof = claim.paidInference;
    run.status = 'Waiting for qualifying spend';
    let detail = condition.message;
    if (condition.notBefore > Date.now()) {
      run.issue = detail;
      run.issueCode = condition.code;
      this.report('claim', 'waiting', detail, condition.code);
      this.schedule('live', condition.notBefore - Date.now());
      return false;
    }
    if (!usable(proof)) {
      try {
        proof = await this.upstream.readPaidInference?.(this.address, condition.after, ignored);
      } catch (error) {
        detail += ' ' + error.message;
      }
      if (usable(claim.paidInference)) proof = claim.paidInference;
    }
    if (!run.active) return false;
    if (!usable(proof)) {
      run.issue = detail;
      run.issueCode = condition.code;
      this.report('claim', 'waiting', detail, condition.code);
      this.schedule('live', SETTLEMENT_CHECK_INTERVAL);
      return false;
    }
    claim.paidInference = proof;
    if (claim.grantConfirmedAt) claim.spendCheckedAfterGrant = claim.grantConfirmedAt;
    delete claim.condition;
    this.record('live', 'info', 'Found a finalized inference payment. Checking faucet eligibility.');
    return true;
  }

  async infer(run, claim) {
    const { cost, costMicros, prompt } = run.options;
    run.status = 'Verifying miner and running inference';
    this.traceInference(run, 'Checking readiness', 'Checking the configured miner and finalized burner balance.', { model: this.db.live.inference.model });
    this.report('inference', 'working', 'Verifying the configured miner and on-chain testnet balance');
    const key = this.readBurner();
    if (burnerAddress(key) !== this.address) throw new Error('The selected burner does not match the local key.');
    const result = await this.upstream.runInference(this.db.live.inference, key, {
      cost, prompt, index: run.sessions,
      waitForFunds: !run.options.manual,
      active: () => run.active,
      prepare: async intent => {
        if (!run.active) throw new Error('The runner stopped before escrow was submitted.');
        claim.inference = { intent };
        claim.grantRemaining = Math.max(0, flopMicros(claim.grantRemaining ?? 0) - costMicros) / MICROS_PER_FLOP;
        run.reservedMicros += costMicros;
        this.save();
        this.traceInference(run, 'Submitting', 'Escrow intent saved. Waiting for the miner to accept the channel.', { channel: intent.channelId });
        this.report('inference', 'working', 'Opened the durable request. Waiting for verified output.');
      },
      verify: async (receipt, settlement, output) => {
        claim.inference.verified = { receipt, settlement };
        this.traceInference(run, 'Checking settlement', 'Miner output verified. Waiting for settlement.', {
          output: typeof output === 'string' ? output.slice(0, 8192) : null,
        });
        this.report('inference', 'done', 'Miner output verified.');
        this.report('receipt', 'working', 'Waiting for settlement');
      },
    });
    if (result?.needsFunds) {
      const message = 'The finalized burner balance cannot cover the next session and fees.' +
        (this.runs.live.active ? ' Waiting for funds.' : ' Add test FLOP or lower the session cap before starting again.');
      run.issue = message;
      this.traceInference(run, 'Waiting for funds', message);
      this.report('inference', 'waiting', message);
      return false;
    }
    if (!result) {
      this.traceInference(run, 'Stopped', 'Runner stopped before the inference request was submitted.');
      return true;
    }
    delete claim.inference;
    run.issue = null;
    run.issueCode = null;
    run.sessions++;
    if ((result.minerPaid ?? result.spent) > 0) {
      claim.paidInference = { id: result.channel ?? result.tx, at: Date.now() };
      if (claim.condition?.kind === 'spend') this.schedule('live', 0);
    }
    this.balanceRevision++;
    this.report('receipt', 'done', 'Wallet-funded inference settled.');
    this.traceInference(run, 'Settled', 'Testnet confirmed the burner-funded inference settlement.', {
      code: null, spent: result.spent, tx: result.tx,
      output: typeof result.output === 'string' ? result.output.slice(0, 8192) : null,
    }, false);
    this.record('live', 'success', 'Verified inference settled.', s => {
      s.inferences++;
      s.spent += result.spent;
    }, result.tx);
    if (run.options.manual && run.active) this.stopWorkflow('inference', 'Completed');
    else {
      run.inferenceStartedAt = null;
      this.schedule('inference', 5000);
    }
    return true;
  }

  async inferWithGateway(run, claim) {
    run.status = 'Checking inference gateway';
    this.traceInference(run, 'Checking readiness', 'Checking gateway availability and the testnet credential.');
    this.report('inference', 'working', 'Checking the testnet gateway and scoped credential');
    let credential = this.readGateway();
    if (credential) {
      await this.gateway.discover();
    } else {
      if (!claim.grantConfirmedAt && !(claim.grantRemaining > 0)) {
        throw new TestnetError('GATEWAY_GRANT_REQUIRED', 'Verify a finalized faucet claim in Console or save an existing testnet gateway key.');
      }
      credential = await this.gateway.enroll(this.address, this.readBurner(), () => run.active);
      if (!credential) {
        this.traceInference(run, 'Stopped', 'Runner stopped before requesting inference.');
        return;
      }
      this.saveGateway(credential);
    }
    const { cost, costMicros, prompt } = run.options;
    await this.gateway.inspect(credential, cost);
    if (!run.active) {
      this.traceInference(run, 'Stopped', 'Runner stopped before requesting inference.');
      return;
    }
    const request = { id: randomUUID(), cost, model: credential.model, credentialId: credentialId(credential.key) };
    claim.gatewayRequest = request;
    run.reservedMicros += costMicros;
    this.save();
    run.status = 'Running gateway inference';
    this.traceInference(run, 'Submitting', 'Sending one capped request using the gateway allowance.', { model: credential.model, id: request.id, code: null });
    this.report('inference', 'working', 'Sending a capped inference request for ' + credential.model);
    try {
      const output = await this.gateway.submit(credential, { ...request, prompt });
      this.traceInference(run, 'Checking settlement', 'Gateway completion received. Looking up the original receipt.', { output: output ?? null });
      run.issue = null;
      run.issueCode = null;
      this.report('inference', 'done', 'Gateway returned a completion. Checking its receipt.');
    } catch (error) {
      if (error.definitive) {
        delete claim.gatewayRequest;
        this.save();
        throw error;
      }
      run.issue = error.message;
      run.issueCode = error.code ?? null;
      this.traceInference(run, 'Checking settlement', 'The completion response is uncertain. Looking up the original receipt.', { code: run.issueCode });
      this.report('inference', 'waiting', 'The completion response is uncertain. Checking the original receipt.', error.code);
    }
    if (run.active) await this.reconcileGateway(run, claim);
  }

  async reconcileGateway(run, claim) {
    run.status = 'Checking gateway receipt';
    const request = claim.gatewayRequest;
    if (!request) throw new Error('There is no saved gateway request to check.');
    const last = this.db.live.lastInference;
    if (!run.inferenceStartedAt && last?.id === request.id && last.address === this.address) {
      run.inferenceStartedAt = last.startedAt;
    }
    this.traceInference(run, 'Checking settlement', 'Looking up the original gateway receipt.', { id: request.id, model: request.model });
    this.report('receipt', 'working', 'Looking up the original gateway inference request');
    const credential = this.readGateway();
    if (!credential || credential.model !== claim.gatewayRequest.model ||
        credentialId(credential.key) !== claim.gatewayRequest.credentialId) {
      throw new TestnetError('GATEWAY_RECEIPT_KEY_MISSING', 'The original testnet gateway credential is needed to check this request. The app has paused further spending.');
    }
    const result = await this.gateway.receipt(credential, claim.gatewayRequest);
    if (result.stage === 'pending') {
      run.gatewayChecks++;
      if (run.gatewayChecks >= FINALITY_CHECK_LIMIT) {
        throw new TestnetError('GATEWAY_RECEIPT_PENDING', 'The original gateway receipt is still pending. Start again to check it. The app will not submit another request while it is unresolved.');
      }
      this.report('receipt', 'waiting', 'No final receipt yet. Checking the same request again shortly.');
      this.traceInference(run, 'Waiting', 'The receipt is pending. The app will check the same request again.');
      this.schedule('inference', 8000);
      return;
    }
    run.gatewayChecks = 0;
    delete claim.gatewayRequest;
    if (result.stage === 'released') {
      this.save();
      throw new TestnetError('GATEWAY_REQUEST_RELEASED', 'The gateway released this request’s reservation without reporting a settled inference.');
    }
    run.issue = null;
    run.issueCode = null;
    this.report('receipt', 'done', 'Gateway allowance settlement recorded.');
    this.traceInference(run, result.completed ? 'Settled' : 'Needs attention',
      result.completed ? 'Gateway confirmed settlement against its allowance.' : 'Gateway reported a charge without a confirmed completion.',
      { spent: result.spent, code: null }, false);
    this.record('live', 'success', 'Gateway reported settled allowance use.', stats => {
      if (result.completed) stats.inferences++;
      stats.gatewaySpent += result.spent;
    });
    if (result.completed) run.sessions++;
    if (!result.completed) {
      throw new TestnetError('GATEWAY_COMPLETION_UNVERIFIED', 'The gateway settled a charge but no successful completion was confirmed. The app paused before making another request.');
    }
    if (run.options.manual && run.active) this.stopWorkflow('inference', 'Completed');
    else {
      run.inferenceStartedAt = null;
      this.schedule('inference', 5000);
    }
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
