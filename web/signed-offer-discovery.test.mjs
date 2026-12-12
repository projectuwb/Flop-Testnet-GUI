import assert from 'node:assert/strict';
import test from 'node:test';
import { computeChannel } from '@flop-labs/sdk';
import { Keyring } from '@polkadot/keyring';
import { verifyOfferedMiner } from './inference.mjs';
import { MinerDirectory } from './miner-directory.mjs';
import { sdkModule } from './signed-offer-discovery.mjs';
import { GENESIS } from './testnet.mjs';

const genesis = Buffer.from(GENESIS.slice(2), 'hex');
const raw = Buffer.alloc(32, 9);
const policy = Buffer.alloc(32, 4);
const root = Buffer.alloc(32, 5);
const wireHex = value => '0x' + Buffer.from(value).toString('hex');
const modelIdentity = { requestedSlug: 'qwen/qwen3-8b', registryModel: 'qwen/qwen3-8b', registryVersion: '1',
  backendModelName: 'Qwen/Qwen3-8B', modelHash: raw, measuredRoot: root, decodePolicyHash: policy, precision: 2 };

async function peers() {
  await computeChannel.ready();
  const keyring = new Keyring({ type: 'sr25519', ss58Format: 42 });
  const miner = keyring.addFromSeed(Buffer.alloc(32, 1));
  const wallet = keyring.addFromSeed(Buffer.alloc(32, 2));
  const enclave = keyring.addFromSeed(Buffer.alloc(32, 3));
  const admission = await sdkModule('miner-admission');
  return { miner, wallet, enclave, admission };
}

function offerRow(miner, enclave, minEscrow = 500000000000000000n) {
  const offer = { miner: miner.address, enclaveKey: enclave.publicKey, modelHash: raw, minEscrow, precision: 2,
    maxTurns: 1, maxDuration: 500n, reattestEvery: 1, capacityHint: 1, expiry: 2000000n, nonce: 123n, feeProfile: 1 };
  const { minerSignature } = computeChannel.signSessionOffer(genesis, offer, miner);
  const wire = { ...offer, modelHash: wireHex(raw), enclaveKey: wireHex(enclave.publicKey), minEscrow: String(minEscrow),
    maxDuration: String(offer.maxDuration), expiry: String(offer.expiry), nonce: String(offer.nonce) };
  return { offer, row: { offer: wire, minerSignature: wireHex(minerSignature) } };
}

test('offer discovery prioritizes affordable signed offers and checks authenticated endpoint ads', async () => {
  const { miner, wallet, enclave, admission } = await peers();
  const { row } = offerRow(miner, enclave);
  const endpoint = 'https://m05-flop.quantnode.xyz:8443';
  const ad = admission.signMinerEndpointAd(miner, { genesisHash: genesis, enclaveKey: enclave.publicKey, endpoint,
    modelIdentityHash: admission.modelIdentityHash(modelIdentity), issuedAtMs: Date.now() });
  const rows = [{ ...row, endpoint: 'https://example.org', endpointAd: { ...ad, endpoint: 'https://example.org' } },
    { ...row, endpointAd: ad }, { ...row, minerSignature: wireHex(Buffer.alloc(64)) },
    { ...offerRow(wallet, enclave).row, endpointAd: ad }, offerRow(miner, enclave, 800000000000000000n).row];
  const fetcher = async url => url.startsWith('https://flopmesh.com/')
    ? new Response('', { status: 503 }) : Response.json({ data: rows });
  const directory = new MinerDirectory(fetcher);
  const result = await directory.signedCandidates(600000000000000000n, wallet.address);
  assert.equal(result.offers, 1);
  assert.deepEqual(result.unavailable, ['FLOP Mesh']);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].endpoint, endpoint + '/');
  assert.equal(result.candidates[0].sessionOffer.offer.minEscrow, 500000000000000000n);
  assert.ok(!directory.entries.some(entry => entry.miner === miner.address));

  const known = new MinerDirectory(async () => Response.json({ data: [{ ...row, endpoint: 'https://example.org' }] }));
  known.entries = [{ miner: miner.address, model: modelIdentity.registryModel, endpoint: endpoint + '/' }];
  assert.equal((await known.signedCandidates(600000000000000000n, wallet.address)).candidates[0].endpoint, endpoint + '/');
});

test('readiness binds the miner’s signed backend name and allowed model policy to the selected offer', async () => {
  const { miner, enclave, admission } = await peers();
  const { offer } = offerRow(miner, enclave);
  const some = value => ({ isSome: true, unwrap: () => value });
  const codec = value => ({ toU8a: () => value });
  const at = { query: { modelRegistry: {
    models: async () => some({ modelName: modelIdentity.registryModel, version: '1', status: 'Verified', supportedPrecisions: ['BF16'] }),
    allowedDecodePolicies: async () => some([codec(Buffer.alloc(32, 3)), codec(policy)]),
    measuredRoots: async () => some(codec(root)),
  } } };
  const api = { genesisHash: { toU8a: () => genesis } };
  const settings = { miner: miner.address, model: wireHex(raw), endpoint: 'https://m05-flop.quantnode.xyz:8443/',
    advertisedModelHash: admission.modelIdentityHash(modelIdentity) };
  const options = { computeChannel, api, at, settings, offer,
    fetcher: async (url, init) => {
      assert.equal(url, settings.endpoint + 'session/info-proof');
      const { challenge } = JSON.parse(init.body);
      return Response.json(admission.signSessionInfo(enclave, Buffer.from(challenge, 'hex'), {
        genesisHash: genesis, account: miner.publicKey, modelIdentity, ready: true, image: { version: '', revision: '' },
      }));
    } };
  assert.equal((await verifyOfferedMiner(options)).backendModelName, 'Qwen/Qwen3-8B');
  await assert.rejects(verifyOfferedMiner({ ...options,
    settings: { ...settings, advertisedModelHash: Buffer.alloc(32, 8) } }), { code: 'MINER_MODEL_UNVERIFIED' });
});
