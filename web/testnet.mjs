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

export class TestnetError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export async function requestJson(service, url, { body, headers, timeout = 15_000, fetcher = fetch } = {}) {
  let response;
  try {
    response = await fetcher(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(timeout),
    });
  } catch (error) {
    const candidate = error.name === 'TimeoutError' ? 'TIMEOUT' : error.cause?.code ?? error.code;
    const code = typeof candidate === 'string' && /^[A-Z][A-Z0-9_]{1,79}$/.test(candidate) ? candidate : 'NETWORK_ERROR';
    const guidance = /CERT|TLS|SSL|VERIFY|ISSUER/.test(code)
      ? 'Check the laptop clock and Windows certificate trust or proxy settings.'
      : /ENOTFOUND|EAI_AGAIN/.test(code) ? 'Check DNS and whether your network can resolve this host.'
      : 'Check whether the laptop network or proxy can reach this service.';
    throw new TestnetError(code, `${service} at ${new URL(url).hostname} could not be reached (${code}). ${guidance}`);
  }
  const data = await response.json().catch(() => ({}));
  return { response, data };
}

const read = async (service, url, options) => {
  let result;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      result = await requestJson(service, url, options);
      if (result.response.status < 500) break;
    } catch (error) {
      if (attempt || /CERT|TLS|SSL|VERIFY|ISSUER|ENOTFOUND/.test(error.code)) throw error;
    }
  }
  if (!result.response.ok) {
    throw new TestnetError('HTTP_' + result.response.status,
      `${service} at ${new URL(url).hostname} returned HTTP ${result.response.status}.`);
  }
  return result.data;
};

export async function preflight(reconciling = false, report = () => {}, fetcher = fetch) {
  const checks = [
    ['rpc', 'Checking the official testnet RPC', async () => {
      const data = await read('Testnet RPC', RPC, {
        body: { id: 1, jsonrpc: '2.0', method: 'chain_getBlockHash', params: [0] }, fetcher,
      });
      if (data.result !== GENESIS) throw new TestnetError('RPC_GENESIS_MISMATCH', 'Testnet RPC did not return the expected testnet genesis. The app will not sign.');
      return 'Testnet genesis verified';
    }],
    ['faucet', 'Checking faucet identity and grant limits', async () => {
      const chain = await read('Faucet chain identity', FAUCET + '/chain', { fetcher });
      if (chain.network !== 'testnet' || chain.genesisHash !== GENESIS) {
        throw new TestnetError('FAUCET_GENESIS_MISMATCH', 'Faucet belongs to a different chain. The app will not sign.');
      }
      const limits = await read('Faucet limits', FAUCET + '/limits', { fetcher });
      if (limits.network !== 'testnet' || limits.stale || limits.faucet?.agent?.claimPath !== CLAIM_PATH) {
        throw new TestnetError('FAUCET_LIMITS_UNVERIFIED', 'Faucet identity matched, but its current grant limits could not be verified.');
      }
      return limits.faucet;
    }],
  ];
  const outcomes = await Promise.allSettled(checks.map(async ([id, detail, check]) => {
    report(id, 'working', detail);
    try {
      const result = await check();
      report(id, 'done', id === 'faucet' ? 'Faucet identity and grant limits verified' : result);
      return result;
    } catch (error) {
      report(id, 'failed', error.message, error.code);
      throw error;
    }
  }));
  const failure = outcomes.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
  const faucet = outcomes[1].value;
  if (faucet.status !== 'open' && !reconciling) {
    return { wait: 300_000 };
  }
  return { grant: faucet.agent.grantFlop };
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
    result = await requestJson('Faucet claim', FAUCET + CLAIM_PATH, { body: { address, nonce, signature }, timeout: 45_000 });
  } catch (error) {
    return { stage: 'pending', code: error.code, message: `${error.message} The same signed request will be checked again.` };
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
  const code = reason || 'FAUCET_HTTP_' + response.status;
  if (response.status === 429 && delay && !/spend|settle|inference/i.test(label)) {
    return { stage: 'cooldown', delay, message, code };
  }
  return { stage: 'refused', message, code };
}
