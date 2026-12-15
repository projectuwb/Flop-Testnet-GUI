import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepareDependencies } from './launch-windows.mjs';
import { createBalanceReader, WalletBalance } from './wallet-balance.mjs';
import { accountBytes, GENESIS } from './testnet.mjs';
import { availableEscrow } from './inference-budget.mjs';
import { journaledOpening } from './inference.mjs';
import { readRuntime, TestnetRuntime } from './testnet-runtime.mjs';

test('fresh extracted folders share the dependencies, even after the old folder is deleted', t => {
  const root = mkdtempSync(join(tmpdir(), 'flop-runtime-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cache = join(root, 'Local AppData', 'FLOP Console', 'Dependencies');
  const a = join(root, 'Old extraction');
  const b = join(root, 'New extraction');
  for (const folder of [a, b]) {
    mkdirSync(folder);
    writeFileSync(join(folder, 'package-lock.json'), '{}');
    writeFileSync(join(folder, 'package.json'), '{}');
  }
  let installs = 0;
  const installer = folder => {
    installs++;
    for (const name of ['qrcode', '@flop-labs/sdk', '@polkadot/api', '@polkadot/keyring', '@polkadot/util-crypto']) {
      const packageDir = join(folder, 'node_modules', name);
      mkdirSync(packageDir, { recursive: true });
      writeFileSync(join(packageDir, 'package.json'), '{}');
    }
  };
  const shared = prepareDependencies(a, cache, installer);
  assert.equal(prepareDependencies(b, cache, installer), shared);
  assert.equal(installs, 1);
  rmSync(a, { recursive: true });
  assert.ok(lstatSync(join(b, 'node_modules')).isSymbolicLink());
  assert.equal(readFileSync(join(b, 'node_modules', 'qrcode', 'package.json'), 'utf8'), '{}');
  writeFileSync(join(b, 'package-lock.json'), '{"updated": true}');
  assert.notEqual(prepareDependencies(b, cache, installer), shared);
  assert.equal(installs, 2);
});

test('wallet balance avoids repeat reads, displays confirmed zero, and preserves the last verified result on failure', async () => {
  const pending = [];
  const service = new WalletBalance(address => new Promise((resolve, reject) => pending.push({ address, resolve, reject })));
  assert.equal(service.view('', 0).status, 'unselected');
  assert.equal(service.view('test-account', 0).status, 'checking');
  assert.equal(service.view('test-account', 0).status, 'checking');
  assert.equal(pending.length, 1);
  pending[0].resolve('0');
  await Promise.resolve();
  const first = service.view('test-account', 0);
  assert.equal(first.status, 'verified');
  assert.equal(first.value, '0');
  assert.ok(first.checkedAt);
  assert.equal(service.view('test-account', 1).value, '0');
  pending[1].reject(new Error('RPC unavailable'));
  await Promise.resolve();
  assert.deepEqual(service.view('test-account', 1), { status: 'stale', value: '0', checkedAt: first.checkedAt,
    issue: 'Could not read finalized account data from the testnet RPC.', issueCode: 'BALANCE_READ_FAILED' });
  assert.equal(service.view('other-account', 1).value, undefined);
  pending[2].resolve('12345000000000000000');
  await Promise.resolve();
  assert.equal(service.view('other-account', 1).value, '12.345');
});

test('the released SDK admits the current testnet runtime', async () => {
  const { SUPPORTED_SPEC_VERSIONS } = await import('@flop-labs/sdk');
  assert.ok(SUPPORTED_SPEC_VERSIONS.includes(1014042));
  assert.ok(SUPPORTED_SPEC_VERSIONS.includes(1014047));
  assert.ok(SUPPORTED_SPEC_VERSIONS.includes(1014049));
});

test('runtime monitor checks finalized metadata and caches the SDK compatibility decision for 24 hours', async () => {
  const head = '0x' + 'a'.repeat(64);
  const calls = [];
  const fetcher = async (_, options) => {
    const { id, method, params } = JSON.parse(options.body);
    calls.push(method);
    if (method === 'state_getRuntimeVersion') assert.deepEqual(params, [head]);
    const result = { chain_getBlockHash: GENESIS, chain_getFinalizedHead: head,
      state_getRuntimeVersion: { specName: 'flop-testnet', specVersion: 1014043 } }[method];
    return Response.json({ id, result });
  };
  const runtime = new TestnetRuntime(() => readRuntime(fetcher), async () => [1014042]);
  const state = await runtime.check();
  assert.equal(state.status, 'update_required');
  assert.equal(state.nextCheck - state.checkedAt, 86_400_000);
  assert.deepEqual(await runtime.check(), state);
  assert.equal(calls.length, 3);
});

test('automatic escrow uses the spendable remainder and skips a miner when it cannot meet its minimum', async () => {
  const fee = async amount => amount > 900n ? 10n : 8n;
  assert.equal(await availableEscrow(1000n, 20n, 900n, fee, 11n), 959n);
  assert.equal(await availableEscrow(1000n, 20n, 960n, fee, 11n), 0n);
  assert.equal(await availableEscrow(50n, 20n, 40n, fee, 11n), 0n);
});

test('a signed-offer open journals its exact channel and requires only the opening cost', async () => {
  const sdk = await import('@flop-labs/sdk');
  const agent = '5F6yR4Zwx2vnfbe47FtqeQVJwKpR2Xoc6oppLisbjMShsF6A';
  const miner = '5Fs8Yr6E34egZvC2j8kVzwnWxQzKVpP4QBEXYWDfQBi6oms2';
  const genesis = Buffer.from(GENESIS.slice(2), 'hex');
  const tx = '0x' + 'a'.repeat(64);
  let free = 1000n;
  let openingFee = 130n;
  let used = false;
  let block = 32n;
  const events = [];
  const at = { query: { system: { account: async () => ({
    data: { free, frozen: 0n, reserved: 0n }, consumers: { isZero: () => true },
  }), number: async () => block }, computeChannel: { usedOfferNonces: async () => ({ isSome: used }) } },
  call: { transactionPaymentApi: { queryInfo: async () => ({ partialFee: openingFee }) } },
  consts: { balances: { existentialDeposit: 10n } } };
  const options = {
    openingFeeCeiling: 0.000001,
    singleSession: true,
    active: () => true,
    prepare: async (intent, block, opening) => {
      assert.equal(intent.channelId, '0x' + Buffer.from(sdk.computeChannel.channelIdV1(genesis, accountBytes(agent), accountBytes(miner), 1n)).toString('hex'));
      assert.equal(intent.escrow, '550');
      assert.equal(block, 32);
      assert.deepEqual(opening, { tx, birth: 32, expires: 96 });
      events.push('saved');
    },
  };
  const submitter = { prepare: async (_, method, args, check) => {
    assert.equal(method, 'openChannelWithProfiledOffer');
    await check(at, Uint8Array.of(1, 2));
    return { txHash: tx, eraBirth: 32n, eraPeriod: 64n, send: async () => events.push('sent') };
  } };
  const submit = journaledOpening({ sdk, api: { genesisHash: { toU8a: () => genesis } },
    signer: { address: agent }, settings: { miner }, options, minimum: 550n, route: 'offer', submitter });
  const args = [{ nonce: 1n, expiry: 40n }, null, null, null, null, 550n];
  await submit('computeChannel', 'openChannelWithProfiledOffer', args);
  assert.deepEqual(events, ['saved', 'sent']);
  used = true;
  await assert.rejects(submit('computeChannel', 'openChannelWithProfiledOffer', args), { code: 'MINER_OFFER_USED' });
  used = false;
  block = 40n;
  await assert.rejects(submit('computeChannel', 'openChannelWithProfiledOffer', args), { code: 'MINER_OFFER_EXPIRED' });
  block = 32n;
  free = 679n;
  await assert.rejects(submit('computeChannel', 'openChannelWithProfiledOffer', args), { code: 'INFERENCE_FEE_WAIT' });
  openingFee = 1_000_000_000_001n;
  await assert.rejects(submit('computeChannel', 'openChannelWithProfiledOffer', args), {
    code: 'INFERENCE_OPENING_FEE_LIMIT',
    message: /opening fee quote of 0\.000001000000000001 test FLOP/,
  });
  assert.deepEqual(events, ['saved', 'sent']);
  free = 2_000_000_000_000n;
  openingFee--;
  await submit('computeChannel', 'openChannelWithProfiledOffer', args);
  assert.deepEqual(events, ['saved', 'sent', 'saved', 'sent']);
});

test('the read-only wallet balance uses the finalized block and verifies the chain', async () => {
  const readOnlyApi = {
    genesisHash: { toHex: () => GENESIS },
    rpc: { chain: { getFinalizedHead: async () => 'finalized-block' } },
    query: { system: { account: { at: async (head, address) => {
      assert.equal(head, 'finalized-block');
      assert.equal(address, 'test-wallet');
      return { data: { free: 10n ** 18n } };
    } } } },
    disconnect: async () => {},
  };
  assert.equal(await createBalanceReader(async () => readOnlyApi)('test-wallet'), '1000000000000000000');
  await assert.rejects(createBalanceReader(async () => ({ ...readOnlyApi, genesisHash: { toHex: () => 'wrong' } }))('test-wallet'),
    { code: 'BALANCE_GENESIS_MISMATCH' });
});

test('the finalized balance reader preserves the RPC failure through Polkadot initialization', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 503 }));
  await assert.rejects(createBalanceReader()('test-wallet'), error => {
    assert.equal(error.code, 'HTTP_503');
    assert.match(error.message, /Finalized account RPC \(\w+\) returned HTTP 503/);
    return true;
  });
});
