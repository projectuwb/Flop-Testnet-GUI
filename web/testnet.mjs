import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';

export const GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
export const RPC = 'https://testnet.flop.network/';
export const FAUCET = 'https://faucet.flop.network';
export const CLAIM_PATH = '/v1/testnet/agent-claims';
export const COOLDOWN = 86_400_000;
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function checksum(body) {
  return createHash('blake2b512').update('SS58PRE').update(body).digest().subarray(0, 2);
}

export function accountBytes(address) {
  if (typeof address !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{46,50}$/.test(address)) {
    throw new Error('Choose an SS58 Substrate account in SubWallet.');
  }
  let n = 0n;
  for (const letter of address) n = n * 58n + BigInt(ALPHABET.indexOf(letter));
  const hex = n.toString(16);
  const bytes = Buffer.concat([
    Buffer.alloc(address.match(/^1*/)[0].length),
    Buffer.from(hex.padStart(hex.length + hex.length % 2, '0'), 'hex'),
  ]);
  const prefixLength = bytes[0] < 64 ? 1 : 2;
  const body = bytes.subarray(0, -2);
  if (bytes[0] >= 128 || bytes.length !== prefixLength + 34 ||
      !checksum(body).equals(bytes.subarray(-2))) {
    throw new Error('Choose a valid, 32-byte SS58 Substrate account.');
  }
  return body.subarray(prefixLength);
}

export function burnerAddress(privateKey) {
  const key = createPrivateKey(privateKey);
  const bytes = createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32);
  const body = Buffer.concat([Buffer.from([42]), bytes]);
  let n = BigInt('0x' + Buffer.concat([body, checksum(body)]).toString('hex'));
  let address = '';
  while (n > 0n) {
    address = ALPHABET[Number(n % 58n)] + address;
    n /= 58n;
  }
  return address;
}

export function signClaim(privateKey, message) {
  const bytes = Buffer.from(message);
  return '0x' + sign(null, bytes, privateKey).toString('hex');
}

export async function validateMobileSignature(address, message, signature) {
  if (typeof signature !== 'string' || !/^0x(?:[0-9a-f]{128}|[0-9a-f]{130}|[0-9a-f]{132})$/i.test(signature)) {
    throw new Error('SubWallet returned an invalid signature format.');
  }
  const { cryptoWaitReady, signatureVerify } = await import('@polkadot/util-crypto');
  await cryptoWaitReady();
  if (!signatureVerify(Buffer.from(message), signature, accountBytes(address)).isValid) {
    throw new Error('The SubWallet signature does not match this account and claim.');
  }
  return signature;
}

export function challenge(address, nonce) {
  return `flop-faucet-agent/v1|${GENESIS}|${address}|${nonce}`;
}

async function json(url, body, timeout = 15_000) {
  const response = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(timeout),
  });
  const data = await response.json().catch(() => ({}));
  return { response, data };
}

export async function preflight(reconciling = false) {
  let chain, limits, rpc;
  try {
    [chain, limits, rpc] = await Promise.all([
      json(FAUCET + '/chain'),
      json(FAUCET + '/limits'),
      json(RPC, { id: 1, jsonrpc: '2.0', method: 'chain_getBlockHash', params: [0] }),
    ]);
  } catch {
    throw new Error('Could not reach the official testnet RPC or faucet. Check the laptop’s internet connection.');
  }
  if (!chain.response.ok || !rpc.response.ok || chain.data.network !== 'testnet' ||
      chain.data.genesisHash !== GENESIS || rpc.data.result !== GENESIS) {
    throw new Error('The faucet and RPC could not be verified against the testnet genesis.');
  }
  if (!limits.response.ok || limits.data.network !== 'testnet' || limits.data.stale ||
      limits.data.faucet?.agent?.claimPath !== CLAIM_PATH) {
    throw new Error('The current testnet faucet limits could not be verified.');
  }
  if (limits.data.faucet.status !== 'open' && !reconciling) {
    return { wait: 300_000 };
  }
  return { grant: limits.data.faucet.agent.grantFlop };
}

function retryDelay(response, data) {
  const value = response.headers.get('retry-after');
  const headerSeconds = value && (/^\d+$/.test(value) ? Number(value) : (Date.parse(value) - Date.now()) / 1000);
  const seconds = Number(data.retryAfterSeconds ?? headerSeconds);
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) * 1000 : 0;
}

export async function submitClaim({ address, nonce, signature }) {
  let result;
  try {
    result = await json(FAUCET + CLAIM_PATH, { address, nonce, signature }, 45_000);
  } catch {
    return { stage: 'pending', message: 'The faucet response was interrupted. Check again using the same signed request.' };
  }
  const { response, data } = result;
  const tx = typeof data.txHash === 'string' && /^0x[0-9a-f]{64}$/i.test(data.txHash) ? data.txHash : null;
  const status = String(data.status ?? '').toLowerCase();
  if (response.ok && data.success === true && tx && status === 'finalized' && data.amount === 10) {
    return { stage: 'finalized', tx, grant: data.amount };
  }
  if (response.ok || response.status >= 500 || [408, 409, 425].includes(response.status) || tx) {
    return { stage: 'pending', tx, message: 'The grant has not been confirmed as finalized. The app will keep the same nonce.' };
  }
  const reason = typeof data.reason === 'string' && /^[a-z0-9_-]{1,64}$/i.test(data.reason) ? data.reason : '';
  const action = typeof data.action === 'string' && /^[a-z0-9_-]{1,64}$/i.test(data.action) ? data.action : '';
  const label = [reason, action].filter(Boolean).join(' · ');
  const delay = retryDelay(response, data);
  const message = `Faucet declined the claim (HTTP ${response.status}${label ? ', ' + label : ''}).`;
  if (response.status === 429 && delay && !/spend|settle|inference/i.test(label)) {
    return { stage: 'cooldown', delay, message };
  }
  return { stage: 'refused', message };
}
