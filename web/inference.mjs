import { createPrivateKey } from 'node:crypto';
import { isIP } from 'node:net';
import { accountBytes, GENESIS, RPC, TestnetError } from './testnet.mjs';
import { availableEscrow, flopRaw } from './inference-budget.mjs';

const FLOP = 10n ** 18n;
const prompts = [
  'Explain how to verify a downloaded file with a checksum in three sentences.',
  'Summarize what a blockchain genesis hash identifies.',
  'List three ways to reduce unnecessary power use on a laptop.',
];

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

export async function estimateWalletEscrow(api, finalized, signer, settings, free, reserve) {
  const minimum = settings.minimum == null ? 1n : flopRaw(settings.minimum);
  if (free <= reserve + minimum) return { escrow: 0n, recoveryFee: 0n };
  const hash = '0x' + '00'.repeat(32);
  const tx = api.tx.computeChannel;
  const fee = async call => BigInt((await call.paymentInfo(signer)).partialFee.toString());
  const recoveryFees = await Promise.all([tx.expireForceOpen(hash), tx.timeout(hash), tx.finalize(hash)].map(fee));
  const recoveryFee = recoveryFees.reduce((largest, value) => value > largest ? value : largest, 0n);
  const blockMillis = BigInt(finalized.consts.babe.expectedBlockTime.toString());
  const duration = (1_200_000n + blockMillis - 1n) / blockMillis;
  const escrow = await availableEscrow(free, reserve, minimum, amount => fee(tx.forceOpen(settings.miner, hash, hash, hash, 0, hash,
    { max_turns: 1, max_duration: duration.toString(), reattest_every: 1 }, amount, '0')), recoveryFee);
  return { escrow, recoveryFee };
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
  const [{ FlopClient, runDirectSession, computeChannel, getDirectSessionDiagnostics }, signer] = await Promise.all([
    import('@flop-labs/sdk'), loadBurnerSigner(key),
  ]);
  if (accountBytes(signer.address).equals(accountBytes(settings.miner))) {
    throw new Error('Choose a miner account independent of the laptop wallet.');
  }
  // The SDK watches finalized submissions over WebSocket and validates the
  // named miner's finalized calibration, model identity and signed turn.
  const client = await FlopClient.createWithKeypair(RPC.replace('https:', 'wss:'), signer, { expectedGenesisHash: GENESIS })
    .catch(error => {
      if (!error.message.startsWith('RPC unreachable:')) throw error;
      throw new TestnetError('INFERENCE_RPC_UNREACHABLE', 'The testnet RPC could not be reached to check the wallet balance.');
    });
  try {
    const head = await client.api.rpc.chain.getFinalizedHead();
    const finalized = await client.api.at(head);
    const balance = await finalized.query.system.account(signer.address);
    const free = BigInt(balance.data.free.toString());
    const frozen = BigInt(balance.data.frozen.toString());
    const deposit = BigInt(finalized.consts.balances.existentialDeposit.toString());
    const reserve = frozen > deposit ? frozen : deposit;
    const { escrow, recoveryFee } = options.useWalletBalance
      ? await estimateWalletEscrow(client.api, finalized, signer, settings, free, reserve)
      : { escrow: flopRaw(options.cost), recoveryFee: 0n };
    if (!escrow || free < escrow + reserve) {
      throw new TestnetError('INFERENCE_FUNDS_LOW', 'Finalized balance cannot cover the requested escrow and fees.');
    }
    if (!options.active()) return null;
    await options.checkEndpoint?.(settings.endpoint);
    await probeMiner(settings);
    options.onReachable?.();
    if (!options.active()) return null;
    const chat = {
      version: 'flop.chat-turn.v2', model: settings.model, max_tokens: 128,
      messages: [{ role: 'user', content: options.prompt ?? prompts[options.index % prompts.length] }],
    };
    const result = await runDirectSession({
      ...settings, api: client.api, signer, maxFlop: escrow, chat,
      maxDurationSeconds: 1200, via: 'force',
      onPrepared: async intent => {
        const sessionKey = computeChannel.SessionKey.fromSeed(Buffer.from(intent.sessionSeed.slice(2), 'hex'));
        const fee = await client.api.tx.computeChannel.forceOpen(intent.miner, intent.modelHash, intent.measuredRoot,
          intent.decodePolicyHash, intent.precision, sessionKey.publicKey,
          { max_turns: 1, max_duration: intent.maxDuration, reattest_every: 1 }, intent.escrow, intent.nonce).paymentInfo(signer);
        if (free < escrow + reserve + recoveryFee + BigInt(fee.partialFee.toString())) {
          throw new TestnetError('INFERENCE_FUNDS_LOW', 'Finalized balance cannot cover the requested escrow and estimated opening fee.');
        }
        await options.prepare(intent, (await client.api.rpc.chain.getHeader(head)).number.toNumber());
      },
      onVerified: (receipt, settlement) => options.verify(receipt, settlement, computeChannel.renderDirectChat(receipt, chat).content),
    });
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
    if (error.code === 'INFERENCE_FUNDS_LOW' && options.waitForFunds) return { needsFunds: true };
    const diagnostics = getDirectSessionDiagnostics(error);
    if (!diagnostics) {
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
