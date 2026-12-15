import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import test from 'node:test';
import { Automation } from './automation.mjs';
import { MinerDirectory, minerCost, parseOperatorListings } from './miner-directory.mjs';
import { verifyMinerSettlement } from './miner-settlement.mjs';
import { TestnetError } from './testnet.mjs';
import { createDashboard } from './server.mjs';

const transaction = '0x' + 'a'.repeat(64);
const channel = '0x' + 'b'.repeat(64);

function published(comments) {
  return '<script type="application/json" data-target="react-app.embeddedData">' + JSON.stringify({ comments }) + '</script>';
}

function operatorComment(body, login = 'frederik-maker') {
  return { body, author: { login }, url: 'https://github.com/flop-labs/network/issues/1884#issuecomment-1', createdAt: '2026-12-01T00:00:00Z' };
}

test('refresh adds known operator rows and ignores unrelated accounts and endpoints', async () => {
  const directory = new MinerDirectory();
  const bundledCount = directory.entries.length;
  const [first, second] = directory.entries;
  const row = entry => `| \`${entry.miner}\` | \`${entry.endpoint}\` | ${entry.model} |`;
  const fromOperator = operatorComment('Open for direct sessions. The minimum is now 0.03 FLOP per turn.\n' +
    [row(first), row({ ...second, endpoint: 'https://edge-99.f.tensormesh.app' }),
      row({ ...first, endpoint: 'https://example.org' })].join('\n'));
  const fromStranger = operatorComment('The minimum is 0.01 FLOP per turn.\n' + row(second), 'somebody-else');
  const data = published([fromOperator, fromStranger]);
  const parsed = parseOperatorListings(data);
  assert.deepEqual(parsed.slice(0, 2).map(entry => [entry.label, entry.minimum]), [['edge-01', 0.03], ['edge-99', 0.03]]);
  assert.equal(parsed[2].minimum, 0.9);
  const fromNetwork = new MinerDirectory(async () => new Response(data));
  await fromNetwork.refresh(true);
  assert.equal(fromNetwork.entries.length, bundledCount);
  assert.ok(fromNetwork.checkedAt);
  assert.equal(minerCost(fromNetwork.entries[0], 0.02), null);
  assert.equal(minerCost(fromNetwork.entries[0], 0.1), 0.1);
  assert.equal(minerCost({ minimum: null }, 0.1), null);
  const offline = new MinerDirectory(async () => new Response('', { status: 503 }));
  await offline.refresh();
  assert.equal(offline.entries.length, bundledCount);
  assert.match(offline.issue, /Using the last loaded list/);
});

test('refresh reads paginated operator listings and uses newer minimums without dropping the bundled list', async () => {
  const fetched = [];
  const updates = new MinerDirectory(async url => {
    fetched.push(url);
    if (url.includes('timeline_page')) return new Response(published([operatorComment('TensorMesh update. Minimum escrow 1.2 FLOP per turn.')]));
    return new Response(published([operatorComment('TensorMesh update. Minimum escrow 0.01 FLOP per turn.', 'unrelated')]));
  });
  await updates.refresh();
  assert.equal(fetched.length, 5);
  assert.ok(updates.checkedAt);
  assert.equal(updates.entries.length, new MinerDirectory().entries.length);
  assert.equal(updates.entries[0].minimum, 1.2);
  assert.equal(updates.candidateList(0.1).length, 0);
  assert.equal(updates.candidateList(1.2).filter(entry => entry.operator === 'TensorMesh').length,
    new MinerDirectory().entries.filter(entry => entry.operator === 'TensorMesh').length);
});

test('the community Tools listing admits the verified publisher port for signed inference only', () => {
  const [first, second] = new MinerDirectory().entries.filter(entry => entry.forceOpen === false);
  assert.equal(first.endpoint, 'https://m01-flop.quantnode.xyz:8443/');
  assert.equal(second.endpoint, 'https://m08-flop.quantnode.xyz:8443/');
  const comment = { ...operatorComment('Minimum is 0.5 FLOP per session.\n' +
    `| ${first.miner} | ${first.endpoint} | ${first.model} |\n` +
    `| ${second.miner} | https://m08-flop.quantnode.xyz:8444 | ${second.model} |`, 'sshamanov'),
  url: 'https://github.com/flop-labs/network/issues/2162#issuecomment-2', createdAt: '2026-12-12T00:00:00Z' };
  const entries = parseOperatorListings(published([comment]));
  assert.equal(entries.find(entry => entry.miner === first.miner).source, comment.url);
  assert.equal(entries.find(entry => entry.miner === second.miner).endpoint, second.endpoint);
  assert.equal(minerCost(entries.find(entry => entry.miner === first.miner), 0.6), null);
});

test('route-specific terms take precedence and newer direct pricing replaces the Ambitious Labs listing', () => {
  const directory = new MinerDirectory();
  const entry = directory.entries.find(row => row.operator === 'Ambitious Labs');
  assert.equal(entry.minimum, 1.5);
  const listing = { ...operatorComment('All 17 Qwen3-4B miners serve qwen/qwen3-4b. ' +
    'Signed offers carry a 1.9 FLOP minimum escrow. For `--via force`, please escrow at least 1.6 FLOP.', 'BloodMaryDev'),
    createdAt: '2026-12-01T15:00:00Z' };
  const offerOnly = { ...listing, createdAt: '2026-12-01T16:00:00Z', body: 'Signed offers have a minimum of 1.9 FLOP.\n' +
    `| ${entry.miner} | ${entry.endpoint} | ${entry.model} |` };
  const entries = parseOperatorListings(published([offerOnly, listing]));
  assert.equal(entries.find(row => row.miner === entry.miner).minimum, 1.6);
  const direct = { ...listing, createdAt: '2026-12-01T17:00:00Z',
    url: 'https://github.com/flop-labs/network/issues/1338#issuecomment-2',
    body: 'ambitiouslabs: 17 Qwen3-4B Testnet miners open for direct sessions (`qwen/qwen3-4b`, minimum escrow 2 FLOP, `--max-duration 1200`).' };
  assert.ok(parseOperatorListings(published([offerOnly, listing, direct]))
    .filter(row => row.operator === 'Ambitious Labs').every(row => row.minimum === 2 && row.source === direct.url));
  assert.equal(directory.candidateList(0.827).some(row => row.operator === 'Ambitious Labs'), false);
});

async function until(predicate) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (predicate()) return;
    await pause(10);
  }
  assert.fail('The expected workflow state was not reached.');
}

function runnerFixture(t, upstream, miners) {
  const directory = mkdtempSync(join(tmpdir(), 'flop-miner-picker-'));
  if (!miners) {
    miners = new MinerDirectory(async () => new Response('', { status: 503 }));
    miners.entries = miners.entries.slice(0, 3).map(entry => ({ ...entry, minimum: 0.01 }));
  }
  const runner = new Automation(directory, upstream, undefined, miners);
  runner.createBurner();
  t.after(() => { runner.stop('live'); rmSync(directory, { recursive: true, force: true }); });
  return runner;
}

test('wallet-funded automation skips Ambitious Labs below its published minimum', async t => {
  const tried = [];
  const miners = new MinerDirectory(async url => url.includes('/api/miners/') ? Response.json({
    isActive: true, work: { recentSessions: [{ paymentStatus: 'PAID', status: 'settled', updatedAt: Date.now() }] },
  }) : new Response('', { status: 503 }));
  const runner = runnerFixture(t, {
    readBalance: async () => '870105000000000000',
    runInference: async entry => {
      tried.push(entry);
      return { needsFunds: true };
    },
  }, miners);
  runner.startWorkflows('inference', { route: 'direct', drain: true, useWalletBalance: true });
  await until(() => runner.view('live').inferenceRun.status === 'Balance too low');
  assert.ok(tried.every(entry => entry.operator !== 'Ambitious Labs'));
});

test('automatic mode rotates after a pre-submission failure and reuses the paid miner within the ceiling', async t => {
  const tried = [];
  const runner = runnerFixture(t, { runInference: async (entry, _key, { cost, prepare }) => {
    tried.push([entry.label, cost]);
    if (entry.label === 'edge-01') throw new TestnetError('MINER_UNREACHABLE', 'Miner is offline.');
    await prepare({ channelId: channel, miner: entry.miner });
    return { minerPaid: 0.01, spent: 0.01, tx: transaction, output: 'Verified reply.' };
  } });
  assert.equal(runner.view('live').minerSelection, 'auto');
  runner.startWorkflows('inference', { route: 'direct', drain: true, cost: 0.015 });
  await until(() => runner.view('live').stats.inferences === 1);
  assert.deepEqual(tried, [['edge-01', 0.015], ['edge-02', 0.015]]);
  const list = await runner.minerDirectory();
  assert.ok(list.miners.find(miner => miner.label === 'edge-02').lastSuccess);
  assert.equal(runner.view('live').latestInference.minerLabel, 'edge-02');
  await runner.step('inference');
  assert.deepEqual(tried.at(-1), ['edge-02', 0.015]);
});

test('one signed session waits for an offer and stops after its first settlement', async t => {
  let ready = false;
  let submitted = 0;
  const runner = runnerFixture(t, { runInference: async (miner, _key, options) => {
    assert.equal(options.via, 'offer');
    assert.equal(options.cost, 0.6);
    assert.equal(options.openingFeeCeiling, 0.05);
    assert.equal(options.useWalletBalance, false);
    if (!ready) return { noOffer: true };
    submitted++;
    await options.prepare({ channelId: channel, miner: miner.miner, escrow: '600000000000000000' });
    return { spent: 0.6, minerPaid: 0.51, tx: transaction };
  } });
  runner.startWorkflows('inference', { route: 'direct', singleSession: true, cost: 0.6, openingFeeCeiling: 0.05 });
  await until(() => runner.view('live').inferenceRun.status === 'Waiting for a signed offer');
  ready = true;
  await runner.step('inference');
  const { inferenceRun, inferenceCeiling } = runner.view('live');
  assert.equal(inferenceRun.status, 'Completed');
  assert.equal(inferenceRun.due, null);
  assert.equal(inferenceCeiling, 0.1);
  assert.equal(submitted, 1);
});

test('a discovered offer goes ahead of the directory rotation without changing the run limits', async t => {
  const directory = new MinerDirectory(async () => new Response('', { status: 503 }));
  const entry = directory.entries.find(candidate => candidate.label === 'm08-flop');
  const sessionOffer = { offer: { minEscrow: 500000000000000000n } };
  directory.signedCandidates = async maxEscrow => {
    assert.equal(maxEscrow, 600000000000000000n);
    return { candidates: [{ ...entry, sessionOffers: [{ ...entry, sessionOffer }] }], offers: 1, unavailable: ['FLOP Mesh'], nextOffset: 0 };
  };
  const tried = [];
  const runner = runnerFixture(t, { runInference: async (miner, _key, options) => {
    tried.push(miner.label);
    assert.equal(miner.sessionOffers[0].sessionOffer, sessionOffer);
    assert.equal(options.via, 'offer');
    assert.equal(options.cost, 0.6);
    assert.equal(options.openingFeeCeiling, 0.05);
    await options.prepare({ channelId: channel, miner: miner.miner, escrow: '600000000000000000' });
    return { spent: 0.6, minerPaid: 0.51, tx: transaction };
  } }, directory);
  runner.startWorkflows('inference', { route: 'direct', singleSession: true, cost: 0.6, openingFeeCeiling: 0.05 });
  await until(() => runner.view('live').inferenceRun.status === 'Completed');
  assert.deepEqual(tried, ['m08-flop']);
  assert.deepEqual(runner.view('live').inferenceRun.discovery, { offers: 1, matched: 1, unavailable: ['FLOP Mesh'] });
});

test('repeat signed sessions resume at the same escrow and fee ceiling after a finalized refill', async t => {
  let balance = 1026885000000000000n;
  let releaseRefill;
  let refillRequested = false;
  let refilled = false;
  const refill = new Promise(resolve => { releaseRefill = resolve; });
  const openings = [];
  const runner = runnerFixture(t, {
    readBalance: async () => balance,
    preflight: async () => refilled ? { wait: 60_000, reason: 'low_balance' }
      : { grant: 10, cooldown: 86_400_000, minimumRefillSpend: 0.425, rolloverRequiresSpend: true },
    readPaidInference: async () => null,
    submitClaim: async () => {
      refillRequested = true;
      await refill;
      balance += 10000000000000000000n;
      refilled = true;
      return { stage: 'finalized', grant: 10, tx: transaction };
    },
    runInference: async (miner, _key, options) => {
      openings.push([options.via, options.cost, options.openingFeeCeiling]);
      await options.prepare({ channelId: channel, miner: miner.miner, escrow: '600000000000000000' });
      balance -= 610000000000000000n;
      return { spent: 0.6, minerPaid: 0.51, tx: transaction };
    },
  });
  const after = Date.now() - 86_400_000;
  Object.assign(runner.claim, { grantConfirmedAt: after, condition: { kind: 'spend', code: 'agent_spend_missing', after,
    message: 'Waiting for a finalized miner payment.' } });
  const port = 18816;
  const { server, desktopUrl } = createDashboard({ automation: runner, port });
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  t.after(() => { releaseRefill(); return new Promise(resolve => server.close(resolve)); });
  const desktop = new URL(desktopUrl);
  const token = new URLSearchParams(desktop.hash.slice(1)).get('access');
  const start = await fetch(desktop.origin + '/api/start', { method: 'POST',
    headers: { Authorization: 'Bearer ' + token, Origin: desktop.origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 'both', signedSession: { repeat: true, escrow: 0.6, openingFeeCeiling: 0.05 } }),
  });
  assert.equal(start.status, 200);
  await until(() => runner.view('live').stats.inferences === 1 && !runner.runs.inference.busy);
  assert.equal(runner.view('live').latestInference.minerPaid, 0.51);
  await until(() => refillRequested);
  await runner.step('inference');
  assert.equal(runner.view('live').inferenceRun.status, 'Waiting for faucet refill');
  releaseRefill();
  await until(() => runner.view('live').stats.inferences === 2 && !runner.runs.inference.busy);
  assert.deepEqual(openings, [['offer', 0.6, 0.05], ['offer', 0.6, 0.05]]);
  assert.equal(runner.view('live').stats.claims, 1);
  assert.equal(runner.view('live').inferenceRun.active, true);
});

test('one signed session stops after a recovered refund even when restarted in continuous mode', async t => {
  let attempts = 0;
  const upstream = {
    runInference: async (miner, _key, { prepare }) => {
      attempts++;
      await prepare({ channelId: channel, miner: miner.miner, escrow: '600000000000000000' });
      throw new Error('Awaiting finality.');
    },
    readMinerSettlement: async () => ({ refunded: true, tx: transaction }),
  };
  const runner = runnerFixture(t, upstream);
  runner.startWorkflows('inference', { route: 'direct', singleSession: true, cost: 0.6, openingFeeCeiling: 0.05 });
  await until(() => runner.view('live').inferenceRun.status === 'Checking miner settlement' && !runner.view('live').busy);
  runner.stop('live');
  const restored = new Automation(runner.directory, upstream);
  t.after(() => restored.stop('live'));
  restored.startWorkflows('inference', { route: 'direct', drain: true });
  await until(() => restored.view('live').inferenceRun.status === 'Needs attention');
  assert.equal(restored.view('live').inferenceHold, null);
  assert.equal(attempts, 1);
});

test('an uncertain channel blocks rotation until the original refund is finalized', async t => {
  const tried = [];
  let refunded = false;
  const opening = { tx: transaction, birth: 100, expires: 164 };
  const runner = runnerFixture(t, {
    runInference: async (entry, _key, { prepare }) => {
      tried.push(entry.label);
      if (tried.length === 1) {
        await prepare({ channelId: channel, miner: entry.miner, model: entry.model }, opening.birth, opening);
        throw new Error('Connection lost after submission.', {
          cause: new Error('disconnected from wss://testnet.flop.network/: 1006:: Abnormal Closure'),
        });
      }
      await prepare({ channelId: '0x' + 'c'.repeat(64), miner: entry.miner, model: entry.model });
      assert.equal(runner.view('live').latestInference.tx, undefined);
      return { spent: 0.01, minerPaid: 0.005, tx: '0x' + 'd'.repeat(64) };
    },
    readMinerSettlement: async (intent, options) => {
      assert.equal(intent.channelId, channel);
      assert.deepEqual(options.opening, opening);
      return refunded ? { refunded: true, tx: transaction } : null;
    },
  });
  runner.setOpeningPolicy({ signedOffersOnly: true, openingFeeCeiling: 0.5 });
  runner.startWorkflows('inference', { route: 'direct', drain: true });
  await until(() => runner.view('live').inferenceRun.status === 'Checking miner settlement' && !runner.view('live').busy);
  await runner.step('inference');
  assert.deepEqual(tried, ['edge-01']);
  assert.equal(runner.view('live').inferenceHold, channel);
  refunded = true;
  await runner.step('inference');
  await until(() => runner.view('live').stats.inferences === 1);
  assert.deepEqual(tried, ['edge-01', 'edge-02']);
});

test('repeat signed sessions back off after an RPC disconnect before saving an opening', async t => {
  let attempts = 0;
  const disconnects = [
    'disconnected from wss://testnet.flop.network/: 1006:: Abnormal Closure',
    'WebSocket is not connected\nFailed WS Request: {"method":"state_call","params":["TransactionPaymentApi_query_info","0xfeedface"]}',
  ];
  const runner = runnerFixture(t, {
    runInference: async (miner, _key, { via, cost, openingFeeCeiling, prepare }) => {
      assert.deepEqual([via, cost, openingFeeCeiling], ['offer', 0.6, 0.05]);
      const disconnect = disconnects[attempts++];
      if (disconnect) throw new Error(disconnect);
      await prepare({ channelId: channel, miner: miner.miner, escrow: '600000000000000000' });
      return { spent: 0.6, minerPaid: 0.51, tx: transaction };
    },
    readMinerSettlement: async () => assert.fail('There is no saved opening to reconcile'),
  });
  runner.startWorkflows('inference', { route: 'direct', repeatSigned: true, cost: 0.6, openingFeeCeiling: 0.05 });
  await until(() => runner.view('live').inferenceRun.status === 'Waiting for testnet');
  const waiting = runner.view('live');
  assert.equal(waiting.inferenceRun.active, true);
  assert.equal(waiting.inferenceRun.issueCode, 'INFERENCE_RPC_UNREACHABLE');
  assert.ok(waiting.inferenceRun.due > Date.now());
  assert.equal(waiting.inferenceHold, null);
  assert.equal(attempts, 1);
  await runner.step('inference');
  const quoteDisconnect = runner.view('live');
  assert.equal(quoteDisconnect.inferenceRun.status, 'Waiting for testnet');
  assert.equal(quoteDisconnect.inferenceRun.issue, 'The connection to the FLOP Testnet RPC dropped.');
  assert.ok(quoteDisconnect.inferenceRun.due > Date.now());
  assert.equal(quoteDisconnect.inferenceHold, null);
  assert.doesNotMatch(JSON.stringify(quoteDisconnect), /Failed WS Request|feedface/);
  await runner.step('inference');
  assert.equal(runner.view('live').latestInference.minerPaid, 0.51);
});

test('signed-offer-only policy persists and retries without opening through force', async t => {
  const attempts = [];
  let highFee = false;
  const runner = runnerFixture(t, {
    runInference: async (_entry, _key, { via, openingFeeCeiling }) => {
      attempts.push(via);
      assert.equal(via, 'offer');
      assert.equal(openingFeeCeiling, 0.5);
      if (!highFee) return { noOffer: true };
      const rejection = new TestnetError('INFERENCE_OPENING_FEE_LIMIT', 'The opening fee quote exceeds the ceiling.');
      return { feeLimited: true, rejection: Object.assign(rejection, { openingFee: '1.149540306' }) };
    },
  });
  const policy = { signedOffersOnly: false, openingFeeCeiling: 0.5 };
  runner.setOpeningPolicy(policy);
  assert.deepEqual(new Automation(runner.directory).view('live').openingPolicy, policy);
  assert.throws(() => runner.startWorkflows('inference', { route: 'direct', openingMode: 'unknown' }), /Choose an opening mode/);
  runner.startWorkflows('inference', { route: 'direct', drain: true, openingMode: 'signed' });
  await until(() => runner.view('live').inferenceRun.status === 'Waiting for a signed offer');
  assert.ok(attempts.length > 0);
  assert.deepEqual(runner.view('live').openingPolicy, policy);
  assert.throws(() => runner.setOpeningPolicy(policy), /Stop inference/);
  highFee = true;
  await runner.step('inference');
  assert.equal(runner.view('live').inferenceRun.status, 'Waiting for lower fees');
  assert.equal(runner.view('live').inferenceRun.active, true);
  assert.match(runner.view('live').inferenceRun.issue, /1\.149540306 test FLOP/);
});

test('a recovery payment must match the original channel in a finalized block', async () => {
  const phase = { isApplyExtrinsic: true, asApplyExtrinsic: { toNumber: () => 0 } };
  const event = { section: 'computeChannel', method: 'Settled',
    data: [{ toHex: () => channel }, '8500000000000000', '1000000000000000'] };
  const api = {
    rpc: { chain: {
      getFinalizedHead: async () => 'hash', getHeader: async () => ({ number: { toNumber: () => 10 } }),
      getBlockHash: async () => 'hash', getBlock: async () => ({ block: { extrinsics: [{ hash: { toHex: () => transaction } }] } }),
    } },
    query: { system: { events: { at: async () => [{ phase, event }] } } },
  };
  assert.equal(await verifyMinerSettlement(api, channel, 11, '10000000000000000'), null);
  assert.equal(await verifyMinerSettlement(api, transaction, 9, '10000000000000000'), null);
  assert.deepEqual(await verifyMinerSettlement(api, channel, 9, '10000000000000000'),
    { spent: 0.0095, minerPaid: 0.0085, minerPaidRaw: '8500000000000000', channel, tx: transaction });
});
