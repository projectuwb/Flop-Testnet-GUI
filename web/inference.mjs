import { createPrivateKey } from 'node:crypto';
import { isIP } from 'node:net';
import { accountBytes, GENESIS, RPC, TestnetError } from './testnet.mjs';
import { availableEscrow, flopRaw, describeEscrow, walletFloors } from './inference-budget.mjs';

const FLOP = 10n ** 18n;
const mailbox = 'https://mailbox.testnet.flop.network';
const offerSources = new Map([
  ['Ambitious Labs', 'https://ambitiouslabs.duckdns.org'],
  ['GPUPark', 'https://gpupark.xyz'],
  ['FLOP Mesh', 'https://flopmesh.com'],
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
      if (options.singleSession && route === 'offer' &&
          (await at.query.computeChannel.usedOfferNonces(settings.miner, nonce)).isSome) {
        throw new TestnetError('MINER_OFFER_USED', 'Another buyer used this signed offer before submission.');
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
  const url = new URL('./compute-channel/offer-row.js', import.meta.resolve('@flop-labs/sdk'));
  const { cappedOfferText, offerFromRow } = await import(url);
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
    const { offer, minerSignature } = signed;
    const head = await api.rpc.chain.getFinalizedHead();
    const [at, header] = await Promise.all([api.at(head), api.rpc.chain.getHeader(head)]);
    const miner = accountBytes(settings.miner);
    if (offer.forward || offer.feeProfile !== await computeChannel.newSessionOfferFeeProfile(at) ||
        !miner.equals(accountBytes(offer.miner)) || !Buffer.from(identity.modelHash).equals(offer.modelHash) ||
        offer.precision !== identity.precision || offer.minEscrow > budget || offer.maxTurns < 1 ||
        offer.maxTurns > Number(at.consts.computeChannel.maxSettlementTurns.toString()) ||
        offer.maxDuration <= 0n || offer.expiry <= BigInt(header.number.toString())) return null;
    await computeChannel.ready();
    if (!computeChannel.verify(miner, computeChannel.sessionOfferMessage(api.genesisHash.toU8a(), offer), minerSignature)) return null;
    const used = await at.query.computeChannel.usedOfferNonces(settings.miner, offer.nonce);
    return used.isSome === false ? signed : null;
  } catch {
    return null;
  }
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
    const chat = {
      version: 'flop.chat-turn.v2', model: settings.model, max_tokens: 128,
      messages: [{ role: 'user', content: options.prompt ?? prompts[options.index % prompts.length] }],
    };
    const route = options.via ?? 'force';
    const config = { ...settings, api, signer, chat, via: route,
      ...(route === 'force' ? { maxDurationSeconds: 1200 } : {}) };
    const runtime = await directRuntime(config);
    const identity = await runtime.resolveIdentity();
    const offer = route === 'offer' ? await chooseOffer(sdk, api, identity, settings, budget, options.checkEndpoint) : null;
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
    if (offer && options.singleSession) {
      try {
        await computeChannel.ready();
        await computeChannel.fetchProvenSessionInfo(settings.endpoint, {
          genesisHash: api.genesisHash.toU8a(), account: accountBytes(settings.miner), minerAddress: settings.miner,
          enclaveKey: offer.offer.enclaveKey, modelIdentity: identity,
        }, fetch, AbortSignal.timeout(8000));
      } catch {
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
    if (openingError.code === 'MINER_OFFER_USED') return { noOffer: true };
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
