import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import test from 'node:test';
import { Automation } from './automation.mjs';
import { createDashboard } from './server.mjs';
import { burnerAddress, challenge, CLAIM_PATH, GENESIS, preflight, signClaim, submitClaim, TestnetError, validateMobileSignature } from './testnet.mjs';
import { importWallet } from './local-wallet.mjs';
import { createGateway, GATEWAY } from './gateway.mjs';
import { readPaidInference } from './claim-conditions.mjs';

const TX = '0x' + 'a'.repeat(64);
const makeKey = () => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });

function fixture(t, upstream, gateway) {
  const directory = mkdtempSync(join(tmpdir(), 'flop-console-test-'));
  const runner = new Automation(directory, upstream, gateway);
  t.after(() => {
    runner.stop('live');
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory, runner };
}

test('asynchronous faucet claims keep the receipt across a restart and poll without another POST', async t => {
  const receipt = '0x' + 'e'.repeat(32);
  const seen = [];
  const upstream = {
    preflight: async () => ({ grant: 1, asyncClaims: true }),
    submitClaim: request => submitClaim(request, async (url, options) => {
      seen.push(options.method);
      if (options.method === 'POST') {
        assert.equal(url.endsWith(CLAIM_PATH), true);
        assert.equal(JSON.parse(options.body).async, true);
        return Response.json({ success: false, status: 'pending', receipt },
          { status: 202, headers: { 'Retry-After': '3' } });
      }
      assert.equal(url.endsWith(CLAIM_PATH + '/status'), true);
      assert.equal(options.headers.Authorization, 'Bearer ' + receipt);
      assert.equal(options.body, undefined);
      return Response.json({ success: true, status: 'finalized', amount: 1, txHash: TX });
    }),
  };
  const { directory, runner } = fixture(t, upstream);
  runner.createBurner();
  runner.startWorkflows('claims');
  await until(() => runner.view('live').claimRun.issueCode === 'FAUCET_RECEIPT_PENDING');
  assert.ok(!JSON.stringify(runner.view('live')).includes(receipt));
  runner.stop('live');
  const restored = new Automation(directory, upstream);
  t.after(() => restored.stop('live'));
  restored.startWorkflows('claims');
  await until(() => restored.view('live').total.received === 1);
  assert.deepEqual(seen, ['POST', 'GET']);
});

async function until(predicate) {
  for (let i = 0; i < 200; i++) {
    const result = predicate();
    if (result) return result;
    await pause(10);
  }
  assert.fail('Condition was not reached');
}

test('mobile signature gates faucet submission and the same request survives a restart', async t => {
  const calls = [];
  const upstream = {
    preflight: async () => ({ grant: 10 }),
    submitClaim: async request => {
      calls.push({ address: request.address, nonce: request.nonce, signature: request.signature });
      return calls.length === 1
        ? { stage: 'pending', tx: TX, message: 'Pending' }
        : { stage: 'finalized', tx: TX, grant: 10 };
    },
  };
  const { directory, runner } = fixture(t, upstream);
  const key = makeKey();
  runner.wallet(burnerAddress(key));
  runner.start('live');
  const approval = await until(() => runner.view('live').approval);
  assert.equal(calls.length, 0);
  await assert.rejects(runner.approve({ ...approval, signature: signClaim(makeKey(), approval.message) }), /does not match/);
  await runner.approve({ ...approval, signature: signClaim(key, approval.message) });
  await until(() => calls.length && runner.view('live').due);
  assert.equal(runner.view('live').total.claims, 0);
  assert.equal(runner.view('live').tx, TX);
  runner.stop('live');

  const restored = new Automation(directory, upstream);
  t.after(() => restored.stop('live'));
  restored.start('live');
  await until(() => restored.view('live').status === 'Cooling down');
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(restored.view('live').total.received, 10);
});

test('stop lets an in-flight request finish without queuing a second claim', async t => {
  let finish;
  const { runner } = fixture(t, {
    preflight: async () => ({ grant: 10 }),
    submitClaim: () => new Promise(resolve => { finish = resolve; }),
  });
  runner.createBurner();
  runner.start('live');
  await until(() => finish);
  runner.stop('live');
  assert.equal(runner.view('live').status, 'Stopping');
  finish({ stage: 'finalized', tx: TX, grant: 10 });
  await until(() => runner.view('live').status === 'Stopped');
  assert.equal(runner.view('live').due, null);
  assert.equal(runner.view('live').total.claims, 1);
});

test('uncertain wallet-funded inference records the channel and blocks repeat spending', async t => {
  let funded = false;
  const { runner } = fixture(t, {
    preflight: async () => ({ grant: 10 }),
    submitClaim: async () => {
      funded = true;
      return { stage: 'finalized', tx: TX, grant: 10 };
    },
    runInference: async (_, _key, { prepare }) => {
      if (!funded) return { needsFunds: true };
      await prepare({ channelId: TX, sessionSeed: 'private recovery data' });
      throw new Error('Settlement could not be confirmed.');
    },
  });
  runner.createBurner();
  runner.configureInference({ miner: burnerAddress(makeKey()), endpoint: 'https://example.org', model: 'mining/model' });
  runner.start('live', { infer: true, cost: 1 });
  await until(() => runner.view('live').inferenceRun.status === 'Needs attention');
  const state = runner.view('live');
  assert.equal(state.inferenceHold, TX);
  assert.equal(state.total.claims, 1);
  assert.equal(state.claimRun.active, true);
  assert.equal(state.total.inferences, 0);
  assert.doesNotMatch(JSON.stringify(state), /private recovery data/);
  assert.throws(() => runner.start('live', { infer: true }), /needs reconciliation/);
});

test('Console automation uses an existing burner balance even if a gateway route is supplied', async t => {
  let sessions = 0;
  const { runner } = fixture(t, {
    preflight: async () => assert.fail('The burner already has funds'),
    runInference: async (_, _key, { cost, waitForFunds, prepare, useWalletBalance }) => {
      assert.equal(cost, null);
      assert.equal(useWalletBalance, true);
      assert.equal(waitForFunds, true);
      if (sessions++ >= 2) return { needsFunds: true };
      await prepare({ channelId: TX, escrow: '970000000000000000' });
      return { spent: 0.05, tx: TX };
    },
  });
  runner.createBurner();
  const port = 18795;
  const { server, desktopUrl } = createDashboard({ automation: runner, port });
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const desktop = new URL(desktopUrl);
  const token = new URLSearchParams(desktop.hash.slice(1)).get('access');
  const start = () => fetch(desktop.origin + '/api/start', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, Origin: desktop.origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 'inference', options: { route: 'gateway', cost: 0.01 } }),
  });
  assert.equal(runner.view('live').active, false);
  runner.configureInference({ miner: burnerAddress(makeKey()), endpoint: 'https://example.org', model: 'mining/model' });
  assert.equal((await start()).status, 200);
  await until(() => !runner.view('live').busy && runner.view('live').total.inferences === 1);
  const state = runner.view('live');
  assert.equal(state.options.route, 'direct');
  assert.equal(state.stats.spent, 0.05);
  assert.equal(state.stats.gatewaySpent, 0);
  assert.equal(state.stats.claims, 0);
  assert.equal(state.latestInference.mode, 'Automatic');
  assert.equal(state.latestInference.cost, 0.97);
  await runner.step('inference');
  assert.equal(runner.view('live').stats.spent, 0.1);
  await runner.step('inference');
  assert.equal(runner.view('live').inferenceRun.status, 'Balance too low');
  assert.equal(runner.view('live').inferenceRun.active, false);
});

test('an unsupported runtime pauses signed inference while claims stay enabled', async t => {
  const { runner } = fixture(t, {
    preflight: async () => ({ wait: 60_000, message: 'Waiting for faucet.' }),
    runInference: async () => assert.fail('An unsupported runtime must not submit inference'),
  });
  const state = { status: 'update_required', spec: 1014043, nextCheck: Date.now() + 60_000 };
  runner.testnetRuntime = { state, check: async () => state };
  runner.createBurner();
  runner.startWorkflows('both', { route: 'direct', drain: true, useWalletBalance: true });
  await until(() => runner.view('live').inferenceRun.status === 'Runtime update required');
  const run = runner.view('live');
  assert.equal(run.inferenceRun.active, true);
  assert.equal(run.claimRun.active, true);
  assert.equal(run.inferenceRun.issueCode, 'RUNTIME_INCOMPATIBLE');
});

test('automatic inference records repeated balance retries without refreshing miners or flooding activity', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const { runner } = fixture(t, {
    readBalance: async () => {
      throw new TestnetError('TIMEOUT', 'Finalized account RPC (chain_getFinalizedHead) timed out.');
    },
    runInference: async () => assert.fail('Inference requires a verified balance'),
  });
  t.mock.method(runner.miners, 'refresh', async () => assert.fail('The wallet balance must be checked first'));
  runner.createBurner();
  runner.startWorkflows('inference', { route: 'direct', drain: true, useWalletBalance: true });
  t.mock.timers.tick(1);
  await new Promise(setImmediate);
  const first = runner.view('live').inferenceRun;
  assert.equal(first.checks, 1);
  assert.equal(first.status, 'Waiting for testnet');
  assert.match(first.issue, /chain_getFinalizedHead/);
  t.mock.timers.tick(first.due - Date.now());
  await new Promise(setImmediate);
  const second = runner.view('live');
  assert.equal(second.inferenceRun.checks, 2);
  assert.ok(second.inferenceRun.lastCheckFinished > first.lastCheckFinished);
  assert.ok(second.inferenceRun.due > first.due);
  assert.equal(second.latestInference.cost, null);
  assert.equal(second.events.filter(event => event.level === 'error').length, 1);
});

test('a spend refusal pauses new claims until direct inference settles, then claims can resume', async t => {
  let submissions = 0;
  let settle;
  let checks = 0;
  const { runner } = fixture(t, {
    preflight: async () => ({ grant: 1 }),
    submitClaim: async () => ++submissions === 1 ? {
      stage: 'condition', kind: 'spend', code: 'agent_spend_missing', message: 'Waiting for a finalized spend.',
    } : { stage: 'finalized', tx: TX, grant: 10 },
    readPaidInference: async () => { checks++; return null; },
    runInference: async (_, _key, { prepare }) => {
      await prepare({ channelId: TX });
      await new Promise(resolve => { settle = resolve; });
      return { spent: 0.05, tx: TX };
    },
  });
  runner.createBurner();
  runner.claim.grantConfirmedAt = Date.now() - 1000;
  runner.configureInference({ miner: burnerAddress(makeKey()), endpoint: 'https://example.org', model: 'mining/model' });
  runner.startWorkflows('claims');
  await until(() => runner.view('live').claimRun.status === 'Waiting for qualifying spend');
  await runner.step('live');
  assert.equal(checks, 1);
  assert.equal(submissions, 1);
  runner.startWorkflows('both', { route: 'direct', drain: true });
  await until(() => settle);
  runner.stopWorkflow('inference');
  assert.equal(runner.view('live').claimRun.active, true);
  assert.equal(runner.view('live').inferenceRun.status, 'Stopping');
  settle();
  await until(() => runner.view('live').stats.claims === 1);
  assert.equal(submissions, 2);
  assert.equal(runner.view('live').inferenceRun.status, 'Stopped');
});

test('the faucet can recheck the same qualifying finalized payment after an indexing delay', async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const submitted = [];
  const { runner } = fixture(t, {
    preflight: async () => ({ grant: 10, minimumRefillSpend: 0.425, rolloverRequiresSpend: true }),
    submitClaim: async claim => {
      submitted.push(claim.nonce);
      return submitted.length === 1
        ? { stage: 'condition', kind: 'spend', code: 'agent_spend_missing', delay: 400_000, message: 'The indexer has not seen the payment.' }
        : { stage: 'finalized', tx: TX, grant: 10 };
    },
    readPaidInference: async () => { throw new Error('The local finalized payment already proves the amount.'); },
  });
  runner.createBurner();
  runner.claim.grantConfirmedAt = now - 120_000;
  runner.claim.paidInference = { id: TX, at: now - 60_000, minerPaid: 0.51, finalized: true };
  runner.startWorkflows('claims');
  t.mock.timers.tick(1);
  await new Promise(setImmediate);
  assert.equal(submitted.length, 1);
  assert.equal(runner.claim.condition.ignored.includes(TX), false);
  assert.match(runner.view('live').claimRun.issue, /finalized a 0.51 FLOP miner payment/);
  const wait = runner.view('live').claimRun.due - Date.now();
  assert.equal(wait, 400_000);
  t.mock.timers.tick(wait - 1);
  await new Promise(setImmediate);
  assert.equal(submitted.length, 1);
  t.mock.timers.tick(1);
  await new Promise(setImmediate);
  assert.equal(runner.view('live').stats.claims, 1);
  assert.equal(submitted.length, 2);
  assert.notEqual(submitted[0], submitted[1]);
});

test('a legacy grant timer does not delay a refill after cumulative finalized miner payments', async t => {
  const submitted = [];
  const now = Date.now();
  const earlier = { id: '0x' + '1'.repeat(64), at: now - 4_000, minerPaidRaw: '255000000000000000', finalized: true };
  const latest = { id: TX, at: now - 2_000, minerPaidRaw: '170000000000000000', finalized: true };
  const { runner } = fixture(t, {
    preflight: async () => ({ grant: 1, cooldown: 86_400_000, minimumRefillSpend: 0.425, rolloverRequiresSpend: true }),
    readPaidInference: async () => [latest, earlier],
    submitClaim: async request => {
      submitted.push(request);
      return { stage: 'finalized', tx: TX, grant: 10, cooldown: 86_400_000, confirmedAt: now };
    },
  });
  runner.createBurner();
  Object.assign(runner.claim, { grantConfirmedAt: now - 10_000, next: now + 86_000_000, paidInference: latest });
  runner.startWorkflows('claims');
  await until(() => runner.view('live').stats.received === 10);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].rolloverRequiresSpend, true);
  assert.equal(runner.claim.next, now);
  assert.deepEqual(runner.claim.refillPayments, []);
});

test('a quota refusal keeps its retry time after restarting the dashboard', async t => {
  let posts = 0;
  const upstream = {
    preflight: async () => ({ grant: 1 }),
    submitClaim: async () => {
      posts++;
      return { stage: 'condition', kind: 'quota', code: 'agent_daily_cap', delay: 60_000, message: 'Waiting for quota.' };
    },
  };
  const { runner, directory } = fixture(t, upstream);
  runner.createBurner();
  runner.startWorkflows('claims');
  await until(() => runner.view('live').claimRun.status === 'Waiting for quota');
  const deadline = runner.claim.next;
  runner.stop('live');
  const reopened = new Automation(directory, upstream);
  t.after(() => reopened.stop('live'));
  reopened.startWorkflows('claims');
  await until(() => reopened.view('live').claimRun.status === 'Waiting for quota');
  assert.equal(reopened.claim.next, deadline);
  assert.equal(posts, 1);
});

test('faucet conditions are definitive even on conflict, and indexed payments must match the wallet', async () => {
  const result = await submitClaim({}, async () => Response.json({ reason: 'agent_spend_missing' }, { status: 409 }));
  assert.equal(result.stage, 'condition');
  assert.equal(result.kind, 'spend');
  const wallet = burnerAddress(makeKey());
  const miner = burnerAddress(makeKey());
  const at = Date.now() - 1000;
  const paid = { channelId: TX, agentAddress: wallet, miner, paymentStatus: 'PAID', status: 'Settled',
    observationHead: 'finalized', minerPaid: '425000000000000000', settlement: { event: 'computeChannel.Settled', timestamp: at } };
  const fetcher = async () => Response.json({ items: [
    { ...paid, channelId: '0x' + 'f'.repeat(64), agentAddress: burnerAddress(makeKey()) },
    { ...paid, channelId: '0x' + 'b'.repeat(64), paymentStatus: 'REFUNDED' },
    { ...paid, channelId: '0x' + 'c'.repeat(64), observationHead: 'best' },
    { ...paid, channelId: '0x' + 'd'.repeat(64), miner: wallet }, paid,
  ] });
  assert.deepEqual(await readPaidInference(wallet, at - 1, [], fetcher), [
    { id: TX, at, minerPaidRaw: '425000000000000000', finalized: true },
  ]);
  assert.deepEqual(await readPaidInference(wallet, at, [], fetcher), []);
  assert.deepEqual(await readPaidInference(wallet, at - 1, [TX], fetcher), []);
});

test('a manual direct request shows verified output before counting the wallet settlement', async t => {
  let settle;
  const { runner } = fixture(t, {
    preflight: async () => assert.fail('Manual inference must skip the faucet'),
    runInference: async (_, _key, { cost, prompt, prepare, verify }) => {
      assert.equal(cost, 0.1);
      assert.equal(prompt, 'What is a checksum?');
      await prepare({ channelId: TX });
      await verify({}, {}, 'A short verified reply.');
      await new Promise(resolve => { settle = resolve; });
      return { spent: 0.05, tx: TX, output: 'A short verified reply.' };
    },
  });
  runner.createBurner();
  runner.configureInference({ miner: burnerAddress(makeKey()), endpoint: 'https://example.org', model: 'mining/model' });
  runner.manualInference({ route: 'direct', cost: '0.1', prompt: 'What is a checksum?' });
  await until(() => settle);
  assert.equal(runner.view('live').latestInference.output, 'A short verified reply.');
  assert.equal(runner.view('live').latestInference.phase, 'Checking settlement');
  assert.equal(runner.view('live').total.inferences, 0);
  settle();
  await until(() => runner.view('live').status === 'Completed');
  assert.equal(runner.view('live').latestInference.phase, 'Settled');
  assert.equal(runner.view('live').latestInference.tx, TX);
  assert.equal(runner.view('live').total.spent, 0.05);
});

test('a phone link pairs once, controls the runner, and cannot access laptop settings', async t => {
  const { runner } = fixture(t, { preflight: async () => ({ grant: 10 }) });
  runner.wallet(burnerAddress(makeKey()));
  const port = 18796;
  const mobileOrigin = 'https://laptop.example.ts.net:8443';
  const { server, desktopUrl } = createDashboard({ automation: runner, port, mobileOrigin });
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const desktop = new URL(desktopUrl);
  const token = new URLSearchParams(desktop.hash.slice(1)).get('access');
  const request = (path, { auth = '', origin = desktop.origin, body } = {}) => fetch(desktop.origin + '/api/' + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + auth, Origin: origin, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  assert.equal((await request('state')).status, 401);
  const { url, qr } = await (await request('phone', { auth: token, body: {} })).json();
  assert.match(qr, /^data:image\/png;base64,/);
  const code = new URLSearchParams(new URL(url).hash.slice(1)).get('pair');
  const response = await request('pair', { origin: mobileOrigin, body: { code } });
  assert.equal(response.status, 200);
  const phoneToken = (await response.json()).token;
  assert.equal((await request('pair', { origin: mobileOrigin, body: { code } })).status, 403);
  assert.equal((await request('burner', { auth: phoneToken, origin: mobileOrigin, body: {} })).status, 403);
  assert.equal((await request('backup', { auth: phoneToken, origin: mobileOrigin, body: {} })).status, 403);
  assert.equal((await request('export-wallet', { auth: phoneToken, origin: mobileOrigin, body: {} })).status, 403);
  assert.equal((await request('gateway', { auth: phoneToken, origin: mobileOrigin, body: {} })).status, 403);
  assert.equal((await request('restore-preview', { auth: phoneToken, origin: mobileOrigin, body: {} })).status, 403);
  for (const path of ['import-wallet', 'select-wallet', 'unlock-wallet', 'lock-wallet', 'inference-opening-policy']) {
    assert.equal((await request(path, { auth: phoneToken, origin: mobileOrigin, body: {} })).status, 403);
  }
  assert.equal((await (await request('state?accounts=1', { auth: phoneToken, origin: mobileOrigin })).json()).accounts, undefined);
  assert.equal((await request('start', { auth: phoneToken, origin: 'https://other.example', body: { mode: 'demo' } })).status, 403);
  assert.equal((await request('start', { auth: phoneToken, origin: mobileOrigin, body: {} })).status, 200);
  assert.equal((await request('stop', { auth: phoneToken, origin: mobileOrigin, body: {} })).status, 200);
  await request('forget-phones', { auth: token, body: {} });
  assert.equal((await request('state', { auth: phoneToken, origin: mobileOrigin })).status, 401);
});

test('wallet backups restore the same burner and live recovery data without replacing an existing wallet', async t => {
  const original = fixture(t).runner;
  original.createBurner();
  original.claim.request = { address: original.address, nonce: '123', signature: 'fixture' };
  original.db.live.total.received = 10;
  original.save();
  const passphrase = 'a local test backup password';
  const backup = await original.backupWallet(passphrase);
  assert.doesNotMatch(JSON.stringify(backup), /PRIVATE KEY|fixture/);
  const target = fixture(t).runner;
  const file = JSON.stringify(backup);
  await assert.rejects(target.restoreWallet(file, 'wrong backup password'), /incorrect or.*damaged/);
  const tampered = JSON.stringify({ ...backup, ciphertext: (backup.ciphertext[0] === 'A' ? 'B' : 'A') + backup.ciphertext.slice(1) });
  await assert.rejects(target.restoreWallet(tampered, passphrase), /incorrect or.*damaged/);
  assert.deepEqual(await target.restoreWallet(file, passphrase), { address: original.address });
  assert.equal(target.hasBurner(), false);
  await target.restoreWallet(file, passphrase, original.address);
  const reopened = new Automation(target.directory);
  assert.equal(reopened.address, original.address);
  assert.equal(reopened.claim.request.nonce, '123');
  assert.equal(reopened.view('live').total.received, 10);
  await assert.rejects(target.restoreWallet(file, passphrase, original.address), /already has a live wallet/);
});

test('Android SubWallet batch import signs claims and inference, and keeps burner recovery separate', async t => {
  const [{ Keyring }, { cryptoWaitReady, jsonEncrypt, mnemonicGenerate }] = await Promise.all([
    import('@polkadot/keyring'), import('@polkadot/util-crypto'),
  ]);
  await cryptoWaitReady();
  const ring = new Keyring({ type: 'sr25519', ss58Format: 42 });
  const phrase = mnemonicGenerate();
  const imported = ring.addFromMnemonic(phrase);
  const sourcePassword = 'subwallet export password';
  const password = 'the console master password';
  const entry = imported.toJson(sourcePassword);
  const file = JSON.stringify({
    ...jsonEncrypt(Buffer.from(JSON.stringify([entry])), ['batch-pkcs8'], sourcePassword),
    accounts: [{ address: entry.address, meta: {} }],
  });
  const fromPhrase = await importWallet({ address: imported.address, phrase });
  assert.equal(fromPhrase.address, imported.address);
  fromPhrase.lock();
  const pending = '0x' + 'c'.repeat(64);
  const { runner, directory } = fixture(t, {
    preflight: async () => ({ grant: 10 }),
    submitClaim: async request => {
      assert.equal(request.address, imported.address);
      await validateMobileSignature(request.address, challenge(request.address, request.nonce), request.signature);
      return { stage: 'finalized', tx: TX, grant: 10 };
    },
    runInference: async (_, signer, { prepare }) => {
      assert.equal(signer.address, imported.address);
      assert.equal(signer.type, 'sr25519');
      await prepare({ channelId: TX, agent: signer.address, escrow: '100000000000000000' });
      return { spent: 0.1, minerPaid: 0.085, tx: TX, output: 'Verified reply.' };
    },
    readMinerSettlement: async () => assert.fail('Do not reconcile the burner while the imported wallet is selected'),
  });
  runner.createBurner();
  const burner = runner.address;
  runner.claim.inference = { intent: { channelId: pending, agent: burner } };
  runner.db.live.total.received = 1;
  runner.save();
  await assert.rejects(runner.importLocalAccount({ address: ring.addFromMnemonic(mnemonicGenerate()).address, file, sourcePassword, password }), /contain the funded/);
  await runner.importLocalAccount({ address: imported.address, file, sourcePassword, password });
  assert.equal(runner.view('live').inferenceHold, null);
  assert.equal(runner.view('live').total.received, 0);
  assert.equal(runner.listAccounts().length, 2);
  assert.doesNotMatch(readFileSync(runner.file, 'utf8'), new RegExp(phrase + '|PRIVATE KEY|' + password + '|' + sourcePassword));
  runner.configureInference({ miner: burnerAddress(makeKey()), endpoint: 'https://example.org', model: 'mining/model' });
  runner.startWorkflows('both', { route: 'direct', drain: true, useWalletBalance: true });
  await until(() => runner.view('live').total.claims === 1 && runner.view('live').total.inferences === 1);
  assert.throws(() => runner.selectAccount(burner), /Stop both/);
  runner.stop('live');
  const backup = JSON.stringify(await runner.backupWallet(password));
  const reopened = new Automation(directory);
  assert.equal(reopened.address, imported.address);
  assert.equal(reopened.canSignLocally, false);
  assert.throws(() => reopened.startWorkflows('claims'), /Unlock/);
  await reopened.unlockLocalAccount(password);
  assert.equal(reopened.canSignLocally, true);
  reopened.selectAccount(burner);
  assert.equal(reopened.view('live').inferenceHold, pending);
  assert.equal(reopened.view('live').total.received, 1);
  reopened.selectAccount(imported.address);
  assert.equal(reopened.view('live').total.received, 10);
  assert.equal(reopened.view('live').total.spent, 0.1);
  assert.equal(reopened.canSignLocally, false);

  const fresh = fixture(t).runner;
  fresh.createBurner();
  assert.deepEqual(await fresh.restoreWallet(backup, password), { address: imported.address });
  await fresh.restoreWallet(backup, password, imported.address);
  assert.equal(fresh.listAccounts().length, 2);
  assert.equal(fresh.view('live').total.spent, 0.1);
  await fresh.unlockLocalAccount(password);
  assert.equal(fresh.canSignLocally, true);
});

test('Windows awake mode requests system activity and releases it when the runner stops', async () => {
  const [{ EventEmitter }, { PassThrough }, { WindowsAwake }] = await Promise.all([
    import('node:events'), import('node:stream'), import('./windows-awake.mjs'),
  ]);
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  let terminated = false;
  child.kill = () => { terminated = true; child.emit('exit'); };
  const power = new WindowsAwake({
    supported: true,
    launch: (_, args) => {
      const code = Buffer.from(args.at(-1), 'base64').toString('utf16le');
      assert.match(code, /2147483649/);
      assert.match(code, /\$parent\.WaitForExit\(\)/);
      assert.doesNotMatch(code, /ES_DISPLAY_REQUIRED/);
      return child;
    },
  });
  power.setWanted(true);
  assert.equal(power.status, 'starting');
  child.stdout.write('ready\r\n');
  assert.equal(power.status, 'active');
  power.setWanted(false);
  assert.ok(terminated);
  assert.equal(power.status, 'idle');
});

test('the Windows awake helper retries after an unexpected exit', async t => {
  const [{ EventEmitter }, { PassThrough }, { WindowsAwake }] = await Promise.all([
    import('node:events'), import('node:stream'), import('./windows-awake.mjs'),
  ]);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const children = [];
  const power = new WindowsAwake({ supported: true, launch: () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.kill = () => child.emit('exit');
    children.push(child);
    return child;
  } });
  power.setWanted(true);
  children[0].stdout.write('ready\r\n');
  children[0].emit('exit');
  assert.equal(power.status, 'failed');
  power.setWanted(true);
  assert.equal(children.length, 1);
  t.mock.timers.tick(60_000);
  power.setWanted(true);
  assert.equal(children.length, 2);
  children[1].stdout.write('ready\r\n');
  assert.equal(power.status, 'active');
  power.setWanted(false);
});

test('the burner private-key export imports into an Ed25519 keyring with the same address', async t => {
  const { runner } = fixture(t);
  runner.createBurner();
  const password = 'the test keystore password';
  const exported = await runner.exportKeystore(password);
  const { Keyring } = await import('@polkadot/keyring');
  const imported = new Keyring({ type: 'ed25519', ss58Format: 42 }).addFromJson(exported);
  assert.throws(() => imported.decodePkcs8('another password'));
  imported.decodePkcs8(password);
  assert.equal(imported.address, runner.address);
  assert.ok(imported.sign(new Uint8Array([1, 2, 3])).length > 0);
});

test('RPC and faucet diagnostics identify which host failed and keep transport codes', async () => {
  const steps = {};
  const fetcher = async url => {
    if (url.startsWith('https://testnet.flop.network')) return Response.json({ result: GENESIS });
    throw new TypeError('fetch failed', { cause: { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' } });
  };
  await assert.rejects(preflight(false, (id, state) => { steps[id] = state; }, fetcher), {
    code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', message: /faucet\.flop\.network.*certificate/,
  });
  assert.deepEqual(steps, { rpc: 'done', faucet: 'failed' });
});

test('pending claim preflight verifies chain identity without a limits request', async () => {
  const urls = [];
  await preflight(true, () => {}, async url => {
    urls.push(url);
    if (url.endsWith('/chain')) return Response.json({ network: 'testnet', genesisHash: GENESIS });
    if (url.includes('testnet.flop.network')) return Response.json({ result: GENESIS });
    assert.fail('Claim reconciliation must work while the limits endpoint is down');
  });
  assert.equal(urls.length, 2);
});

test('a full faucet schedules the announced capacity time and honours a longer retry header', async () => {
  const now = Date.now();
  const availability = await preflight(false, () => {}, async url => {
    if (url.endsWith('/chain')) return Response.json({ network: 'testnet', genesisHash: GENESIS });
    if (url.includes('testnet.flop.network')) return Response.json({ result: GENESIS });
    return Response.json({
      network: 'testnet',
      faucet: { status: 'daily_cap_reached', agent: { claimPath: CLAIM_PATH }, dailyCap: { nextFreeAt: new Date(now + 300_000).toISOString() } },
    }, { headers: { 'Retry-After': '360' } });
  });
  assert.equal(availability.wait, 360_000);
  assert.equal(availability.reason, 'daily_cap_reached');
});

test('new claims read the advertised grant amount and cooldown instead of fixed values', async () => {
  const availability = await preflight(false, () => {}, async url => {
    if (url.endsWith('/chain')) return Response.json({ network: 'testnet', genesisHash: GENESIS });
    if (url.includes('testnet.flop.network')) return Response.json({ result: GENESIS });
    return Response.json({
      network: 'testnet', faucet: { status: 'open', agent: { claimPath: CLAIM_PATH, grantFlop: 1, cooldownSeconds: 7200 } },
    });
  });
  assert.deepEqual(availability, { grant: 1, cooldown: 7_200_000, rolloverRequiresSpend: false });
});

test('a one-FLOP finalized receipt recovers an older saved claim without minting a new nonce', async t => {
  const request = { address: burnerAddress(makeKey()), nonce: '45', signature: 'fixture-signature', submitted: true, grant: 10 };
  const { runner } = fixture(t, {
    preflight: async reconciling => reconciling ? {} : { grant: 1, cooldown: 7_200_000 },
    submitClaim: async saved => submitClaim(saved, async (_, options) => {
      assert.deepEqual(JSON.parse(options.body), { address: request.address, nonce: request.nonce, signature: request.signature });
      return Response.json({ success: true, amount: 1, txHash: TX, status: 'finalized' });
    }),
  });
  runner.wallet(request.address);
  runner.claim.request = request;
  runner.start('live');
  await until(() => runner.view('live').status === 'Cooling down');
  assert.equal(runner.view('live').stats.received, 1);
  assert.equal(runner.view('live').total.claims, 1);
  assert.equal(runner.claim.request, undefined);
  runner.claim.next = 0;
  await runner.step('live');
  assert.equal(runner.claim.next, runner.claim.grantConfirmedAt + 7_200_000);
});

test('saving a finalized block proof credits the pending claim once', async t => {
  const confirmedAt = Date.now();
  const { runner } = fixture(t, {
    readFinalizedGrant: async (request, height) => {
      assert.equal(request.tx, TX);
      if (height !== 1234) throw new TestnetError('CLAIM_TX_NOT_IN_BLOCK', 'Wrong block.');
      return { tx: TX, grant: 1, confirmedAt };
    },
  });
  runner.createBurner();
  runner.claim.request = { address: runner.address, nonce: '45', signature: 'fixture', tx: TX, submitted: true };
  await assert.rejects(runner.verifySavedClaim(1233), /Wrong block/);
  assert.equal(runner.view('live').pending, true);
  await runner.verifySavedClaim(1234);
  assert.equal(runner.view('live').stats.received, 1);
  assert.equal(runner.view('live').total.claims, 1);
  assert.equal(runner.view('live').pending, false);
  await assert.rejects(runner.verifySavedClaim(1234), /no saved claim/);
});

test('the signed claim response exposes an included transfer and backs off an upstream error', async () => {
  const request = { address: 'fixture-address', nonce: '45', signature: 'fixture-signature' };
  const included = await submitClaim(request, async (_, options) => {
    assert.deepEqual(JSON.parse(options.body), request);
    return Response.json({ success: true, amount: 10, txHash: TX, status: 'included' });
  });
  assert.equal(included.stage, 'pending');
  assert.equal(included.tx, TX);
  assert.match(included.message, /included/);
  const down = await submitClaim(request, async () => Response.json(
    { reason: 'warming', retryAfterSeconds: 70 }, { status: 503, headers: { 'Retry-After': '90' } },
  ));
  assert.equal(down.code, 'FAUCET_HTTP_503');
  assert.equal(down.delay, 90_000);
  assert.match(down.message, /HTTP 503 \(warming\)/);
});

test('an explicit faucet_busy refusal waits across a restart and replaces only the unpaid nonce', async t => {
  const sent = [];
  const upstream = {
    preflight: async () => ({ grant: 10 }),
    submitClaim: async request => {
      sent.push(request.nonce);
      return submitClaim(request, async () => sent.length === 1
        ? Response.json({ success: false, reason: 'faucet_busy', retryAfterSeconds: 120 }, {
          status: 503, headers: { 'Retry-After': '180' },
        })
        : Response.json({ status: 'included', txHash: TX }));
    },
  };
  const { runner, directory } = fixture(t, upstream);
  runner.createBurner();
  runner.claim.paidInference = { id: TX, at: Date.now() };
  runner.startWorkflows('claims');
  await until(() => runner.view('live').claimRun.status === 'Waiting for faucet');
  assert.ok(runner.claim.next >= Date.now() + 178_000);
  assert.equal(runner.claim.request, undefined);
  assert.equal(runner.claim.spendProofsChecked, undefined);
  runner.stop('live');
  const restored = new Automation(directory, upstream);
  t.after(() => restored.stop('live'));
  restored.startWorkflows('claims');
  await until(() => restored.view('live').claimRun.status === 'Waiting for faucet');
  assert.equal(sent.length, 1);
  restored.claim.next = Date.now() - 1;
  await restored.step('live');
  assert.equal(sent.length, 2);
  assert.ok(BigInt(sent[1]) > BigInt(sent[0]));
  assert.equal(restored.claim.request.tx, TX);
  await restored.step('live');
  assert.equal(sent[2], sent[1]);
});

test('a timeout during pending claim recovery keeps the runner active and reuses the signed request', async t => {
  const sent = [];
  const mode = [];
  let unavailable = false;
  const { runner } = fixture(t, {
    preflight: async reconciling => {
      mode.push(reconciling);
      if (unavailable) throw Object.assign(new TestnetError('TIMEOUT', 'Faucet relayed no response.'), { delay: 120_000 });
      return { grant: 10 };
    },
    submitClaim: async ({ address, nonce, signature }) => {
      sent.push({ address, nonce, signature });
      return sent.length === 1
        ? { stage: 'pending', tx: TX, message: 'Included, waiting for finality.' }
        : { stage: 'finalized', tx: TX, grant: 10 };
    },
  });
  runner.createBurner();
  runner.start('live');
  await until(() => runner.view('live').status === 'Checking finality' && runner.view('live').due);
  unavailable = true;
  await runner.step('live');
  const pending = runner.view('live');
  assert.equal(pending.active, true);
  assert.equal(pending.status, 'Waiting to check claim');
  assert.equal(pending.issueCode, 'TIMEOUT');
  assert.ok(pending.due - Date.now() >= 119_000);
  assert.equal(sent.length, 1);
  unavailable = false;
  await runner.step('live');
  assert.equal(runner.view('live').total.claims, 1);
  assert.deepEqual(mode, [false, true, true]);
  assert.deepEqual(sent[0], sent[1]);
});

test('an online gateway without advertised enrollment never requests a challenge', async () => {
  const calls = [];
  const gateway = createGateway(async url => {
    calls.push(url);
    if (url.endsWith('/health')) return Response.json({ network: { network: 'testnet', observed_genesis_hash: GENESIS } });
    return Response.json({ models: GATEWAY + '/v1/models' });
  });
  await assert.rejects(gateway.enroll('address', makeKey(), () => true), { code: 'GATEWAY_ENROLLMENT_UNAVAILABLE' });
  assert.deepEqual(calls, [GATEWAY + '/health', GATEWAY + '/v1']);
});

test('gateway enrollment validates the full challenge before submitting a signature', async () => {
  const key = makeKey();
  const address = burnerAddress(key);
  const time = Date.now();
  const message = [
    'gateway.testnet.flop.network wants you to enroll a FLOP testnet gateway key with your account:',
    address, '', 'Action: flop-testnet-enroll/v1', 'Genesis: ' + GENESIS, 'Nonce: ' + 'a'.repeat(64),
    'Issued At: ' + new Date(time - 1000).toISOString(),
    'Expiration Time: ' + new Date(time + 60_000).toISOString(),
  ].join('\n');
  const returns = { key: 'flop_local_fixture_key_abc', model: 'qwen/qwen3-8b' };
  let requests = 0;
  let challengeMessage = message.replace(address, burnerAddress(makeKey()));
  const gateway = createGateway(async (url, init) => {
    if (url.endsWith('/health')) return Response.json({ network: { network: 'testnet', observed_genesis_hash: GENESIS } });
    if (url.endsWith('/v1')) return Response.json({ wallet_enrollment: GATEWAY + '/v1/enroll/wallet/challenge' });
    if (url.includes('/challenge?')) return Response.json({ message: challengeMessage });
    requests++;
    assert.deepEqual(JSON.parse(init.body), { address, message, signature: signClaim(key, message) });
    return Response.json(returns);
  });
  await assert.rejects(gateway.enroll(address, key, () => true), { code: 'GATEWAY_BAD_CHALLENGE' });
  assert.equal(requests, 0);
  challengeMessage = message;
  assert.deepEqual(await gateway.enroll(address, key, () => true), returns);
});

test('gateway keeps the original request across restart and accounts for settlement separately', async t => {
  let submissions = 0;
  const credential = { key: 'flop_fixture_test_gateway_key', model: 'qwen/qwen3-8b' };
  const upstream = {
    preflight: async () => ({ grant: 10 }),
    submitClaim: async () => ({ stage: 'finalized', tx: TX, grant: 10 }),
  };
  let terminal = false;
  const ids = [];
  const gateway = {
    discover: async () => ({}),
    inspect: async () => {},
    enroll: async () => credential,
    submit: async (_, request) => { submissions++; ids.push(request.id); },
    receipt: async (_, request) => {
      ids.push(request.id);
      return terminal ? { stage: 'settled', completed: true, spent: 0.25 } : { stage: 'pending' };
    },
  };
  const { runner, directory } = fixture(t, upstream, gateway);
  runner.createBurner();
  runner.claim.grantConfirmedAt = Date.now();
  runner.claim.grantRemaining = 10;
  runner.manualInference({ route: 'gateway', cost: 1, prompt: 'Give a short answer.' });
  await until(() => runner.view('live').inferenceRun.status === 'Checking gateway receipt' && runner.view('live').inferenceRun.due);
  assert.equal(runner.view('live').total.inferences, 0);
  assert.doesNotMatch(JSON.stringify(runner.view('live')), /flop_fixture_test_gateway_key/);
  runner.stop('live');
  terminal = true;
  const reopened = new Automation(directory, upstream, gateway);
  t.after(() => reopened.stop('live'));
  reopened.resumeGatewayReceipt();
  await until(() => reopened.view('live').total.inferences);
  assert.equal(submissions, 1);
  assert.equal(new Set(ids).size, 1);
  assert.equal(reopened.view('live').total.gatewaySpent, 0.25);
  assert.equal(reopened.view('live').total.spent, 0);
  assert.equal(reopened.claim.grantRemaining, 10);
  await reopened.step('live');
  assert.equal(reopened.view('live').status, 'Completed');
});

test('manual gateway inference runs once, skips the faucet and retains the output beside the receipt', async t => {
  const credential = { key: 'flop_fixture_test_gateway_key', model: 'qwen/qwen3-8b' };
  const submissions = [];
  const gateway = {
    discover: async () => ({ enrollment: true }),
    models: async () => [{ id: credential.model, name: 'Qwen3 8B' }],
    enroll: async () => credential,
    inspect: async (_, cost) => assert.equal(cost, 0.1),
    submit: async (_, request) => { submissions.push(request); return 'A checksum identifies a file.'; },
    receipt: async (_, { id }) => {
      assert.equal(id, submissions[0].id);
      return { stage: 'settled', completed: true, spent: 0.025 };
    },
  };
  const upstream = { preflight: async () => assert.fail('Manual inference must skip the faucet') };
  const { runner } = fixture(t, upstream, gateway);
  runner.createBurner();
  runner.claim.grantConfirmedAt = Date.now();
  runner.claim.grantRemaining = 1;
  assert.equal((await runner.gatewayCatalog()).models[0].id, credential.model);
  assert.throws(() => runner.manualInference({ route: 'gateway', cost: '0.0000001', prompt: 'Check rounding' }));
  runner.manualInference({ route: 'gateway', cost: '0.1', prompt: 'What is a checksum?' });
  await until(() => runner.view('live').status === 'Completed');
  const state = runner.view('live');
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].prompt, 'What is a checksum?');
  assert.doesNotMatch(JSON.stringify(state), /What is a checksum\?|flop_fixture_test_gateway_key/);
  assert.equal(state.latestInference.output, 'A checksum identifies a file.');
  assert.equal(state.latestInference.phase, 'Settled');
  assert.equal(state.latestInference.mode, 'Manual');
  assert.equal(state.total.gatewaySpent, 0.025);
  assert.equal(state.total.spent, 0);
  assert.equal(runner.claim.grantRemaining, 1);
});
