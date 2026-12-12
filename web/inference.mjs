import { createPrivateKey } from 'node:crypto';
import { isIP } from 'node:net';
import { accountBytes, GENESIS, RPC, TestnetError } from './testnet.mjs';
import { availableEscrow, flopRaw, describeEscrow, walletFloors } from './inference-budget.mjs';
import { mailbox, mesh, sdkModule } from './signed-offer-discovery.mjs';

const FLOP = 10n ** 18n;
const precisions = ['FP32', 'FP16', 'BF16', 'INT8', 'INT4', 'Mixed'];
const offerSources = new Map([
  ['Ambitious Labs', 'https://ambitiouslabs.duckdns.org'],
  ['GPUPark', 'https://gpupark.xyz'],
  ['FLOP Mesh', mesh],
  ['Bitscale.vc', 'https://hayesfloptribe.com'],
]);
const prompts = [
  'Explain how to verify a downloaded file with a checksum in three sentences.',
  'Summarize what a blockchain genesis hash identifies.',
  'List three ways to reduce unnecessary power use on a laptop.',
];

function aboveOpeningCeiling(fee, ceiling) {
  return ceiling != null && fee > (ceiling === 0 ? 0n : flopRaw(ceiling));
}

export function inferenceSettings(body) {
  accountBytes(body.miner);
  const endpoint = new URL(body.endpoint);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || !endpoint.hostname.includes('.') ||
      isIP(endpoint.hostname) || /\.(?:local|internal|localhost)$/i.test(endpoint.hostname)) {
    throw new Error('Use the independent miner’s public HTTPS session URL.');
  }
  if (typeof body.model !== 'string' || !/^[a-z0-9][a-z0-9_.\/-]{1,127}$/i.test(body.model)) {
    throw new Error('Enter the exact model slug published by the miner.');
  }
  return { miner: body.miner, endpoint: endpoint.href, model: body.model };
}

export async function probeMiner(settings) {
  let probe;
  try {
    probe = await fetch(settings.endpoint.replace(/\/$/, '') + '/session/info', {
      redirect: 'error', signal: AbortSignal.timeout(8000),
    });
  } catch {
    throw new TestnetError('MINER_UNREACHABLE', 'The configured miner could not be reached over HTTPS.');
  }
  await probe.body?.cancel();
  if (!probe.ok && ![401, 403].includes(probe.status)) {
    throw new TestnetError('MINER_HTTP_' + probe.status, `The miner’s session endpoint returned HTTP ${probe.status}.`);
  }
  return probe.status;
}

// The pinned SDK's runtime port supplies registry verification, signed offers,
// and the worker protocol. Use our submitter to save the exact opening before broadcast.
async function directRuntime(options) {
  const url = new URL('./compute-channel/direct-session-chain.js', import.meta.resolve('@flop-labs/sdk'));
  const { createDirectSessionRuntime } = await import(url);
  return createDirectSessionRuntime(options);
}

export function journaledOpening({ sdk, api, signer, settings, options, minimum, route, submitter }) {
  const prefix = route === 'offer' ? 'Signed offer' : 'Force-open';
  return async (pallet, method, args) => {
    if (pallet !== 'computeChannel' || !['forceOpen', 'openChannelWithOffer', 'openChannelWithProfiledOffer'].includes(method)) {
      return submitter.submit(pallet, method, args);
    }
    const escrow = BigInt(route === 'offer' ? args[5] : args[7]);
    const nonce = BigInt(route === 'offer' ? args[0].nonce : args[8]);
    const channelId = sdk.computeChannel.channelIdV1(api.genesisHash.toU8a(), accountBytes(signer.address),
      accountBytes(settings.miner), nonce);
    const intent = {
      agent: signer.address, miner: settings.miner, model: settings.model, route,
      channelId: '0x' + Buffer.from(channelId).toString('hex'), nonce: String(nonce), escrow: String(escrow),
    };
    const prepared = await submitter.prepare(pallet, method, args, async (at, bytes) => {
      if ((options.singleSession || options.sessionOffer) && route === 'offer') {
        const [used, block] = await Promise.all([
          at.query.computeChannel.usedOfferNonces(settings.miner, nonce), at.query.system.number(),
        ]);
        if (used.isSome) throw new TestnetError('MINER_OFFER_USED', 'Another buyer used this signed offer before submission.');
        if (BigInt(args[0].expiry) <= BigInt(block.toString())) {
          throw new TestnetError('MINER_OFFER_EXPIRED', 'This signed offer expired before submission.');
        }
      }
      const [account, quote] = await Promise.all([
        at.query.system.account(signer.address), at.call.transactionPaymentApi.queryInfo(bytes, bytes.length),
      ]);
      const { free, escrowFloor, feeFloor } = walletFloors(account, at.consts.balances.existentialDeposit);
      const fee = BigInt(quote.partialFee.toString());
      const amount = escrow + escrowFloor;
      const needed = fee + (fee > 0n && feeFloor > amount ? feeFloor : amount);
      options.onQuote?.(describeEscrow(prefix, free, minimum, free < needed ? 0n : escrow, fee));
      if (aboveOpeningCeiling(fee, options.openingFeeCeiling)) {
        throw new TestnetError('INFERENCE_OPENING_FEE_LIMIT', 'The latest opening fee quote exceeds the configured ceiling.');
      }
      if (free < needed) throw new TestnetError('INFERENCE_FEE_WAIT', prefix + ' and its latest opening fee exceed the finalized balance.');
    });
    if (!options.active()) throw new TestnetError('INFERENCE_STOPPED', 'Runner stopped before opening the channel.');
    await options.prepare(intent, Number(prepared.eraBirth), {
      tx: prepared.txHash, birth: Number(prepared.eraBirth), expires: Number(prepared.eraBirth + prepared.eraPeriod),
    });
    try {
      return await prepared.send();
    } catch (error) {
      if (error instanceof sdk.FinalizedTransactionError && error.txHash === prepared.txHash) {
        await options.openRejected?.(intent);
        throw new TestnetError('MINER_OPEN_REJECTED', prefix + ' was rejected on chain. ' + error.message);
      }
      throw error;
    }
  };
}

async function requestMinerOffer({ computeChannel }, api, identity, settings, budget, checkEndpoint) {
  await checkEndpoint?.(settings.endpoint);
  const { cappedOfferText, offerFromRow } = await sdkModule('compute-channel/offer-row');
  try {
    const response = await fetch(settings.endpoint.replace(/\/$/, '') + '/session/offer', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const body = await cappedOfferText(response, 32_768);
    if (!body) return null;
    const signed = offerFromRow(JSON.parse(body));
    if (!Buffer.from(identity.modelHash).equals(signed.offer.modelHash) || signed.offer.precision !== identity.precision) return null;
    return (await offerIsCurrent(computeChannel, api, settings.miner, budget, signed)) ? signed : null;
  } catch {
    return null;
  }
}

async function offerIsCurrent(computeChannel, api, address, budget, { offer, minerSignature }) {
  const head = await api.rpc.chain.getFinalizedHead();
  const [at, header] = await Promise.all([api.at(head), api.rpc.chain.getHeader(head)]);
  const miner = accountBytes(address);
  if (offer.forward || !miner.equals(accountBytes(offer.miner)) || offer.minEscrow > budget || offer.maxTurns < 1 ||
      offer.maxTurns > Number(at.consts.computeChannel.maxSettlementTurns.toString()) || offer.maxDuration <= 0n ||
      offer.expiry <= BigInt(header.number.toString()) || offer.feeProfile !== await computeChannel.newSessionOfferFeeProfile(at)) return false;
  await computeChannel.ready();
  if (!computeChannel.verify(miner, computeChannel.sessionOfferMessage(api.genesisHash.toU8a(), offer), minerSignature)) return false;
  return (await at.query.computeChannel.usedOfferNonces(address, offer.nonce)).isSome === false;
}

const modelMatches = (slug, name) => slug.toLowerCase() === name.toLowerCase() ||
  slug.split('/').at(-1).toLowerCase() === name.split('/').at(-1).toLowerCase();

export async function verifyOfferedMiner({ computeChannel, api, at, settings, offer, fetcher = fetch }) {
  const { chainText } = await sdkModule('chain-text');
  const registry = at.query.modelRegistry;
  const [raw, allowed, measured, evidence] = await Promise.all([
    registry.models(offer.modelHash),
    registry.allowedDecodePolicies(offer.modelHash),
    registry.measuredRoots(offer.modelHash, precisions[offer.precision]),
    computeChannel.requestSessionInfoProof(settings.endpoint.replace(/\/$/, ''), fetcher, AbortSignal.timeout(8_000)),
  ]);
  if (!raw.isSome || !allowed.isSome || !measured.isSome) {
    throw new TestnetError('MINER_MODEL_UNVERIFIED', 'The offer model has no verified Testnet registry identity.');
  }
  const model = raw.unwrap();
  const registryModel = chainText(model.modelName);
  const registryVersion = chainText(model.version);
  const wire = evidence.proof?.model_identity;
  const decodePolicyHash = Array.from(allowed.unwrap(), policy => policy.toU8a(true))
    .find(policy => Buffer.from(policy).toString('hex') === wire?.decode_policy_hash);
  const hash = '0x' + Buffer.from(offer.modelHash).toString('hex');
  if (model.status.toString() !== 'Verified' || !Array.from(model.supportedPrecisions).some(p => p.toString() === precisions[offer.precision]) ||
      (settings.model !== hash && !modelMatches(settings.model, registryModel)) || !decodePolicyHash ||
      typeof wire?.requested_slug !== 'string' || !modelMatches(wire.requested_slug, registryModel) ||
      typeof wire.backend_model_name !== 'string') {
    throw new TestnetError('MINER_MODEL_UNVERIFIED', 'The miner’s ready proof does not match the verified offer model and policy.');
  }
  const modelIdentity = { requestedSlug: wire.requested_slug, registryModel, registryVersion, modelHash: offer.modelHash,
    measuredRoot: measured.unwrap().toU8a(true), decodePolicyHash, precision: offer.precision, backendModelName: wire.backend_model_name };
  computeChannel.verifyProvenSessionInfo(evidence, {
    genesisHash: api.genesisHash.toU8a(), account: accountBytes(settings.miner), minerAddress: settings.miner,
    enclaveKey: offer.enclaveKey, modelIdentity,
  });
  if (settings.advertisedModelHash) {
    const { modelIdentityHash } = await sdkModule('miner-admission');
    if (!Buffer.from(settings.advertisedModelHash).equals(modelIdentityHash(modelIdentity))) {
      throw new TestnetError('MINER_MODEL_UNVERIFIED', 'The signed endpoint ad and ready proof describe different model identities.');
    }
  }
  return modelIdentity;
}

async function chooseOffer(sdk, api, identity, settings, budget, checkEndpoint) {
  const operator = offerSources.get(settings.operator);
  const sources = operator ? [mailbox, operator] : [mailbox];
  const results = await Promise.allSettled(sources.map(indexerUrl => sdk.listDirectSessionOffers({
    api, indexerUrl, miner: settings.miner, modelHash: identity.modelHash, precision: identity.precision, maxFlop: budget,
  })));
  const offer = results.flatMap(result => result.status === 'fulfilled' ? result.value.offers : [])
    .sort((a, b) => a.offer.minEscrow < b.offer.minEscrow ? -1 : a.offer.minEscrow > b.offer.minEscrow ? 1 : 0)[0];
  return offer ?? requestMinerOffer(sdk, api, identity, settings, budget, checkEndpoint);
}

export async function loadBurnerSigner(key) {
  if (typeof key.sign === 'function') return key;
  const [{ Keyring }, { cryptoWaitReady }] = await Promise.all([
    import('@polkadot/keyring'), import('@polkadot/util-crypto'),
  ]);
  await cryptoWaitReady();
  const seed = Buffer.from(createPrivateKey(key).export({ format: 'jwk' }).d, 'base64url');
  try {
    return new Keyring({ type: 'ed25519', ss58Format: 42 }).addFromSeed(seed);
  } finally {
    seed.fill(0);
  }
}

export async function runInference(settings, key, options) {
  const [sdk, signer] = await Promise.all([import('@flop-labs/sdk'), loadBurnerSigner(key)]);
  const { FlopClient, runDirectSession, computeChannel, getDirectSessionDiagnostics } = sdk;
  if (accountBytes(signer.address).equals(accountBytes(settings.miner))) {
    throw new Error('Choose a miner account independent of the laptop wallet.');
  }
  const client = await FlopClient.createWithKeypair(RPC.replace('https:', 'wss:'), signer, { expectedGenesisHash: GENESIS })
    .catch(error => {
      if (!error.message.startsWith('RPC unreachable:')) throw error;
      throw new TestnetError('INFERENCE_RPC_UNREACHABLE', 'The testnet RPC could not be reached to check the wallet balance.');
    });
  try {
    const api = client.api;
    const head = await api.rpc.chain.getFinalizedHead();
    const at = await api.at(head);
    const { free, escrowFloor, feeFloor } = walletFloors(await at.query.system.account(signer.address), at.consts.balances.existentialDeposit);
    const budget = options.useWalletBalance ? free - escrowFloor : flopRaw(options.cost);
    if (budget <= 0n) return { needsFunds: true };
    if (!options.useWalletBalance && free < budget + escrowFloor) return { needsFunds: true };
    const route = options.via ?? 'force';
    let identity;
    let offer = route === 'offer' ? options.sessionOffer : null;
    if (offer) {
      if (!(await offerIsCurrent(computeChannel, api, settings.miner, budget, offer))) return { noOffer: true };
      await options.checkEndpoint?.(settings.endpoint);
      try {
        identity = await verifyOfferedMiner({ computeChannel, api, at, settings, offer: offer.offer });
      } catch (error) {
        if (error instanceof TestnetError) throw error;
        throw new TestnetError('MINER_UNREACHABLE', 'The miner could not prove it was ready for this signed offer.');
      }
    }
    const model = identity?.requestedSlug ?? settings.model;
    const chat = {
      version: 'flop.chat-turn.v2', model, max_tokens: 128,
      messages: [{ role: 'user', content: options.prompt ?? prompts[options.index % prompts.length] }],
    };
    const config = { ...settings, model, api, signer, chat, via: route,
      ...(route === 'force' ? { maxDurationSeconds: 1200 } : {}) };
    const runtime = await directRuntime(config);
    identity ??= await runtime.resolveIdentity();
    if (route === 'offer' && !offer) offer = await chooseOffer(sdk, api, identity, settings, budget, options.checkEndpoint);
    if (route === 'offer' && !offer) return { noOffer: true };
    const minimum = offer ? offer.offer.minEscrow : settings.minimum == null ? 1n : flopRaw(settings.minimum);
    const tx = api.tx.computeChannel;
    const placeholder = '0x' + '00'.repeat(32);
    const signature = '0x' + '00'.repeat(64);
    const opening = amount => {
      if (!offer) return tx.forceOpen(settings.miner, identity.modelHash, identity.measuredRoot, identity.decodePolicyHash,
        identity.precision, placeholder, { max_turns: 1, max_duration: String(runtime.maxDuration), reattest_every: 1 },
        amount, '18446744073709551615');
      const signed = offer.offer;
      const args = [computeChannel.toExtrinsicSessionOffer(signed), offer.minerSignature, identity.measuredRoot,
        identity.decodePolicyHash, placeholder, amount, signature, 'Standard'];
      return signed.feeProfile === undefined ? tx.openChannelWithOffer(...args)
        : tx.openChannelWithProfiledOffer(...args, signed.feeProfile);
    };
    const feeFor = async amount => BigInt((await opening(amount).paymentInfo(signer)).partialFee.toString());
    const floor = minimum > 0n ? minimum : 1n;
    const fee = await feeFor(options.useWalletBalance ? floor : budget);
    const affordable = options.useWalletBalance
      ? await availableEscrow(free, escrowFloor, floor, feeFor, 0n) : budget;
    const escrow = affordable >= floor && free >= fee + (feeFloor > affordable + escrowFloor ? feeFloor : affordable + escrowFloor)
      ? affordable : 0n;
    options.onQuote?.(describeEscrow(offer ? 'Signed offer' : 'Force-open', free, minimum, escrow, fee));
    if (!escrow) return { needsFunds: true };
    if (!options.active()) return null;
    await options.checkEndpoint?.(settings.endpoint);
    await probeMiner(settings);
    if (offer && options.singleSession && !options.sessionOffer) {
      try {
        await computeChannel.ready();
        identity = await verifyOfferedMiner({ computeChannel, api, at, settings, offer: offer.offer });
      } catch (error) {
        if (error instanceof TestnetError) throw error;
        throw new TestnetError('MINER_UNREACHABLE', 'The miner could not prove it was ready for this signed offer.');
      }
    }
    options.onReachable?.();
    if (!options.active()) return null;
    const submitter = new computeChannel.FlopChainSubmitter(api, signer, true);
    const submit = journaledOpening({ sdk, api, signer, settings, options, minimum, route, submitter });
    runtime.chain = new computeChannel.ComputeChannelChainClient({ submit });
    runtime.resolveIdentity = async () => identity;
    runtime.offers = async () => offer ? [offer] : [];
    const result = await runDirectSession({
      ...config, maxFlop: escrow,
      onVerified: (receipt, settlement) => options.verify(receipt, settlement, computeChannel.renderDirectChat(receipt, chat).content),
    }, runtime);
    const { settlement } = result;
    if (typeof settlement.minerPaid !== 'bigint' || typeof settlement.burned !== 'bigint') {
      throw new Error('Settlement is posted but has not finalized. Review the channel before spending again.');
    }
    const payouts = settlement.minerPaid + settlement.burned;
    if (settlement.minerPaid < 0n || settlement.burned < 0n || payouts > escrow || !/^0x[0-9a-f]{64}$/i.test(result.settleTx)) {
      throw new Error('The SDK returned an unexpected settlement. Review the channel before spending again.');
    }
    const spent = settlement.cooperative ? escrow : payouts;
    return { spent: Number(spent) / Number(FLOP), minerPaid: Number(settlement.minerPaid) / Number(FLOP),
      channel: '0x' + Buffer.from(result.channelId).toString('hex'), tx: result.settleTx, output: result.reply };
  } catch (error) {
    if (error.code === 'INFERENCE_STOPPED') return null;
    const openingError = error.cause?.code ? error.cause : error;
    if (openingError.code === 'INFERENCE_OPENING_FEE_LIMIT') return { feeLimited: true };
    if (openingError.code === 'INFERENCE_FEE_WAIT') return { needsFunds: true };
    if (['MINER_OFFER_USED', 'MINER_OFFER_EXPIRED'].includes(openingError.code)) return { noOffer: true };
    if (openingError.code === 'MINER_OPEN_REJECTED') throw openingError;
    const diagnostics = getDirectSessionDiagnostics(error);
    if (!diagnostics) {
      if (/finalized head is .* old|finality lags too far behind|finalized block's timestamp is unreadable/i.test(error.message)) {
        throw new TestnetError('INFERENCE_RPC_UNREACHABLE', 'The SDK could not verify fresh Testnet finality for an opening. It will check again.');
      }
      if (error.message.startsWith('named miner has no active calibration')) {
        throw new TestnetError('MINER_UNCALIBRATED', 'The miner has no active finalized calibration.');
      }
      if (error.message.startsWith('model must resolve to one verified registry identity')) {
        throw new TestnetError('MINER_MODEL_UNVERIFIED', 'The miner’s model could not be matched to a unique verified registry entry.');
      }
      throw error;
    }
    const { failure, recovery } = diagnostics;
    const refunded = recovery.outcome === 'confirmed' && ['FORCE_OPEN_EXPIRED', 'TIMED_OUT_REFUNDED'].includes(recovery.code);
    const detail = `Direct miner ${failure.stage} failed (${failure.code}). ` + (refunded
      ? 'Testnet confirmed the escrow refund. Transaction fees may still apply.'
      : `Recovery ${recovery.stage} reported ${recovery.outcome} (${recovery.code}). Review the saved channel before spending again.`);
    throw Object.assign(new TestnetError(failure.code, detail), { refunded });
  } finally {
    await client.disconnect();
  }
}
