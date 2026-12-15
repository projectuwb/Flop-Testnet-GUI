import { createPrivateKey } from 'node:crypto';
import { isIP } from 'node:net';
import { accountBytes, GENESIS, RPC, TestnetError, testnetRpcDisconnected } from './testnet.mjs';
import { availableEscrow, flopRaw, describeEscrow, formatFlopRaw, walletFloors } from './inference-budget.mjs';
import { compareSignedOffers, mailbox, mesh, sdkModule } from './signed-offer-discovery.mjs';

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

function openingFeeLimit(fee, ceiling) {
  if (ceiling != null && fee > (ceiling === 0 ? 0n : flopRaw(ceiling))) {
    const openingFee = formatFlopRaw(fee);
    return Object.assign(new TestnetError('INFERENCE_OPENING_FEE_LIMIT',
      `The opening fee quote of ${openingFee} test FLOP exceeds your ${ceiling} test FLOP ceiling.`), { openingFee });
  }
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
      if (route === 'offer') {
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
      const feeLimit = openingFeeLimit(fee, options.openingFeeCeiling);
      options.onQuote?.(describeEscrow(prefix, free, minimum, feeLimit || free < needed ? 0n : escrow, fee));
      if (feeLimit) throw feeLimit;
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
  let signed;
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
    signed = offerFromRow(JSON.parse(body));
    if (!Buffer.from(identity.modelHash).equals(signed.offer.modelHash) || signed.offer.precision !== identity.precision) return null;
  } catch {
    return null;
  }
  const head = await api.rpc.chain.getFinalizedHead();
  const [at, header] = await Promise.all([api.at(head), api.rpc.chain.getHeader(head)]);
  return await offerRejection(computeChannel, api, at, header, settings.miner, budget, signed) ? null : signed;
}

export async function offerRejection(computeChannel, api, at, header, address, budget, { offer, minerSignature }) {
  const miner = accountBytes(address);
  if (offer.forward || !miner.equals(accountBytes(offer.miner)) || offer.maxTurns < 1 ||
      offer.maxTurns > Number(at.consts.computeChannel.maxSettlementTurns.toString()) || offer.maxDuration <= 0n) {
    return new TestnetError('MINER_OFFER_TERMS', 'The signed terms do not describe a supported spot session for this miner.');
  }
  if (offer.minEscrow > budget) return new TestnetError('MINER_OFFER_ESCROW', 'The signed minimum exceeds the requested escrow.');
  if (offer.expiry <= BigInt(header.number.toString())) {
    return new TestnetError('MINER_OFFER_EXPIRED', `The offer expired at block ${offer.expiry}.`);
  }
  if (offer.feeProfile !== await computeChannel.newSessionOfferFeeProfile(at)) {
    return new TestnetError('MINER_OFFER_FEE_PROFILE', 'The signed offer uses a fee profile the current runtime does not accept.');
  }
  await computeChannel.ready();
  if (!computeChannel.verify(miner, computeChannel.sessionOfferMessage(api.genesisHash.toU8a(), offer), minerSignature)) {
    return new TestnetError('MINER_OFFER_SIGNATURE', 'The offer signature does not verify for this miner on Testnet.');
  }
  if ((await at.query.computeChannel.usedOfferNonces(address, offer.nonce)).isSome) {
    return new TestnetError('MINER_OFFER_USED', 'The finalized chain already shows this offer nonce was used.');
  }
  return null;
}

export async function verifyOfferedMiner({ computeChannel, api, at, settings, offer, fetcher = fetch }) {
  const registry = at.query.modelRegistry;
  const [raw, allowed, measured, evidence] = await Promise.all([
    registry.models(offer.modelHash),
    registry.allowedDecodePolicies(offer.modelHash),
    registry.measuredRoots(offer.modelHash, precisions[offer.precision]),
    computeChannel.requestSessionInfoProof(settings.endpoint.replace(/\/$/, ''), fetcher).catch(error => {
      const status = /^info proof refused: HTTP (\d{3})$/.exec(error.message)?.[1];
      throw new TestnetError('MINER_PROOF_UNAVAILABLE', status ? `The readiness proof endpoint returned HTTP ${status}.`
        : 'The miner did not return a readable readiness proof over HTTPS.');
    }),
  ]);
  if (!raw.isSome || !allowed.isSome || !measured.isSome) {
    throw new TestnetError('MINER_MODEL_UNVERIFIED', 'The offer model has no verified Testnet registry identity.');
  }
  const model = raw.unwrap();
  const wire = evidence.proof?.model_identity;
  const hex = bytes => Buffer.from(bytes).toString('hex');
  if (!wire || typeof wire.requested_slug !== 'string' || !wire.requested_slug.trim() ||
      typeof wire.registry_model !== 'string' || typeof wire.registry_version !== 'string' || typeof wire.backend_model_name !== 'string') {
    throw new TestnetError('MINER_PROOF_FORMAT', 'The signed readiness response is missing model identity fields.');
  }
  if (evidence.proof.genesis_hash !== hex(api.genesisHash.toU8a()) ||
      evidence.proof.account_id !== hex(accountBytes(settings.miner)) || evidence.proof.enclave_key !== hex(offer.enclaveKey)) {
    throw new TestnetError('MINER_PROOF_PEER', 'The readiness response names a different Testnet, miner account, or offer session key.');
  }
  if (wire.model_hash !== hex(offer.modelHash) || wire.precision !== offer.precision) {
    throw new TestnetError('MINER_PROOF_MODEL', 'The readiness response model hash or precision differs from the signed offer.');
  }
  if (model.status.toString() !== 'Verified' || !Array.from(model.supportedPrecisions).some(p => p.toString() === precisions[offer.precision])) {
    throw new TestnetError('MINER_MODEL_UNVERIFIED', 'Testnet has not verified the offered model hash and precision.');
  }
  const measuredRoot = measured.unwrap().toU8a(true);
  if (wire.measured_root !== hex(measuredRoot)) {
    throw new TestnetError('MINER_PROOF_ROOT', 'The miner’s measured model root differs from the finalized registry root.');
  }
  const decodePolicyHash = Array.from(allowed.unwrap(), policy => policy.toU8a(true))
    .find(policy => hex(policy) === wire.decode_policy_hash);
  if (!decodePolicyHash) {
    throw new TestnetError('MINER_PROOF_POLICY', 'The miner’s decode policy is not allowed for this model in the finalized registry.');
  }
  // Model labels are signed by the worker. The offer and the chain bind the hash,
  // precision, measured root and allowed policy, independent of directory spelling.
  const modelIdentity = { requestedSlug: wire.requested_slug, registryModel: wire.registry_model, registryVersion: wire.registry_version,
    modelHash: offer.modelHash, measuredRoot, decodePolicyHash, precision: offer.precision, backendModelName: wire.backend_model_name };
  try {
    computeChannel.verifyProvenSessionInfo(evidence, {
      genesisHash: api.genesisHash.toU8a(), account: accountBytes(settings.miner), minerAddress: settings.miner,
      enclaveKey: offer.enclaveKey, modelIdentity,
    });
  } catch (error) {
    if (error instanceof computeChannel.AuthenticatedMinerUnreadyError) {
      throw new TestnetError('MINER_PROOF_UNREADY', 'The miner signed a current response saying it is not ready.');
    }
    throw new TestnetError('MINER_PROOF_SIGNATURE', 'The readiness signature did not verify for the fresh challenge and offer key.');
  }
  if (settings.advertisedModelHash) {
    const { modelIdentityHash } = await sdkModule('miner-admission');
    if (!Buffer.from(settings.advertisedModelHash).equals(modelIdentityHash(modelIdentity))) {
      throw new TestnetError('MINER_PROOF_AD', 'The signed endpoint ad and readiness proof describe different model identities.');
    }
  }
  return modelIdentity;
}

async function minerOffers(sdk, api, identity, settings, budget, checkEndpoint) {
  const operator = offerSources.get(settings.operator);
  const sources = operator ? [mailbox, operator] : [mailbox];
  const results = await Promise.allSettled(sources.map(indexerUrl => sdk.listDirectSessionOffers({
    api, indexerUrl, miner: settings.miner, modelHash: identity.modelHash, precision: identity.precision, maxFlop: budget,
  })));
  const offers = results.flatMap(result => result.status === 'fulfilled' ? result.value.offers : []);
  if (offers.length) {
    return [...new Map(offers.map(offer => [Buffer.from(offer.minerSignature).toString('hex'), offer])).values()]
      .sort((a, b) => compareSignedOffers(a.offer, b.offer));
  }
  const offer = await requestMinerOffer(sdk, api, identity, settings, budget, checkEndpoint);
  if (!offer) {
    const disconnect = results.find(result => result.status === 'rejected' && testnetRpcDisconnected(result.reason));
    if (disconnect) throw disconnect.reason;
  }
  return offer ? [offer] : [];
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

export async function tryDiscoveredOffers(candidates, options, attempt) {
  let waiting = { noOffer: true };
  for (const candidate of candidates) {
    if (!options.active()) return null;
    let journalStarted = false;
    let result;
    try {
      result = await attempt(candidate, {
        ...options, sessionOffer: candidate.sessionOffer,
        prepare: (...args) => {
          journalStarted = true;
          return options.prepare(...args);
        },
      });
    } catch (error) {
      if (journalStarted || !/^MINER_(?:PROOF_[A-Z]+|MODEL_UNVERIFIED|UNREACHABLE|HTTP_\d+)$/.test(error.code ?? '')) throw error;
      result = { noOffer: true, rejection: error };
    }
    if (!result || !(result.noOffer || result.needsFunds || result.feeLimited)) return result;
    if (journalStarted) throw new TestnetError('INFERENCE_RECOVERY', 'Check the saved opening before trying another offer.');
    if (result.rejection) options.onOfferRejected?.(candidate, result.rejection);
    if (result.feeLimited || (!waiting.feeLimited && (result.needsFunds || !waiting.rejection))) waiting = result;
  }
  return { ...waiting, reported: true };
}

export async function runInference(settings, key, options) {
  const [sdk, signer] = await Promise.all([import('@flop-labs/sdk'), loadBurnerSigner(key)]);
  const { FlopClient } = sdk;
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
    const [at, header] = await Promise.all([api.at(head), api.rpc.chain.getHeader(head)]);
    const verifiedPeers = new Map();
    const attempt = (candidate, limits) => runInferenceAttempt({ sdk, signer, api, at, header, verifiedPeers, settings: candidate, options: limits });
    if (options.via === 'offer' && settings.sessionOffers?.length) {
      return await tryDiscoveredOffers(settings.sessionOffers, options, attempt);
    }
    return await attempt(settings, options);
  } finally {
    await client.disconnect();
  }
}

async function runInferenceAttempt({ sdk, signer, api, at, header, verifiedPeers, settings, options }) {
  const { runDirectSession, computeChannel, getDirectSessionDiagnostics } = sdk;
  try {
    const { free, escrowFloor, feeFloor } = walletFloors(await at.query.system.account(signer.address), at.consts.balances.existentialDeposit);
    const budget = options.useWalletBalance ? free - escrowFloor : flopRaw(options.cost);
    if (budget <= 0n) return { needsFunds: true };
    if (!options.useWalletBalance && free < budget + escrowFloor) return { needsFunds: true };
    const route = options.via ?? 'force';
    let identity;
    const offer = route === 'offer' ? options.sessionOffer : null;
    if (offer) {
      const rejection = await offerRejection(computeChannel, api, at, header, settings.miner, budget, offer);
      if (rejection) return { noOffer: true, rejection };
      const { modelHash, precision, enclaveKey } = offer.offer;
      const proofKey = [settings.endpoint, settings.miner, precision, modelHash, enclaveKey, settings.advertisedModelHash].join('|');
      if (!verifiedPeers.has(proofKey)) {
        verifiedPeers.set(proofKey, (async () => {
          await options.checkEndpoint?.(settings.endpoint);
          return verifyOfferedMiner({ computeChannel, api, at, settings, offer: offer.offer });
        })());
      }
      identity = await verifiedPeers.get(proofKey);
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
    if (route === 'offer' && !offer) {
      const offers = await minerOffers(sdk, api, identity, settings, budget, options.checkEndpoint);
      if (!offers.length) return { noOffer: true,
        rejection: new TestnetError('MINER_NO_SIGNED_OFFER', 'No current signed terms fit this miner, model and escrow.') };
      return await tryDiscoveredOffers(offers.map(sessionOffer => ({ ...settings, sessionOffer })), options,
        (candidate, limits) => runInferenceAttempt({ sdk, signer, api, at, header, verifiedPeers, settings: candidate, options: limits }));
    }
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
    const affordable = options.useWalletBalance
      ? await availableEscrow(free, escrowFloor, floor, feeFor, 0n) : budget;
    const quoteEscrow = options.useWalletBalance && affordable < floor ? floor : affordable;
    const fee = await feeFor(quoteEscrow);
    const escrow = affordable >= floor && free >= fee + (feeFloor > affordable + escrowFloor ? feeFloor : affordable + escrowFloor)
      ? affordable : 0n;
    options.onQuote?.(describeEscrow(offer ? 'Signed offer' : 'Force-open', free, minimum, escrow, fee));
    if (!escrow) {
      const feeLimit = openingFeeLimit(fee, options.openingFeeCeiling);
      if (feeLimit) return { feeLimited: true, rejection: feeLimit };
      return { needsFunds: true, rejection: new TestnetError('INFERENCE_FEE_WAIT',
        'The quoted opening fee and escrow exceed this wallet’s spendable balance.') };
    }
    if (!options.active()) return null;
    await options.checkEndpoint?.(settings.endpoint);
    await probeMiner(settings);
    options.onReachable?.();
    if (!options.active()) return null;
    const submitter = new computeChannel.FlopChainSubmitter(api, signer, true);
    const submit = journaledOpening({ sdk, api, signer, settings, options, minimum, route, submitter });
    runtime.chain = new computeChannel.ComputeChannelChainClient({ submit });
    runtime.resolveIdentity = async () => identity;
    runtime.offers = async () => offer ? [offer] : [];
    const result = await runDirectSession({
      ...config, maxFlop: escrow,
      // The journal quotes the exact signed bytes at a fresh head. A configured
      // FLOP ceiling takes precedence over the SDK's generic multiplier heuristic.
      ...(options.openingFeeCeiling == null ? {} : { maxFeeMultiplierRaw: 0n }),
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
      minerPaidRaw: String(settlement.minerPaid),
      channel: '0x' + Buffer.from(result.channelId).toString('hex'), tx: result.settleTx, output: result.reply };
  } catch (error) {
    if (error.code === 'INFERENCE_STOPPED') return null;
    const openingError = error.cause?.code ? error.cause : error;
    if (['INFERENCE_OPENING_FEE_LIMIT', 'FEE_MULTIPLIER_EXCEEDED'].includes(openingError.code)) {
      return { feeLimited: true, rejection: openingError };
    }
    if (openingError.code === 'INFERENCE_FEE_WAIT') return { needsFunds: true, rejection: openingError };
    if (['MINER_OFFER_USED', 'MINER_OFFER_EXPIRED'].includes(openingError.code)) return { noOffer: true, rejection: openingError };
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
    throw Object.assign(new TestnetError(failure.code, detail), { refunded, cause: error });
  }
}
