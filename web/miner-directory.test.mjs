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
  assert.equal(directory.entries.length, 88);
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
  assert.equal(fromNetwork.entries.length, 88);
  assert.ok(fromNetwork.checkedAt);
  assert.equal(minerCost(fromNetwork.entries[0], 0.02), null);
  assert.equal(minerCost(fromNetwork.entries[0], 0.1), 0.1);
  assert.equal(minerCost({ minimum: null }, 0.1), null);
  const offline = new MinerDirectory(async () => new Response('', { status: 503 }));
  await offline.refresh();
  assert.equal(offline.entries.length, 88);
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
  assert.equal(fetched.length, 3);
  assert.ok(updates.checkedAt);
  assert.equal(updates.entries.length, 88);
  assert.equal(updates.entries[0].minimum, 1.2);
  assert.equal(updates.candidateList(0.1).length, 17);
  assert.equal(updates.candidateList(1.2).length, 58);
});

test('Ambitious Labs force-open terms govern automatic sessions even when signed offers cost more', () => {
  const directory = new MinerDirectory();
  const entry = directory.entries.find(row => row.operator === 'Ambitious Labs');
  assert.equal(entry.label, 'm07');
  assert.equal(entry.minimum, 0.05);
  const listing = operatorComment('All 17 Qwen3-4B miners serve qwen/qwen3-4b. ' +
    'Signed offers carry a 0.9 FLOP minimum escrow. For `--via force`, please escrow at least 0.06 FLOP.', 'BloodMaryDev');
  const offerOnly = { ...listing, createdAt: '2026-12-01T01:00:00Z', body: 'Signed offers have a minimum of 0.9 FLOP.\n' +
    `| ${entry.miner} | ${entry.endpoint} | ${entry.model} |` };
  const entries = parseOperatorListings(published([offerOnly, listing]));
  assert.equal(entries.find(row => row.miner === entry.miner).minimum, 0.06);
  assert.equal(directory.candidateList(0.827).filter(row => row.operator === 'Ambitious Labs').length, 17);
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

test('wallet-funded automation can select the verified low-minimum fleet with less than one FLOP', async t => {
  const tried = [];
  const miners = new MinerDirectory(async url => url.includes('/api/miners/') ? Response.json({
    isActive: true, work: { recentSessions: [{ paymentStatus: 'PAID', status: 'settled', updatedAt: Date.now() }] },
  }) : new Response('', { status: 503 }));
  const runner = runnerFixture(t, {
    readBalance: async () => '922091095232544656',
    runInference: async (entry, _key, { useWalletBalance, prepare }) => {
      tried.push([entry.label, entry.model, entry.minimum, useWalletBalance]);
      await prepare({ channelId: channel, miner: entry.miner, escrow: '827794078007544656' });
      return { minerPaid: 0.2054, spent: 0.2054, tx: transaction, output: 'Verified reply.' };
    },
  }, miners);
  runner.startWorkflows('inference', { route: 'direct', drain: true, useWalletBalance: true });
  await until(() => runner.view('live').stats.inferences === 1);
  assert.deepEqual(tried, [['m07', 'qwen/qwen3-4b', 0.05, true]]);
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

test('an uncertain channel blocks rotation until the original refund is finalized', async t => {
  const tried = [];
  let refunded = false;
  const runner = runnerFixture(t, {
    runInference: async (entry, _key, { prepare }) => {
      tried.push(entry.label);
      await prepare({ channelId: channel, miner: entry.miner, model: entry.model });
      if (tried.length === 1) throw new Error('Connection lost after submission.');
      return { spent: 0.01, minerPaid: 0.005, tx: transaction };
    },
    readMinerSettlement: async intent => {
      assert.equal(intent.channelId, channel);
      return refunded ? { refunded: true, tx: transaction } : null;
    },
  });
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
    { spent: 0.0095, minerPaid: 0.0085, channel, tx: transaction });
});
