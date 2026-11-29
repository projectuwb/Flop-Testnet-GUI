import { createPrivateKey } from 'node:crypto';
import { isIP } from 'node:net';
import { accountBytes, GENESIS, RPC } from './testnet.mjs';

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
    throw new Error('The configured miner could not be reached over HTTPS.');
  }
  await probe.body?.cancel();
  if (!probe.ok && ![401, 403].includes(probe.status)) {
    throw new Error(`The miner’s session endpoint returned HTTP ${probe.status}. Check the HTTPS session URL.`);
  }
  return probe.status;
}

export async function runInference(settings, key, options) {
  const [{ FlopClient, runDirectSession }, { Keyring }, { cryptoWaitReady }] = await Promise.all([
    import('@flop-labs/sdk'), import('@polkadot/keyring'), import('@polkadot/util-crypto'),
  ]);
  await cryptoWaitReady();
  const seed = Buffer.from(createPrivateKey(key).export({ format: 'jwk' }).d, 'base64url');
  const signer = new Keyring({ type: 'ed25519', ss58Format: 42 }).addFromSeed(seed);
  seed.fill(0);
  if (accountBytes(signer.address).equals(accountBytes(settings.miner))) {
    throw new Error('Choose a miner account independent of the laptop wallet.');
  }
  await probeMiner(settings);

  // The SDK watches finalized submissions over WebSocket and validates the
  // named miner's finalized calibration, model identity and signed turn.
  const client = await FlopClient.createWithKeypair(RPC.replace('https:', 'wss:'), signer, { expectedGenesisHash: GENESIS });
  try {
    const head = await client.api.rpc.chain.getFinalizedHead();
    const finalized = await client.api.at(head);
    const balance = await finalized.query.system.account(signer.address);
    const escrow = BigInt(options.cost) * FLOP;
    if (BigInt(balance.data.free.toString()) <= escrow) {
      throw new Error('Finalized balance cannot cover the requested escrow and fees.');
    }
    if (!options.active()) return null;
    const result = await runDirectSession({
      ...settings, api: client.api, signer, maxFlop: escrow, maxTokens: 128,
      maxDurationSeconds: 600, via: 'force', prompt: prompts[options.index % prompts.length],
      onPrepared: options.prepare,
      onVerified: options.verify,
    });
    const { settlement } = result;
    if (typeof settlement.minerPaid !== 'bigint' || typeof settlement.burned !== 'bigint') {
      throw new Error('Settlement is posted but has not finalized. Review the channel before spending again.');
    }
    const spent = settlement.minerPaid + settlement.burned;
    if (spent < 0n || spent > escrow || !/^0x[0-9a-f]{64}$/i.test(result.settleTx)) {
      throw new Error('The SDK returned an unexpected settlement. Review the channel before spending again.');
    }
    return { spent: Number(spent) / Number(FLOP), tx: result.settleTx };
  } finally {
    await client.disconnect();
  }
}
