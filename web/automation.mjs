import { createHash, createPrivateKey, generateKeyPairSync, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inferenceSettings, probeMiner, runInference } from './inference.mjs';
import { createGateway, gatewayCredential } from './gateway.mjs';
import { readFinalizedGrant } from './claim-proof.mjs';
import { readPaidInference, refillSpend } from './claim-conditions.mjs';
import { checkPublicMinerHost, MinerDirectory } from './miner-directory.mjs';
import { readMinerSettlement } from './miner-settlement.mjs';
import { flopMicros, flopRaw, MICROS_PER_FLOP } from './inference-budget.mjs';
import { createBalanceReader } from './wallet-balance.mjs';
import { decryptBackup, encryptBackup } from './wallet-backup.mjs';
import { importWallet, unlockWallet, walletId } from './local-wallet.mjs';
import {
  accountBytes, burnerAddress, challenge, preflight, signClaim, submitClaim,
  TestnetError, temporaryTestnetError, testnetRpcDisconnected, validateMobileSignature,
} from './testnet.mjs';

const RETRY_PENDING = 60_000;
const RETRY_STATUS_MAX = 300_000;
const RETRY_OPENING_FEE = 30_000;
const RETRY_ENROLLMENT = 300_000;
const FINALITY_CHECK_LIMIT = 10;
const SETTLEMENT_CHECK_INTERVAL = 300_000;
const MAX_REFILL_INDEX_WAIT = 3_600_000;
const emptyStats = () => ({ claims: 0, received: 0, inferences: 0, spent: 0, gatewaySpent: 0, issues: 0 });
const emptyProfile = (wallet, claims = {}) => ({ total: emptyStats(), events: [], claims, wallet });
const TESTNET_STEPS = {
  wallet: 'Wallet', rpc: 'Testnet RPC', faucet: 'Faucet', claim: 'Submit claim',
  finality: 'Claim confirmation', inference: 'Inference', receipt: 'Inference settlement',
};
const emptyRun = () => ({ active: false, busy: false, status: 'Stopped', steps: {} });
const publicRun = ({ active, busy, status, issue, issueCode, due, checks, lastCheckStarted, lastCheckFinished, quotes, discovery, offerRejections }) =>
  ({ active, busy, status, issue, issueCode, due, checks, lastCheckStarted, lastCheckFinished, quotes, discovery, offerRejections });
const credentialId = key => createHash('sha256').update(key).digest('hex');
const readBalance = createBalanceReader();

export class Automation {
  constructor(directory, upstream = { preflight, submitClaim, runInference, readFinalizedGrant, readPaidInference, checkPublicMinerHost, readMinerSettlement, readBalance },
    gateway = createGateway(), miners = new MinerDirectory()) {
    mkdirSync(directory, { mode: 0o700, recursive: true });
    this.directory = directory;
    this.file = join(directory, 'dashboard.json');
    this.keyFile = join(directory, 'testnet-burner.pem');
    this.gateway = gateway;
    this.upstream = upstream;
    this.miners = miners;
    this.balanceRevision = 0;
    this.db = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : {
      live: emptyProfile(),
    };
    this.db.live.total = { ...emptyStats(), ...this.db.live.total };
    this.runs = { live: emptyRun(), inference: emptyRun() };
    this.stats = emptyStats();
    this.db.accounts ??= {};
    this.db.keys ??= {};
  }

  get running() {
    return Object.values(this.runs).some(run => run.active || run.busy || run.configuring);
  }

  report(id, state, detail, code) {
    const run = this.runs[id === 'inference' || id === 'receipt' ? 'inference' : 'live'];
    run.steps ??= {};
    run.steps[id] = { state, detail, code };
  }

  save(db = this.db) {
    const temp = this.file + '.tmp';
    const json = JSON.stringify(db, (_, value) => typeof value === 'bigint' ? value.toString() : value);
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

  get canSignLocally() {
    return this.db.live.wallet?.kind === 'laptop' ||
      (this.db.live.wallet?.kind === 'imported' && !!this.localSigner && walletId(this.localSigner.address) === walletId(this.address));
  }

  get gatewayFile() {
    return join(this.directory, this.db.live.wallet?.kind === 'imported'
      ? 'testnet-gateway-' + walletId(this.address) + '.json' : 'testnet-gateway.json');
  }

  listAccounts() {
    const list = Object.values(this.db.accounts).map(profile => profile.wallet);
    if (this.address) list.unshift(this.db.live.wallet);
    if (this.hasBurner() && !list.some(wallet => wallet.kind === 'laptop')) {
      const address = burnerAddress(this.readBurner());
      if (!list.some(wallet => walletId(wallet.address) === walletId(address))) list.push({ address, kind: 'laptop' });
    }
    return list;
  }

  switchAccount(wallet, { signer, changes, restored } = {}) {
    const id = walletId(wallet.address);
    const previousId = this.address && walletId(this.address);
    const accounts = { ...this.db.accounts };
    let live = { ...this.db.live, wallet };
    if (previousId !== id) {
      if (previousId) accounts[previousId] = this.db.live;
      live = { ...(restored ?? accounts[id] ?? emptyProfile(wallet)), wallet };
      delete accounts[id];
      // Older dashboards stored recovery for every wallet under the active profile.
      const claims = { ...live.claims };
      for (const [accountId, profile] of Object.entries(accounts)) {
        if (!profile.claims[id]) continue;
        claims[id] ??= profile.claims[id];
        const remaining = { ...profile.claims };
        delete remaining[id];
        accounts[accountId] = { ...profile, claims: remaining };
      }
      live.claims = claims;
    }
    const next = { ...this.db, ...changes, live, accounts };
    this.save(next);
    this.db = next;
    if (previousId !== id) {
      this.runs = { live: emptyRun(), inference: emptyRun() };
      this.stats = emptyStats();
      this.balanceRevision++;
    }
    if (previousId !== id || signer) {
      this.localSigner?.lock();
      this.localSigner = signer;
    }
  }

  selectAccount(address) {
    if (this.running) throw new Error('Stop both workflows and wait for current requests before switching accounts.');
    const account = this.listAccounts().find(wallet => walletId(wallet.address) === walletId(address));
    if (!account) throw new Error('Choose a saved wallet.');
    this.switchAccount(account);
  }

  async checkMaster(password) {
    if (this.db.master) {
      await decryptBackup(JSON.stringify(this.db.master), password).catch(() => {
        throw new Error('Enter the Console master password already used for your wallets and backups.');
      });
      return this.db.master;
    }
    return encryptBackup({ master: true }, password);
  }

  async manageKey(task) {
    if (this.running) throw new Error('Stop both workflows and wait for current requests before managing wallet keys.');
    const run = this.runs.live;
    run.configuring = true;
    try {
      return await task();
    } finally {
      run.configuring = false;
    }
  }

  async importLocalAccount(body) {
    return this.manageKey(async () => {
      this.assertPrivateDirectory();
      const id = walletId(body.address);
      if (this.listAccounts().some(wallet => walletId(wallet.address) === id && wallet.kind !== 'mobile')) {
        throw new Error('This signing wallet is already saved. Select it in Accounts.');
      }
      const master = await this.checkMaster(body.password);
      const pair = await importWallet(body);
      try {
        const keys = { ...this.db.keys, [id]: pair.toJson(body.password) };
        this.switchAccount({ address: pair.address, kind: 'imported' }, { signer: pair, changes: { keys, master } });
        return { address: pair.address };
      } catch (error) {
        pair.lock();
        throw error;
      }
    });
  }

  async unlockLocalAccount(password) {
    return this.manageKey(async () => {
      if (this.db.live.wallet?.kind !== 'imported') throw new Error('Select an imported wallet first.');
      const id = walletId(this.address);
      const pair = await unlockWallet(this.db.keys[id], password);
      if (walletId(pair.address) !== id) {
        pair.lock();
        throw new Error('The saved key does not match the selected wallet.');
      }
      this.localSigner?.lock();
      this.localSigner = pair;
    });
  }

  lockLocalAccount() {
    if (this.running) throw new Error('Stop both workflows before locking the wallet.');
    this.localSigner?.lock();
    this.localSigner = undefined;
  }

  signingKey(address = this.address) {
    if (!this.canSignLocally || walletId(address) !== walletId(this.address)) {
      throw new Error('Unlock the matching wallet in Accounts on the laptop.');
    }
    if (this.localSigner) return this.localSigner;
    const key = this.readBurner();
    if (walletId(burnerAddress(key)) !== walletId(address)) throw new Error('The laptop burner key does not match the selected wallet.');
    return key;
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
    if (this.listAccounts().some(wallet => wallet.kind !== 'mobile' && walletId(wallet.address) === walletId(address))) {
      throw new Error('Select this saved signing account in Accounts on the laptop.');
    }
    this.switchAccount({ address, kind: 'mobile' });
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
    this.switchAccount({ address: burnerAddress(this.readBurner()), kind: 'laptop' });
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
    if (!this.canSignLocally) throw new Error('Select and unlock a signing wallet in Accounts.');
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
    return this.manageKey(async () => {
      const master = await this.checkMaster(password);
      const { wallet } = this.db.live;
      if (wallet?.kind !== 'laptop' && wallet?.kind !== 'imported') throw new Error('Select a local wallet to back up.');
      const id = walletId(wallet.address);
      const live = { ...this.db.live, claims: this.db.live.claims[id] ? { [id]: this.db.live.claims[id] } : {} };
      const key = wallet.kind === 'imported' ? { keystore: this.db.keys[id] }
        : { privateKey: this.signingKey().toString('utf8') };
      const backup = await encryptBackup({ ...key, live, gateway: this.readGateway() }, password);
      const next = { ...this.db, master };
      this.save(next);
      this.db = next;
      return backup;
    });
  }

  async restoreWallet(file, password, confirmedAddress) {
    return this.manageKey(() => this.restoreLocalBackup(file, password, confirmedAddress));
  }

  async restoreLocalBackup(file, password, confirmedAddress) {
    const payload = await decryptBackup(file, password);
    let key, address, pair, gateway;
    try {
      if (payload.keystore) {
        pair = await unlockWallet(payload.keystore, password);
        address = pair.address;
      } else {
        key = createPrivateKey(payload.privateKey);
        if (key.asymmetricKeyType !== 'ed25519') throw new Error('Invalid burner key');
        address = burnerAddress(payload.privateKey);
      }
      const { live } = payload;
      const stats = live.total;
      if (!Object.keys(emptyStats()).filter(name => name !== 'gatewaySpent').every(name => Number.isFinite(stats[name]) && stats[name] >= 0) ||
          (stats.gatewaySpent !== undefined && !(Number.isFinite(stats.gatewaySpent) && stats.gatewaySpent >= 0)) ||
          !Array.isArray(live.events) || !live.claims || typeof live.claims !== 'object' || Array.isArray(live.claims)) {
        throw new Error('Invalid recovery records');
      }
      if (live.inference) live.inference = inferenceSettings(live.inference);
      if (payload.gateway) gateway = gatewayCredential(payload.gateway.key, payload.gateway.model);
    } catch {
      throw new Error('The backup does not contain a valid local wallet and recovery records.');
    } finally {
      pair?.lock();
    }
    if (confirmedAddress === undefined) return { address };
    if (confirmedAddress !== address) throw new Error('Review the address before restoring this wallet.');
    this.assertPrivateDirectory();
    const master = await this.checkMaster(password);
    const id = walletId(address);
    if (this.listAccounts().some(wallet => walletId(wallet.address) === id) || (!pair && this.hasBurner())) {
      throw new Error('This dashboard already has a live wallet with this address or a laptop burner. Restore the file in a fresh dashboard to preserve existing recovery data.');
    }
    if (!pair) {
      writeFileSync(this.keyFile, key.export({ type: 'pkcs8', format: 'pem' }), { flag: 'wx', mode: 0o600, flush: true });
    }
    const wallet = { address, kind: pair ? 'imported' : 'laptop' };
    const restored = { ...payload.live, total: { ...emptyStats(), ...payload.live.total }, wallet };
    const keys = pair ? { ...this.db.keys, [id]: payload.keystore } : this.db.keys;
    try {
      this.switchAccount(wallet, { changes: { keys, master }, restored });
    } catch (error) {
      if (!pair) rmSync(this.keyFile, { force: true });
      throw error;
    }
    if (gateway) this.saveGateway(gateway);
    return { address };
  }

  configureInference(body) {
    if (this.runs.inference.active || this.runs.inference.busy) throw new Error('Stop inference before changing the miner.');
    if (body.selection !== undefined && !['auto', 'pinned'].includes(body.selection)) throw new Error('Choose automatic selection or a specific miner.');
    if (body.selection !== 'auto') {
      const settings = inferenceSettings(body);
      const entry = this.miners.entries.find(miner => miner.miner === settings.miner && miner.endpoint === settings.endpoint && miner.model === settings.model);
      this.db.live.inference = { ...settings, ...(entry ? { directoryMiner: true } : {}) };
    }
    this.db.live.minerSelection = body.selection ?? 'pinned';
    this.save();
  }

  async minerDirectory(refresh = false) {
    if (refresh) {
      await this.miners.refresh(true);
      const selected = this.miners.candidateList(10, this.claim?.provenMiners, this.claim?.preferredMiner, this.address).slice(0, 4);
      await Promise.all(selected.map(entry => this.miners.chainStatus(entry)));
    }
    return this.miners.view(this.claim?.provenMiners);
  }

  setInferenceCeiling(value) {
    const run = this.runs.inference;
    if (run.active || run.busy) throw new Error('Stop inference before changing the session ceiling.');
    const micros = flopMicros(value);
    if (!Number.isSafeInteger(micros) || micros < 1 || micros > 10 * MICROS_PER_FLOP) throw new Error('Enter a valid test FLOP ceiling.');
    this.db.live.inferenceCeiling = micros / MICROS_PER_FLOP;
    this.save();
  }

  setOpeningPolicy({ signedOffersOnly, openingFeeCeiling }) {
    const run = this.runs.inference;
    if (run.active || run.busy) throw new Error('Stop inference before changing the opening policy.');
    if (!this.address) throw new Error('Select a wallet before changing the opening policy.');
    if (typeof signedOffersOnly !== 'boolean') throw new Error('Choose an opening mode.');
    const micros = openingFeeCeiling === null ? null : flopMicros(openingFeeCeiling);
    if (micros !== null && (!Number.isSafeInteger(micros) || micros < 0)) {
      throw new Error('Enter a nonnegative opening-fee ceiling with up to six decimal places, or leave it blank.');
    }
    this.db.live.openingPolicy = { signedOffersOnly, openingFeeCeiling: micros === null ? null : micros / MICROS_PER_FLOP };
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
    const cooldown = request.rolloverRequiresSpend ? 0 : result.cooldown ?? request.cooldown;
    claim.next = cooldown === undefined ? Date.now() + RETRY_STATUS_MAX : claim.grantConfirmedAt + cooldown;
    claim.grantRemaining = grant;
    claim.refillPayments = (claim.refillPayments ?? []).filter(payment => payment.at > claim.grantConfirmedAt);
    delete claim.condition;
    delete claim.spendProofsChecked;
    delete claim.spendCheckedAfterGrant;
    delete claim.refillIndexRetry;
    this.balanceRevision++;
    run.issue = null;
    run.issueCode = null;
    run.status = run.active ? (request.rolloverRequiresSpend ? 'Waiting for qualifying spend' : 'Cooling down') : 'Stopped';
    this.report('claim', 'done', 'Faucet accepted the signed claim.');
    const detail = `${source} a grant of ${grant} test FLOP.`;
    this.report('finality', 'done', detail);
    this.record('live', 'success', detail, s => { s.claims++; s.received += grant; }, tx);
    this.schedule('live', Math.max(0, claim.next - Date.now()));
    const inference = this.runs.inference;
    if (inference.active && ['Waiting for funds', 'Waiting for a signed offer', 'Waiting for faucet refill'].includes(inference.status)) {
      this.schedule('inference', 0);
    }
  }

  async checkInference(route, miner, cost) {
    if (route === 'direct') {
      let settings = this.db.live.inference;
      if (miner || this.db.live.minerSelection !== 'pinned') {
        const candidates = this.miners.candidateList(cost ?? 0.1, this.claim?.provenMiners, this.claim?.preferredMiner, this.address);
        settings = miner ? this.miners.entries.find(entry => entry.miner === miner) : candidates[0];
      }
      if (!settings) return { message: 'No miner matches the current session ceiling. Refresh the list or select a miner.' };
      const listed = settings.operator || settings.directoryMiner;
      let status;
      try {
        if (listed) await this.upstream.checkPublicMinerHost?.(settings.endpoint);
        status = await (this.upstream.probeMiner ?? probeMiner)(settings);
        if (listed) this.miners.reachable(settings);
      } catch (error) {
        if (listed) this.miners.unreachable(settings);
        throw error;
      }
      if (listed) await this.miners.chainStatus(settings);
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
        startedAt: Date.now(), cost: run.options.useWalletBalance ? null : run.options.cost, history: [],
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
      options: options && { cap: options.cap, cost: options.cost, budget: options.budget, route: options.route, manual: options.manual,
        drain: options.drain, selection: options.selection, useWalletBalance: options.useWalletBalance,
        singleSession: options.singleSession, repeatSigned: options.repeatSigned, openingPolicy: options.openingPolicy },
      total, events, wallet, canSignLocally: this.canSignLocally,
      latestInference: lastInference && lastInference.address === wallet?.address ? lastInference : null,
      lastFaucetCheck, lastClaimCheck,
      gatewayModel: this.db.live.gatewayModel?.address === this.address && existsSync(this.gatewayFile) ? this.db.live.gatewayModel.model : null,
      gatewayPending: !!claim?.gatewayRequest,
      steps: Object.entries(TESTNET_STEPS).map(([id, label]) => ({
        id, label, state: 'waiting', ...steps?.[id],
      })),
      inference: mode === 'live' ? this.db.live.inference : null,
      minerSelection: this.db.live.minerSelection ?? 'auto',
      minerDirectoryIssue: this.miners.issue ?? null,
      inferenceCeiling: this.db.live.inferenceCeiling ?? 0.1,
      openingPolicy: this.db.live.openingPolicy ?? { signedOffersOnly: false, openingFeeCeiling: null },
      lastPaidMiner: claim?.lastPaidMiner ?? null,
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
    if (this.db.live.wallet.kind === 'imported' && !this.canSignLocally) throw new Error('Unlock the imported wallet in Accounts on the laptop.');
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
        pendingChecks: 0, faucetFailures: 0, issue: null, issueCode: null, lastFaucetCheck: null, lastClaimCheck: null,
        checks: 0, lastCheckStarted: null, lastCheckFinished: null });
      this.report('wallet', 'done', this.db.live.wallet.kind === 'laptop' ? 'Laptop burner selected' : 'SubWallet account selected');
      this.record('live', 'info', 'Claim monitoring started.');
      this.schedule('live', 0);
    }
    if (startInference) {
      if (!settings.resume && !settings.useWalletBalance && !settings.singleSession && !settings.repeatSigned) this.db.live.inferenceCeiling = settings.cost;
      Object.assign(inferenceRun, emptyRun(), { active: true, status: 'Starting', started: Date.now(),
        sessions: 0, gatewayChecks: 0, reservedMicros: 0, issue: null, issueCode: null, inferenceStartedAt: null,
        checks: 0, lastCheckStarted: null, lastCheckFinished: null, quotes: [], offerRejections: [], discovery: null,
        offerCursor: 0, liveOfferCursor: 0, discoveryOffset: 0, options: settings });
      this.record('live', 'info', settings.resume ? 'Checking saved gateway receipt.' : settings.manual
        ? 'Manual inference requested.' : 'Wallet inference automation started.');
      this.schedule('inference', 0);
    } else if (startClaim && inferenceRun.active && inferenceRun.status === 'Waiting for funds') {
      this.schedule('inference', 0);
    }
    return true;
  }

  inferenceOptions(options) {
    const manual = options.manual === true;
    const resume = options.resume === true;
    const singleSession = options.singleSession === true;
    const route = options.route ?? (this.db.live.inference ? 'direct' : 'gateway');
    const repeatSigned = options.repeatSigned === true && route === 'direct' && !manual && !singleSession;
    const drain = (options.drain === true || repeatSigned) && !manual;
    const useWalletBalance = route === 'direct' && drain && !repeatSigned && options.useWalletBalance === true;
    const selection = this.db.live.minerSelection ?? 'auto';
    if (!['gateway', 'direct'].includes(route)) throw new Error('Choose a supported inference route.');
    if (!this.canSignLocally) throw new Error('Select and unlock a signing wallet in Accounts before starting inference.');
    if (route === 'direct' && selection === 'pinned' && !this.db.live.inference) {
      throw new Error('Set up a direct miner in Inference before starting burner-funded inference.');
    }
    if (this.claim.inference && (manual || !this.upstream.readMinerSettlement)) {
      throw new Error('The prior inference channel needs reconciliation before the app can spend again.');
    }
    if (!resume && this.claim.gatewayRequest) throw new Error('Use Check saved receipt in Inference to resolve the pending gateway request.');
    const cap = Number(options.cap ?? 1);
    const costMicros = flopMicros(options.cost ?? this.db.live.inferenceCeiling ?? 0.1);
    const budgetMicros = flopMicros(options.budget ?? options.cost ?? this.db.live.inferenceCeiling ?? 0.1);
    const cost = costMicros / MICROS_PER_FLOP;
    const budget = budgetMicros / MICROS_PER_FLOP;
    if (!Number.isSafeInteger(costMicros) || costMicros < 1 || cost > 10) {
      throw new Error('Set a per-session escrow cap between 0.000001 and 10 test FLOP.');
    }
    if (!drain && (![cap, budgetMicros].every(Number.isSafeInteger) ||
        cap < 1 || cap > 100 || budgetMicros < costMicros || budget > 100)) {
      throw new Error('Use 1–100 sessions and a budget between the per-session cap and 100 test FLOP.');
    }
    const openingPolicy = route === 'direct' ? { ...this.db.live.openingPolicy } : {};
    if (route === 'direct' && options.openingMode !== undefined) {
      if (!['prefer', 'signed'].includes(options.openingMode)) throw new Error('Choose an opening mode.');
      openingPolicy.signedOffersOnly = options.openingMode === 'signed';
    }
    if (singleSession || repeatSigned) {
      const fee = flopMicros(options.openingFeeCeiling);
      if (!Number.isSafeInteger(fee) || fee < 0) throw new Error('Enter a nonnegative opening-fee ceiling.');
      openingPolicy.signedOffersOnly = true;
      openingPolicy.openingFeeCeiling = fee / MICROS_PER_FLOP;
    }
    return { cap, cost, budget, costMicros, budgetMicros, route, manual, resume, drain, selection, useWalletBalance, singleSession, repeatSigned,
      openingPolicy, prompt: options.prompt };
  }

  stop(mode) {
    this.stopWorkflow('live');
    this.stopWorkflow('inference');
  }

  stopWorkflow(mode, status = 'Stopped') {
    const run = this.runs[mode];
    clearTimeout(run.timer);
    Object.assign(run, { active: false, status: run.busy ? 'Stopping' : status, due: null, stoppedStatus: status });
    if (mode === 'live' && this.runs.inference.active &&
        ['Waiting for funds', 'Waiting for faucet refill'].includes(this.runs.inference.status)) this.schedule('inference', 0);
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
    run.checks++;
    run.lastCheckStarted = Date.now();
    run.due = null;
    try {
      if (mode === 'live') await this.liveStep(run);
      else await this.inferenceStep(run);
    } catch (error) {
      const rpcDisconnected = mode === 'inference' && run.options.route === 'direct' && testnetRpcDisconnected(error);
      let description = error.path
        ? 'Could not read or save the local runner data (' + error.code + ').'
        : String(error.message).replace(/flop_[A-Za-z0-9_-]{12,512}/g, '[gateway key removed]');
      if (rpcDisconnected) {
        description = 'The connection to the FLOP Testnet RPC dropped.';
      }
      if (error.code === 'RUNTIME_INCOMPATIBLE') {
        const version = /Unsupported runtime spec version (\d+)/i.exec(description)?.[1];
        description = 'FLOP updated the testnet' + (version ? ' to runtime ' + version : '') +
          '. Install a FLOP Console update with a compatible SDK to resume signed inference.';
        void this.testnetRuntime?.check(true);
      }
      if (run.options?.prompt) description = description.replaceAll(run.options.prompt, '[manual prompt omitted]');
      const firstReport = run.issue !== description;
      run.issue = description;
      run.issueCode = rpcDisconnected ? 'INFERENCE_RPC_UNREACHABLE' : error.code ?? null;
      if (mode === 'inference' && run.active && !run.options.manual && error.code === 'RUNTIME_INCOMPATIBLE' && !this.claim.inference) {
        run.status = 'Runtime update required';
        this.traceInference(run, 'Waiting', description, { code: error.code });
        this.report('inference', 'waiting', description, error.code);
        if (firstReport) this.record('live', 'error', description);
        this.schedule('inference', RETRY_STATUS_MAX);
        return;
      }
      if (mode === 'inference' && run.active && !run.options.manual && error.code === 'FEE_MULTIPLIER_EXCEEDED' && !this.claim.inference) {
        this.waitForOpening(run, 'Waiting for lower fees', error.code, description);
        return;
      }
      if (mode === 'inference' && run.active && !run.options.manual && run.options.route === 'direct' &&
          this.claim.inference && this.upstream.readMinerSettlement && !error.refunded && !error.path) {
        this.traceInference(run, 'Checking settlement', description, { code: run.issueCode });
        this.record('live', 'error', description);
        run.status = 'Checking miner settlement';
        this.schedule('inference', RETRY_PENDING);
        return;
      }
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
          (temporaryTestnetError(run.issueCode) || /^(MINER_HTTP_(429|5\d\d)|MINER_UNREACHABLE|INFERENCE_RPC_UNREACHABLE)$/.test(run.issueCode ?? ''))) {
        run.status = 'Waiting for testnet';
        this.traceInference(run, 'Waiting', description, { code: run.issueCode });
        this.report('inference', 'waiting', description, run.issueCode);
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
      run.lastCheckFinished = Date.now();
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
    if (claim.inference) return this.reconcileMiner(run, claim);
    const refillAfter = claim.grantConfirmedAt ?? claim.condition?.after;
    if (run.options.repeatSigned && this.runs.live.active && Number.isFinite(refillAfter) &&
        Number.isFinite(claim.minimumRefillSpend) && refillSpend(claim, refillAfter, [], claim.minimumRefillSpend)) {
      const message = 'The wallet has a finalized miner payment that meets the refill spend minimum. Waiting for the faucet.';
      run.status = 'Waiting for faucet refill';
      run.issue = message;
      run.issueCode = null;
      this.report('inference', 'waiting', message);
      this.schedule('inference', RETRY_PENDING);
      return;
    }
    run.openingFeeQuote = null;
    if (route === 'direct' && !manual && this.testnetRuntime?.state.status === 'update_required') {
      const runtime = await this.testnetRuntime.check();
      if (runtime.status === 'update_required') {
        const message = `FLOP Testnet runtime ${runtime.spec} requires a newer compatible SDK. Inference will recheck automatically.`;
        run.status = 'Runtime update required';
        run.issue = message;
        run.issueCode = 'RUNTIME_INCOMPATIBLE';
        this.report('inference', 'waiting', message, run.issueCode);
        this.schedule('inference', Math.max(1000, runtime.nextCheck - Date.now()));
        return;
      }
      if (!run.active) return;
    }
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
    if (run.options.selection === 'auto') {
      if (await this.tryMiners(run, claim) || !run.active) return;
    } else {
      const settings = this.db.live.inference;
      if (run.options.useWalletBalance && settings.directoryMiner) await this.miners.refresh();
      if (!run.active) return;
      const entry = this.miners.entries.find(miner => miner.miner === settings.miner && miner.endpoint === settings.endpoint && miner.model === settings.model);
      const cost = run.options.useWalletBalance ? null : run.options.cost;
      const miner = entry ?? settings;
      const offer = await this.infer(run, claim, miner, cost, 'offer');
      if (offer === true || !run.active) return;
      if (run.options.openingPolicy.signedOffersOnly) {
        if (offer === 'no offer') return this.waitForSignedOffer(run);
        if (offer === 'fee limit') return this.waitForOpeningFee(run);
        return this.waitForInferenceFunds(run);
      }
      if (!run.options.useWalletBalance && entry?.minimum > run.options.cost) {
        throw new TestnetError('MINER_CAP_TOO_LOW', 'The selected miner’s force-open minimum exceeds the manual session ceiling.');
      }
      if (entry?.forceOpen === false) return this.waitForSignedOffer(run);
      const force = await this.infer(run, claim, miner, cost);
      if (force === true || !run.active) return;
      if (force === 'fee limit' || offer === 'fee limit') return this.waitForOpeningFee(run);
    }
    this.waitForInferenceFunds(run);
  }

  waitForInferenceFunds(run) {
    if (!this.runs.live.active && !run.options.singleSession && !run.options.repeatSigned) {
      this.stopWorkflow('inference', 'Balance too low');
      return;
    }
    run.status = 'Waiting for funds';
    this.schedule('inference', RETRY_PENDING);
  }

  waitForSignedOffer(run, lastFailure) {
    const recent = run.offerRejections?.at(-1);
    if (recent?.at >= run.lastCheckStarted) lastFailure ??= `${recent.miner} · ${recent.message}`;
    const detail = 'Waiting for a valid signed miner offer within the escrow budget.' +
      (lastFailure ? ' Last miner check: ' + lastFailure : '');
    this.waitForOpening(run, 'Waiting for a signed offer', 'MINER_NO_SIGNED_OFFER', detail);
    return true;
  }

  waitForOpeningFee(run) {
    const ceiling = run.options.openingPolicy.openingFeeCeiling;
    const quote = run.openingFeeQuote;
    const detail = ceiling == null ? 'The FLOP SDK flagged a high fee multiplier. Waiting for a lower quote.'
      : quote ? `The opening fee quote for ${quote.miner} is ${quote.fee} test FLOP. Your ceiling is ${ceiling} test FLOP.`
      : `The estimated opening fee exceeds your ${ceiling} test FLOP ceiling. Waiting for a lower quote.`;
    this.waitForOpening(run, 'Waiting for lower fees', 'INFERENCE_OPENING_FEE_LIMIT', detail, RETRY_OPENING_FEE);
    return true;
  }

  waitForOpening(run, status, code, detail, delay = RETRY_STATUS_MAX) {
    run.status = status;
    run.issue = detail;
    run.issueCode = code;
    this.traceInference(run, status, detail, { code });
    this.report('inference', 'waiting', detail, code);
    if (run.options.manual) this.stopWorkflow('inference', 'Needs attention');
    else this.schedule('inference', delay);
  }

  async tryMiners(run, claim) {
    run.quotes = [];
    run.status = 'Checking wallet balance';
    const ceiling = run.options.useWalletBalance ? Infinity : run.options.cost;
    const balance = (run.options.useWalletBalance || run.options.repeatSigned) && this.upstream.readBalance
      ? BigInt(await this.upstream.readBalance(this.address).catch(error => {
        const detail = error instanceof TestnetError ? ' ' + error.message : '';
        throw new TestnetError('INFERENCE_RPC_UNREACHABLE', 'Could not read the finalized balance to choose a miner.' + detail);
      })) : null;
    if (!run.active) return true;
    if (run.options.repeatSigned && balance !== null && balance < flopRaw(ceiling)) {
      const detail = `Waiting for a finalized balance that can fund the next ${ceiling} FLOP signed session.`;
      run.issue = detail;
      run.issueCode = 'INFERENCE_FUNDS_LOW';
      this.report('inference', 'waiting', detail, run.issueCode);
      return false;
    }
    run.status = 'Finding a miner';
    await this.miners.refresh();
    if (!run.active) return true;
    const signedOnly = run.options.openingPolicy.signedOffersOnly;
    const maxEscrow = run.options.useWalletBalance ? balance : flopRaw(ceiling);
    let liveCandidates = [];
    if (maxEscrow != null && maxEscrow > 0n) {
      const { candidates, offers, unavailable, nextOffset } = await this.miners.signedCandidates(maxEscrow, this.address, run.discoveryOffset);
      if (!run.active) return true;
      liveCandidates = candidates;
      run.discovery = { offers, matched: candidates.length, unavailable };
      run.discoveryOffset = nextOffset;
    }
    const ranked = () => this.miners.candidateList(ceiling, claim.provenMiners, claim.preferredMiner, this.address);
    const shortlist = () => ranked().filter(entry => balance === null || flopRaw(entry.minimum) < balance);
    await Promise.all(shortlist().slice(0, 3).map(entry => this.miners.chainStatus(entry)));
    const entries = shortlist();
    const lowest = entries.reduce((cheapest, entry) => !cheapest || entry.minimum < cheapest.minimum ? entry : cheapest, null);
    const candidates = entries.slice(0, 3);
    const alternative = candidates.includes(lowest) ? entries[3] : lowest;
    if (alternative) candidates.push(alternative);
    // Rotate untried listings across checks while keeping the last paid miner preferred.
    const offerOnlyEntries = this.miners.candidateList(Infinity, claim.provenMiners, claim.preferredMiner, this.address, true);
    const eligibleOffers = run.options.singleSession || run.options.repeatSigned
      ? [...offerOnlyEntries.filter(entry => entry.minimum === null || entry.minimum <= ceiling),
        ...offerOnlyEntries.filter(entry => entry.minimum > ceiling)]
      : offerOnlyEntries;
    const liveStart = liveCandidates.length ? (run.liveOfferCursor ?? 0) % liveCandidates.length : 0;
    const live = [...liveCandidates.slice(liveStart), ...liveCandidates.slice(0, liveStart)].slice(0, 4);
    run.liveOfferCursor = liveStart + live.length;
    const alreadyListed = new Set([...live, ...candidates].map(entry => entry.miner));
    const unseen = eligibleOffers.filter(entry => !alreadyListed.has(entry.miner));
    if (signedOnly) unseen.sort((a, b) => Number(b.forceOpen === false) - Number(a.forceOpen === false));
    const next = unseen.length ? unseen[(run.offerCursor ?? 0) % unseen.length] : null;
    run.offerCursor = (run.offerCursor ?? 0) + 1;
    const liveMiners = new Set(live.map(entry => entry.miner));
    const fallback = candidates.filter(entry => !liveMiners.has(entry.miner));
    const rotated = next ? [next] : [];
    const ordered = signedOnly || live.length ? [...live, ...rotated, ...fallback] : [...fallback, ...rotated];
    const attempts = ordered.slice(0, 5).map(entry => ({ entry, via: 'offer' }));
    if (!signedOnly) attempts.push(...candidates.map(entry => ({ entry, via: 'force' })));
    let insufficient = !signedOnly && !entries.length && ranked().length > 0;
    let feeLimited = false;
    let lastFailure;
    const failedMiners = new Set();
    for (const { entry, via } of attempts) {
      if (!run.active) return true;
      if (failedMiners.has(entry.miner)) continue;
      const cost = run.options.useWalletBalance ? null : ceiling;
      if (!run.options.drain && run.reservedMicros + flopMicros(cost) > run.options.budgetMicros) {
        this.stopWorkflow('inference', 'Completed');
        return true;
      }
      try {
        const result = await this.infer(run, claim, entry, cost, via);
        if (result === true) return true;
        if (result === false) insufficient = true;
        if (result === 'fee limit') feeLimited = true;
      } catch (error) {
        if (run.options.singleSession && (error.refunded || error.code === 'MINER_OPEN_REJECTED')) throw error;
        const minerFailure = /^MINER_(UNREACHABLE|UNCALIBRATED|MODEL_UNVERIFIED|OPEN_REJECTED|PROOF_[A-Z]+|HTTP_\d+)$/.test(error.code ?? '');
        if (error.refunded && claim.inference) {
          delete claim.inference;
          this.balanceRevision++;
          this.report('receipt', 'done', 'Testnet confirmed the escrow refund.');
        } else if (claim.inference || !minerFailure) throw error;
        failedMiners.add(entry.miner);
        this.miners.failed(entry);
        if (/^MINER_(HTTP_|UNREACHABLE)/.test(error.code ?? '')) this.miners.unreachable(entry);
        if (claim.preferredMiner === entry.miner) delete claim.preferredMiner;
        const message = `${entry.label} · ${error.message}`;
        lastFailure = message;
        run.issue = message;
        run.issueCode = error.code;
        this.traceInference(run, 'Switching miner', message, { code: error.code, miner: entry.miner, minerLabel: entry.label });
        this.record('live', 'info', message);
        if (error.refunded && run.options.manual) throw new TestnetError('MINER_REFUNDED', 'The manual request was refunded. You can try again when ready.');
      }
    }
    if (feeLimited) return this.waitForOpeningFee(run);
    if (insufficient) {
      if (run.options.manual) throw new TestnetError('INFERENCE_FUNDS_LOW', 'The finalized wallet balance cannot cover the next available session and fees.');
      if (!entries.length) {
        run.issue = 'The finalized wallet balance cannot cover the lowest available miner minimum and fees.';
        run.issueCode = 'INFERENCE_FUNDS_LOW';
        this.traceInference(run, 'Waiting for funds', run.issue);
        this.report('inference', 'waiting', run.issue);
      }
      return false;
    }
    if (signedOnly) return this.waitForSignedOffer(run, lastFailure);
    const minimum = Math.min(...this.miners.entries.flatMap(entry => entry.minimum === null ? [] : [entry.minimum]));
    const message = lastFailure
      ? `No miner was ready. Last check on ${lastFailure}`
      : Number.isFinite(minimum) && minimum > ceiling
        ? `The lowest published miner minimum is ${minimum} test FLOP. Your session ceiling is ${ceiling}. Waiting for an eligible miner.`
      : run.options.useWalletBalance ? 'No listed miner with a published minimum is ready. The app will check again.'
        : 'No listed miner is available with a published minimum within this session ceiling.';
    run.issue = message;
    this.traceInference(run, 'Waiting for a miner', message, { code: run.issueCode ?? 'MINER_NONE_READY' });
    this.report('inference', 'waiting', message);
    if (run.options.manual) this.stopWorkflow('inference', 'Needs attention');
    else {
      run.status = 'Waiting for a miner';
      this.schedule('inference', RETRY_STATUS_MAX);
    }
    return true;
  }

  async reconcileMiner(run, claim) {
    const pending = claim.inference;
    const singleSession = pending.singleSession || run.options.singleSession;
    run.status = 'Checking miner settlement';
    const last = this.db.live.lastInference;
    if (!run.inferenceStartedAt && last?.channel === pending.intent.channelId && last.address === this.address) run.inferenceStartedAt = last.startedAt;
    let result;
    let detail = 'Waiting for the original channel’s finalized settlement or refund.';
    try {
      result = await this.upstream.readMinerSettlement(pending.intent, {
        active: () => run.active,
        readKey: () => this.signingKey(pending.intent.agent ?? this.address),
        recovery: pending.recovery,
        opening: pending.opening,
        nextBlock: pending.nextBlock,
        saveRecovery: recovery => {
          pending.recovery = recovery;
          pending.nextBlock = recovery.birth;
          this.save();
          const message = recovery.rejected ? 'The recovery call failed in a finalized block.' : 'Recovery transaction prepared for the original channel.';
          this.report('receipt', recovery.rejected ? 'waiting' : 'working', message);
          this.traceInference(run, 'Recovering escrow', message, { tx: recovery.tx });
        },
      });
    } catch (error) {
      detail += testnetRpcDisconnected(error) ? ' The connection to the FLOP Testnet RPC dropped.' : ' ' + error.message;
    }
    if (!result || result.waiting) {
      detail = result?.detail ?? detail;
      if (result?.nextBlock && pending.nextBlock !== result.nextBlock) {
        pending.nextBlock = result.nextBlock;
        this.save();
      }
      run.issue = detail;
      this.report('inference', 'waiting', pending.verified ? 'Verified output saved.' : 'The original session has no verified output.');
      this.traceInference(run, 'Checking settlement', detail, { channel: pending.intent.channelId, miner: pending.intent.miner });
      this.report('receipt', 'waiting', detail);
      this.schedule('inference', result?.checkingHistory ? 5_000 : RETRY_PENDING);
      return;
    }
    const entry = this.miners.entries.find(miner => miner.miner === pending.intent.miner);
    const miner = entry ?? { miner: pending.intent.miner, model: pending.intent.model };
    if (result.refunded) {
      delete claim.inference;
      this.balanceRevision++;
      if (entry) this.miners.failed(entry);
      if (claim.preferredMiner === miner.miner) delete claim.preferredMiner;
      const message = 'Testnet confirmed the original channel’s escrow refund. Network transaction fees still apply.';
      this.report('receipt', 'done', message);
      this.traceInference(run, 'Refunded', message, { tx: result.tx });
      this.record('live', 'info', message, undefined, result.tx);
      if (run.options.selection === 'pinned' || singleSession) {
        throw new TestnetError('MINER_REFUNDED', 'The saved channel was refunded. Check the miner before spending again.');
      }
      this.schedule('inference', 0);
      return;
    }
    if (result.unopened) {
      this.clearFailedOpen(claim, pending.intent);
      this.record('live', 'info', 'The opening transaction expired without an on-chain channel.');
      if (singleSession) {
        throw new TestnetError('MINER_OPEN_EXPIRED', 'The single session ended without opening a channel.');
      }
      this.schedule('inference', 0);
      return;
    }
    this.finishMiner(run, claim, miner, result, !!pending.verified, singleSession);
  }

  async liveStep(run) {
    const claim = this.claim;
    // Respect actual faucet backoff. Recheck an older, locally inferred grant cooldown against current rules.
    if (claim.next > Date.now() && !claim.request?.signature && (claim.condition || !claim.grantConfirmedAt)) {
      const quota = claim.condition?.kind === 'quota';
      run.status = claim.condition?.code === 'faucet_busy' ? 'Waiting for faucet' : quota ? 'Waiting for quota' : 'Cooling down';
      run.issue = claim.condition?.message ?? 'Waiting for the faucet cooldown to end.';
      run.issueCode = claim.condition?.code ?? 'address_cooldown';
      if (!run.steps?.claim || claim.condition) this.report('claim', 'waiting', run.issue, run.issueCode);
      this.schedule('live', claim.next - Date.now());
      return;
    }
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
    if (Number.isFinite(availability.minimumRefillSpend) && claim.minimumRefillSpend !== availability.minimumRefillSpend) {
      claim.minimumRefillSpend = availability.minimumRefillSpend;
      this.save();
    }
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
    if (claim.condition?.kind === 'spend' && !claim.request?.signature &&
        (!(await this.checkSpendCondition(run, claim)) || !run.active)) return;
    if (!claim.request && claim.grantConfirmedAt && !availability.rolloverRequiresSpend && Number.isSafeInteger(availability.cooldown)) {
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
        !(claim.spendCheckedAfterGrant === claim.grantConfirmedAt && !Number.isFinite(claim.minimumRefillSpend)) &&
        !refillSpend(claim, claim.grantConfirmedAt, [], claim.minimumRefillSpend)) {
      claim.condition = { kind: 'spend', code: 'agent_spend_missing', after: claim.grantConfirmedAt,
        message: 'FLOP requires a finalized inference payment from this wallet before a refill.' };
      this.save();
      if (!(await this.checkSpendCondition(run, claim)) || !run.active) return;
    }
    if (!claim.request) {
      const nonce = String(Math.max(Date.now(), Number(claim.lastNonce ?? 0) + 1));
      claim.request = { address: this.address, nonce, grant: availability.grant, cooldown: availability.cooldown,
        asyncClaims: availability.asyncClaims === true, minimumRefillSpend: availability.minimumRefillSpend,
        rolloverRequiresSpend: availability.rolloverRequiresSpend === true };
      claim.lastNonce = nonce;
      this.save();
    }
    const request = claim.request;
    if (!request.signature && this.canSignLocally) {
      request.signature = signClaim(this.signingKey(request.address), challenge(request.address, request.nonce));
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
    const spendProof = refillSpend(claim, claim.grantConfirmedAt ?? 0, [], claim.minimumRefillSpend);
    this.save();
    run.lastClaimCheck = Date.now();
    const result = await this.upstream.submitClaim(request);
    if (result.tx) request.tx = result.tx;
    if (result.receipt) request.receipt = result.receipt;
    if ((result.stage === 'busy' || result.stage === 'unpaid') && !request.tx) {
      const wasBusy = claim.condition?.code === result.code;
      delete claim.request;
      claim.next = Date.now() + result.delay;
      claim.condition = { code: result.code, message: result.message };
      run.pendingChecks = 0;
      run.status = 'Waiting for faucet';
      run.issue = result.message;
      run.issueCode = result.code;
      this.report('claim', 'waiting', result.message, result.code);
      this.report('finality', 'waiting', 'The faucet confirmed the request was unpaid.', result.code);
      if (!wasBusy) this.record('live', 'info', result.message);
      else this.save();
      this.schedule('live', result.delay);
      return;
    }
    if (spendProof?.at > (claim.grantConfirmedAt ?? 0)) {
      claim.spendProofsChecked = [...new Set([...(claim.spendProofsChecked ?? []), spendProof.id])].slice(-24);
    }
    if (result.stage === 'finalized') {
      this.completeClaim(run, claim, request, result, 'Faucet finalized');
      return;
    }
    if (result.stage === 'pending' || result.stage === 'busy' || (resuming && (request.tx || result.stage !== 'condition'))) {
      run.issue = result.stage === 'pending' ? result.message : result.stage === 'busy'
        ? 'The faucet queue is full. The previously reported transaction is still saved for finality checks.'
        : result.message + ' The original signed claim is still saved.';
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
      const interval = request.receipt || result.code === 'faucet_busy' ? result.delay ?? RETRY_PENDING
        : run.pendingChecks >= FINALITY_CHECK_LIMIT ? RETRY_STATUS_MAX : RETRY_PENDING;
      this.schedule('live', Math.max(interval, result.delay ?? 0));
      return;
    }
    delete claim.request;
    run.issue = result.message;
    run.issueCode = result.code ?? null;
    if (result.stage === 'condition' || result.stage === 'cooldown') {
      const kind = result.kind ?? 'cooldown';
      const walletWindow = kind === 'quota' && /^(agent|address|ip)_/.test(result.code);
      const cooldownRemaining = !request.rolloverRequiresSpend && Number.isSafeInteger(request.cooldown) && claim.grantConfirmedAt
        ? Math.max(0, claim.grantConfirmedAt + request.cooldown - Date.now()) : 0;
      const delay = result.delay || (walletWindow ? 86_400_000 : Math.max(cooldownRemaining, RETRY_STATUS_MAX));
      const consumed = claim.spendProofsChecked ?? [];
      const after = claim.grantConfirmedAt ?? 0;
      const minimum = availability.minimumRefillSpend ?? request.minimumRefillSpend ?? claim.minimumRefillSpend;
      const retryPaid = kind === 'spend' && spendProof?.finalized === true && spendProof.at > after &&
        Number.isFinite(minimum) && spendProof.minerPaid >= minimum;
      let spendDelay = result.delay ?? 0;
      if (retryPaid) {
        // A confirmed miner payment can take time to become visible to the faucet.
        // Keep the same evidence and space out new claims using the faucet's delay.
        const previous = claim.refillIndexRetry?.id === spendProof.id ? claim.refillIndexRetry.failures : 0;
        const failures = Math.min(previous + 1, 5);
        claim.refillIndexRetry = { id: spendProof.id, failures };
        spendDelay = Math.max(spendDelay, Math.min(MAX_REFILL_INDEX_WAIT, SETTLEMENT_CHECK_INTERVAL * 2 ** (failures - 1)));
        run.issue = `Testnet finalized a ${spendProof.minerPaid} FLOP miner payment. Waiting to retry faucet eligibility.`;
      }
      claim.condition = { kind, code: result.code, message: run.issue,
        ...(kind === 'spend' ? { after: claim.grantConfirmedAt ?? (retryPaid ? spendProof.at - 1 : Date.now()),
          ignored: retryPaid ? consumed.filter(id => id !== spendProof.id) : consumed,
          notBefore: Date.now() + spendDelay } : {}) };
      if (kind !== 'spend') claim.next = Date.now() + delay;
      run.status = kind === 'spend' ? 'Waiting for qualifying spend' : kind === 'quota' ? 'Waiting for quota' : 'Cooling down';
      this.report('claim', 'waiting', run.issue, result.code);
      this.record('live', 'info', run.issue);
      this.schedule('live', kind === 'spend' ? Math.max(delay, spendDelay, SETTLEMENT_CHECK_INTERVAL) : delay);
    } else {
      this.report('claim', 'failed', result.message, result.code);
      this.record('live', 'error', result.message);
      this.stopWorkflow('live', 'Needs attention');
    }
  }

  async checkSpendCondition(run, claim) {
    const condition = claim.condition;
    const ignored = condition.ignored ?? [];
    let proof = refillSpend(claim, condition.after, ignored, claim.minimumRefillSpend);
    run.status = 'Waiting for qualifying spend';
    let detail = condition.message;
    if (condition.notBefore > Date.now()) {
      run.issue = detail;
      run.issueCode = condition.code;
      this.report('claim', 'waiting', detail, condition.code);
      this.schedule('live', condition.notBefore - Date.now());
      return false;
    }
    if (!proof) {
      try {
        const payments = await this.upstream.readPaidInference?.(this.address, condition.after, ignored);
        if (payments?.length) {
          this.rememberRefillPayments(claim, payments);
          this.save();
        }
      } catch (error) {
        detail += ' ' + error.message;
      }
      proof = refillSpend(claim, condition.after, ignored, claim.minimumRefillSpend);
    }
    if (!run.active) return false;
    if (!proof) {
      run.issue = detail;
      run.issueCode = condition.code;
      this.report('claim', 'waiting', detail, condition.code);
      this.schedule('live', SETTLEMENT_CHECK_INTERVAL);
      return false;
    }
    if (claim.grantConfirmedAt) claim.spendCheckedAfterGrant = claim.grantConfirmedAt;
    delete claim.condition;
    this.record('live', 'info', 'Found a finalized inference payment. Checking faucet eligibility.');
    return true;
  }

  rememberRefillPayments(claim, payments) {
    const byId = new Map((claim.refillPayments ?? []).map(payment => [payment.id, payment]));
    for (const payment of payments) {
      if (payment.at > (claim.grantConfirmedAt ?? 0)) byId.set(payment.id, payment);
    }
    claim.refillPayments = [...byId.values()];
  }

  clearFailedOpen(claim, intent) {
    if (claim.inference?.intent.channelId !== intent.channelId) return;
    const { grantBeforeOpen } = claim.inference;
    if (grantBeforeOpen !== undefined && claim.grantRemaining === Math.max(0, grantBeforeOpen - Number(intent.escrow) / 1e18)) {
      claim.grantRemaining = grantBeforeOpen;
    }
    delete claim.inference;
    this.balanceRevision++;
    this.save();
  }

  async infer(run, claim, miner, cost, via = 'force') {
    const { prompt } = run.options;
    const minerLabel = miner.label ?? new URL(miner.endpoint).hostname;
    run.status = 'Verifying miner and running inference';
    this.traceInference(run, 'Checking readiness', `Checking ${minerLabel} and the finalized wallet balance.`, {
      model: miner.model, miner: miner.miner, minerLabel, cost, channel: null, tx: undefined, spent: undefined, output: null, code: null,
    });
    this.report('inference', 'working', `Checking ${minerLabel} and the on-chain testnet balance.`);
    const key = this.signingKey();
    const onOfferRejected = (candidate, rejection) => {
      const nonce = candidate.sessionOffer?.offer.nonce;
      const entry = { miner: candidate.label ?? minerLabel, nonce: nonce == null ? undefined : String(nonce),
        code: rejection.code, message: rejection.message, at: Date.now() };
      run.offerRejections = [...(run.offerRejections ?? []), entry].slice(-16);
    };
    const result = await this.upstream.runInference(miner, key, {
      cost, prompt, via, index: run.sessions, useWalletBalance: run.options.useWalletBalance,
      onOfferRejected,
      singleSession: run.options.singleSession,
      openingFeeCeiling: run.options.openingPolicy.openingFeeCeiling,
      waitForFunds: run.options.selection === 'auto' || !run.options.manual,
      checkEndpoint: miner.operator ? this.upstream.checkPublicMinerHost : undefined,
      onReachable: miner.operator ? () => this.miners.reachable(miner) : undefined,
      active: () => run.active,
      onQuote: quote => {
        run.quotes = [...(run.quotes ?? []).filter(previous => previous.route !== quote.route || previous.miner !== minerLabel),
          { ...quote, miner: minerLabel }].slice(-8);
      },
      prepare: async (intent, block, opening) => {
        if (!run.active) throw new Error('The runner stopped before escrow was submitted.');
        const grantBeforeOpen = claim.grantRemaining ?? 0;
        claim.inference = { intent, nextBlock: block, opening, grantBeforeOpen,
          ...(run.options.singleSession ? { singleSession: true } : {}) };
        const escrow = intent.escrow == null ? cost : Number(intent.escrow) / 1e18;
        claim.grantRemaining = Math.max(0, (claim.grantRemaining ?? 0) - escrow);
        run.reservedMicros += Math.ceil(escrow * MICROS_PER_FLOP);
        this.save();
        this.traceInference(run, 'Submitting', intent.route === 'offer'
          ? 'Signed offer saved. Waiting for the opening transaction to finalize.'
          : 'Escrow intent saved. Waiting for the miner to accept the channel.', { channel: intent.channelId, cost: escrow });
        this.report('inference', 'working', 'Opened the durable request. Waiting for verified output.');
      },
      openRejected: async intent => {
        this.clearFailedOpen(claim, intent);
        run.reservedMicros -= Math.ceil(Number(intent.escrow) / 1e18 * MICROS_PER_FLOP);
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
    if (via === 'offer' && result?.rejection && !result.reported) onOfferRejected(miner, result.rejection);
    if (result?.noOffer) return 'no offer';
    if (result?.feeLimited) {
      if (result.rejection?.openingFee) run.openingFeeQuote = { miner: minerLabel, fee: result.rejection.openingFee };
      return 'fee limit';
    }
    if (result?.needsFunds) {
      run.issueCode = 'INFERENCE_FUNDS_LOW';
      const message = 'The finalized wallet balance cannot cover the next session and opening fee.' +
        (this.runs.live.active ? ' Waiting for funds.' : ' Add test FLOP before starting again.');
      run.issue = message;
      this.traceInference(run, 'Waiting for funds', message);
      this.report('inference', 'waiting', message);
      return false;
    }
    if (!result) {
      this.traceInference(run, 'Stopped', 'Runner stopped before the inference request was submitted.');
      return true;
    }
    this.finishMiner(run, claim, miner, result, true);
    return true;
  }

  finishMiner(run, claim, miner, result, verified, singleSession = run.options.singleSession) {
    delete claim.inference;
    run.issue = null;
    run.issueCode = null;
    if (verified) run.sessions++;
    if ((result.minerPaid ?? result.spent) > 0) {
      claim.paidInference = { id: result.channel ?? result.tx, at: result.settledAt ?? Date.now(),
        ...(result.minerPaid === undefined ? {} : { minerPaid: result.minerPaid, minerPaidRaw: result.minerPaidRaw, finalized: true }) };
      this.rememberRefillPayments(claim, [claim.paidInference]);
      if (verified) {
        claim.provenMiners ??= {};
        claim.provenMiners[miner.miner] = { at: claim.paidInference.at, tx: result.tx };
        claim.preferredMiner = miner.miner;
        claim.lastPaidMiner = { miner: miner.miner, label: miner.label ?? miner.model, at: claim.paidInference.at, tx: result.tx,
          spent: result.spent, minerPaid: result.minerPaid };
      }
      if (claim.condition?.kind === 'spend' || (claim.grantConfirmedAt && !claim.condition)) this.schedule('live', 0);
    }
    this.balanceRevision++;
    this.report('receipt', 'done', 'Wallet-funded inference settled.');
    this.traceInference(run, 'Settled', 'Testnet confirmed the wallet-funded inference settlement.', {
      code: null, spent: result.spent, minerPaid: result.minerPaid, tx: result.tx,
      ...(typeof result.output === 'string' ? { output: result.output.slice(0, 8192) } : {}),
    }, false);
    this.record('live', 'success', verified ? `${miner.label ?? miner.model} settled ${result.spent} test FLOP.`
      : 'Recovered finalized miner payment. Verified output was unavailable.', s => {
      if (verified) s.inferences++;
      s.spent += result.spent;
    }, result.tx);
    if ((run.options.manual || singleSession) && run.active) this.stopWorkflow('inference', 'Completed');
    else {
      run.inferenceStartedAt = null;
      this.schedule('inference', 5000);
    }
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
      credential = await this.gateway.enroll(this.address, this.signingKey(), () => run.active);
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
