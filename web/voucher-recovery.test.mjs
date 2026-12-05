import assert from 'node:assert/strict';
import test from 'node:test';
import { channelRecoveryState, observeMiner } from './miner-settlement.mjs';
import { formatVoucherBalance, readAgentVouchers } from './voucher-balance.mjs';
import { GENESIS } from './testnet.mjs';

const wallet = '5HSP5rBEdKm4xc7piN3NZZVdHCGWzXigzr3S352dJMjaPVhq';
const miner = '5Hmtfq6pvbGLQnjmrcTuQX87anHmXKsS464Y7vAUBBJmhj9y';
const channelId = '0x' + 'a'.repeat(64);
const campaign = '0x' + 'c'.repeat(64);
const asset = '0x' + 'd'.repeat(64);
const tx = '0x' + 'e'.repeat(64);
const hex = value => ({ toHex: () => value });
const some = value => ({ isSome: true, unwrap: () => value });

test('agent vouchers come from the configured, finalized asset ledger', async () => {
  const descriptor = { source: 'Agent', genesis: hex(GENESIS), campaign: hex(campaign) };
  const at = { query: {
    retainedBootstrap: { configuration: async () => some({ deployment: { genesis: hex(GENESIS), environment: 'Testnet',
      campaign: hex(campaign), instruments: [hex(asset), hex(tx)] }, descriptors: [descriptor, { source: 'MinerInferenceFee' }] }) },
    retainedMint: { cutoff: async () => some(448897) },
    ledger: { instruments: async id => { assert.equal(id.toHex(), asset); return some(descriptor); } },
    assets: { asset: async () => some({}), account: async (id, address) => {
      assert.equal(id.toHex(), asset);
      assert.equal(address, wallet);
      return some({ balance: 900000000000000000n });
    } },
  } };
  const observed = await readAgentVouchers(at, wallet);
  assert.deepEqual(observed, { raw: '900000000000000000', asset, cutoff: 448897 });
  assert.equal(formatVoucherBalance(observed), '0.9');
  at.query.assets.account = async () => ({ isSome: false });
  assert.equal(formatVoucherBalance(await readAgentVouchers(at, wallet)), '0');
  at.query.ledger.instruments = async () => some({ ...descriptor, genesis: hex('wrong') });
  await assert.rejects(readAgentVouchers(at, wallet), { code: 'VOUCHER_LEDGER_UNVERIFIED' });
});

test('the recovery call depends on the actual phase and the strict finalized deadline', () => {
  const open = { openedAt: 461909, sla: { maxDuration: 1200 }, state: { isOpen: true } };
  assert.equal(channelRecoveryState(open, 463109).method, null);
  assert.equal(channelRecoveryState(open, 476328).method, 'timeout');
  const pending = { state: { isPendingAck: true, asPendingAck: { ackDeadline: 462502 } } };
  assert.equal(channelRecoveryState(pending, 462502).method, null);
  assert.equal(channelRecoveryState(pending, 462503).method, 'expireForceOpen');
  const settling = { state: { isSettling: true, asSettling: { challengeEnd: 10 } } };
  assert.equal(channelRecoveryState(settling, 11).method, 'finalize');
});

test('RPC can recover an expired open without FLOP Scan and finds a finalized refund after submission', async () => {
  const intent = { channelId, agent: wallet, miner, nonce: '9', escrow: '1000000000000000000' };
  let channel = some({ agent: wallet, miner, nonce: 9n, escrow: 10n ** 18n, openedAt: 10, sla: { maxDuration: 20 }, state: { isOpen: true } });
  const api = {
    rpc: { chain: {
      getHeader: async () => ({ number: { toNumber: () => 32 } }),
      getBlockHash: async height => height,
      getBlock: async () => ({ block: { extrinsics: [{ hash: hex(tx) }] } }),
    } },
    query: {
      computeChannel: { channels: { at: async () => channel } },
      system: { events: { at: async height => height === 32 ? [{
        phase: { isApplyExtrinsic: true, asApplyExtrinsic: { toNumber: () => 0 } },
        event: { section: 'computeChannel', method: 'TimedOutRefunded', data: [hex(channelId)] },
      }] : [] } },
    },
  };
  const options = { intent, canSign: true };
  assert.equal((await observeMiner(api, 'head', options)).method, 'timeout');
  assert.equal((await observeMiner(api, 'head', { ...options, canSign: false })).method, null);
  const recovery = { tx, birth: 32, expires: 96 };
  assert.equal((await observeMiner(api, 'head', { ...options, recovery })).method, undefined);
  channel = { isSome: false };
  assert.deepEqual(await observeMiner(api, 'head', { ...options, recovery }), { refunded: true, tx });
});

test('an absent journaled opening is released only after its era and finalized event scan', async () => {
  let height = 63;
  const api = {
    rpc: { chain: {
      getHeader: async () => ({ number: { toNumber: () => height } }),
      getBlockHash: async block => block,
    } },
    query: {
      computeChannel: { channels: { at: async () => ({ isSome: false }) } },
      system: { events: { at: async () => [] } },
    },
  };
  const options = { intent: { channelId }, nextBlock: 60, opening: { birth: 32, expires: 64 } };
  assert.equal((await observeMiner(api, 'head', options)).waiting, true);
  height = 65;
  assert.deepEqual(await observeMiner(api, 'head', options), { unopened: true });
});
