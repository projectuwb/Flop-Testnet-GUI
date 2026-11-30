import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepareDependencies } from './launch-windows.mjs';
import { createBalanceReader, WalletBalance } from './wallet-balance.mjs';
import { GENESIS } from './testnet.mjs';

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
