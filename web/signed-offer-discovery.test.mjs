import assert from 'node:assert/strict';
import test from 'node:test';
import { computeChannel } from '@flop-labs/sdk';
import { Keyring } from '@polkadot/keyring';
import { offerRejection, tryDiscoveredOffers, verifyOfferedMiner } from './inference.mjs';
import { checkPublicMinerHost, MinerDirectory } from './miner-directory.mjs';
import { sdkModule } from './signed-offer-discovery.mjs';
import { GENESIS, TestnetError } from './testnet.mjs';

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

function offerRow(miner, enclave, minEscrow = 500000000000000000n, nonce = 123n) {
  const offer = { miner: miner.address, enclaveKey: enclave.publicKey, modelHash: raw, minEscrow, precision: 2,
    maxTurns: 1, maxDuration: 500n, reattestEvery: 1, capacityHint: 1, expiry: 2000000n, nonce, feeProfile: 1 };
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
    { ...offerRow(miner, enclave, 550000000000000000n, 124n).row, endpointAd: ad },
    { ...offerRow(wallet, enclave).row, endpointAd: ad }, offerRow(miner, enclave, 800000000000000000n).row];
  const fetcher = async url => url.startsWith('https://flopmesh.com/')
    ? new Response('', { status: 503 }) : Response.json({ data: rows });
  const directory = new MinerDirectory(fetcher);
  const result = await directory.signedCandidates(600000000000000000n, wallet.address);
  assert.equal(result.offers, 2);
  assert.deepEqual(result.unavailable, ['FLOP Mesh']);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].endpoint, endpoint + '/');
  assert.deepEqual(result.candidates[0].sessionOffers.map(({ sessionOffer }) => sessionOffer.offer.nonce), [123n, 124n]);
  assert.ok(!directory.entries.some(entry => entry.miner === miner.address));

  const known = new MinerDirectory(async () => Response.json({ data: [{ ...row, endpoint: 'https://example.org' }] }));
  known.entries = [{ miner: miner.address, model: modelIdentity.registryModel, endpoint: endpoint + '/' }];
  assert.equal((await known.signedCandidates(600000000000000000n, wallet.address)).candidates[0].endpoint, endpoint + '/');
});

test('signed aliases are accepted while the challenge, offer key and finalized model proof remain bound', async () => {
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
  const signedModel = { ...modelIdentity, requestedSlug: 'worker/chat-alias', registryModel: 'operator/served-alias' };
  const settings = { miner: miner.address, model: 'directory/old-label', endpoint: 'https://m05-flop.quantnode.xyz:8443/',
    advertisedModelHash: admission.modelIdentityHash(signedModel) };
  let servedModel = signedModel;
  let ready = true;
  let replay = false;
  const options = { computeChannel, api, at, settings, offer,
    fetcher: async (url, init) => {
      assert.equal(url, settings.endpoint + 'session/info-proof');
      const { challenge } = JSON.parse(init.body);
      return Response.json(admission.signSessionInfo(enclave, replay ? Buffer.alloc(32) : Buffer.from(challenge, 'hex'), {
        genesisHash: genesis, account: miner.publicKey, modelIdentity: servedModel, ready, image: { version: '', revision: '' },
      }));
    } };
  assert.deepEqual(await verifyOfferedMiner(options), signedModel);
  await assert.rejects(verifyOfferedMiner({ ...options,
    settings: { ...settings, advertisedModelHash: Buffer.alloc(32, 8) } }), { code: 'MINER_PROOF_AD' });
  await assert.rejects(verifyOfferedMiner({ ...options,
    offer: { ...offer, enclaveKey: Buffer.alloc(32, 8) } }), { code: 'MINER_PROOF_PEER' });
  servedModel = { ...signedModel, decodePolicyHash: Buffer.alloc(32, 8) };
  await assert.rejects(verifyOfferedMiner(options), { code: 'MINER_PROOF_POLICY' });
  servedModel = { ...signedModel, measuredRoot: Buffer.alloc(32, 8) };
  await assert.rejects(verifyOfferedMiner(options), { code: 'MINER_PROOF_ROOT' });
  servedModel = signedModel;
  ready = false;
  await assert.rejects(verifyOfferedMiner(options), { code: 'MINER_PROOF_UNREADY' });
  ready = true;
  replay = true;
  await assert.rejects(verifyOfferedMiner(options), { code: 'MINER_PROOF_SIGNATURE' });
});

test('used offers are skipped in favor of another nonce, while a saved opening blocks rotation', async () => {
  const { miner, enclave } = await peers();
  const first = offerRow(miner, enclave);
  const second = offerRow(miner, enclave, 550000000000000000n, 124n);
  const candidates = [first, second].map(({ row, offer }) => ({ miner: miner.address,
    sessionOffer: { offer, minerSignature: Buffer.from(row.minerSignature.slice(2), 'hex') } }));
  const seen = [];
  const options = { active: () => true, prepare: async () => {}, onOfferRejected: (candidate, error) => {
    seen.push([candidate.sessionOffer.offer.nonce, error.code]);
  } };
  const at = { query: { validators: { inferenceFeeStatus: async () => ({ type: 'Ready' }) },
    computeChannel: { usedOfferNonces: async (_, nonce) => ({ isSome: nonce === 123n }) } },
  consts: { computeChannel: { maxSettlementTurns: 4 } } };
  const api = { genesisHash: { toU8a: () => genesis } };
  const paid = { minerPaid: 0.51 };
  assert.deepEqual(await tryDiscoveredOffers(candidates, options, async candidate => {
    const error = await offerRejection(computeChannel, api, at, { number: 1200000 }, miner.address,
      600000000000000000n, candidate.sessionOffer);
    return error ? { noOffer: true, rejection: error } : paid;
  }), paid);
  assert.deepEqual(seen, [[123n, 'MINER_OFFER_USED']]);
  let tried = 0;
  await assert.rejects(tryDiscoveredOffers(candidates, options, async (_, limits) => {
    tried++;
    await limits.prepare();
    throw new TestnetError('MINER_PROOF_UNAVAILABLE', 'Connection lost after saving the opening.');
  }), { code: 'MINER_PROOF_UNAVAILABLE' });
  assert.equal(tried, 1);
});

test('public dual-stack workers pass the DNS guard and non-public answers are blocked', async () => {
  const endpoint = 'https://worker.example.com/';
  const a = { family: 4, address: '8.8.8.8' };
  const aaaa = { family: 6, address: '2606:4700:4700::1111' };
  await checkPublicMinerHost(endpoint, async () => [a, aaaa]);
  for (const address of ['::1', '::ffff:8.8.8.8', '2002:7f00:1::', 'fd00::abcd', '2001:db8::1']) {
    await assert.rejects(checkPublicMinerHost(endpoint, async () => [a, { family: 6, address }]), { code: 'MINER_UNREACHABLE' });
  }
});
