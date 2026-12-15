import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';

export const GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
export const RPC = 'https://testnet.flop.network/';
export const FAUCET = 'https://faucet.flop.network';
export const CLAIM_PATH = '/v1/testnet/agent-claims';
const STATUS_FALLBACK = 300_000;
const MIN_CAP_RECHECK = 60_000;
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
  if (typeof privateKey.sign === 'function') {
    return '0x' + Buffer.from(privateKey.sign(bytes)).toString('hex');
  }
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

function wholeNumber(value) {
  if (typeof value === 'string' && /^\d{1,16}$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function cooldownMs(value) {
  const seconds = wholeNumber(value);
  return seconds !== undefined && seconds <= Number.MAX_SAFE_INTEGER / 1000 ? seconds * 1000 : undefined;
}

export async function requestJson(service, url, { body, headers, timeout = 15_000, fetcher = fetch } = {}) {
  const signal = AbortSignal.timeout(timeout);
  try {
    const response = await fetcher(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal,
    });
    const data = await response.json().catch(error => {
      if (error instanceof SyntaxError && !signal.aborted) return {};
      throw error;
    });
    return { response, data: data ?? {} };
  } catch (error) {
    const candidate = signal.aborted || error.name === 'TimeoutError' ? 'TIMEOUT' : error.cause?.code ?? error.code;
    const code = typeof candidate === 'string' && /^[A-Z][A-Z0-9_]{1,79}$/.test(candidate) ? candidate : 'NETWORK_ERROR';
    const guidance = /CERT|TLS|SSL|VERIFY|ISSUER/.test(code)
      ? 'Check the laptop clock and Windows certificate trust or proxy settings.'
      : /ENOTFOUND|EAI_AGAIN/.test(code) ? 'Check DNS and whether your network can resolve this host.'
      : 'Check whether the laptop network or proxy can reach this service.';
    throw new TestnetError(code, `${service} at ${new URL(url).hostname} could not be reached (${code}). ${guidance}`);
  }
}

export function temporaryTestnetError(code) {
  return /^(TIMEOUT|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENETUNREACH|EHOSTUNREACH|UND_ERR_(CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET)|HTTP_(408|425|429|5\d\d)|FAUCET_HTTP_(408|425|429|5\d\d))$/.test(code ?? '');
}

export function testnetRpcDisconnected(error) {
  const url = RPC.replace('https:', 'wss:').replace(/\/$/, '');
  // WsProvider can reject an in-flight call on close or reject a new call while disconnected.
  const prefix = `disconnected from ${url}`;
  const seen = new Set();
  for (let cause = error; cause instanceof Error && !seen.has(cause); cause = cause.cause) {
    seen.add(cause);
    if (/^WebSocket is not connected(?:\r?\n|$)/.test(cause.message)) return true;
    if (cause.message.startsWith(prefix) && /^\/?: (?:1001|1005|1006|1011|1012|1013|1014)::/.test(cause.message.slice(prefix.length))) {
      return true;
    }
  }
  return false;
}

const read = async (service, url, options) => {
  let result;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      result = await requestJson(service, url, options);
      if (result.response.status < 500 || retryDelay(result.response, result.data)) break;
    } catch (error) {
      if (attempt || !temporaryTestnetError(error.code)) throw error;
    }
  }
  if (!result.response.ok) {
    throw Object.assign(new TestnetError('HTTP_' + result.response.status,
      `${service} at ${new URL(url).hostname} returned HTTP ${result.response.status}.`),
    { delay: retryDelay(result.response, result.data) });
  }
  return result;
};

export async function preflight(reconciling = false, report = () => {}, fetcher = fetch) {
  const checks = [
    ['rpc', 'Checking the official testnet RPC', async () => {
      const { data } = await read('Testnet RPC', RPC, {
        body: { id: 1, jsonrpc: '2.0', method: 'chain_getBlockHash', params: [0] }, fetcher,
      });
      if (data.result !== GENESIS) throw new TestnetError('RPC_GENESIS_MISMATCH', 'Testnet RPC did not return the expected testnet genesis. The app will not sign.');
      return 'Testnet genesis verified';
    }],
    ['faucet', reconciling ? 'Checking faucet identity for the saved claim' : 'Checking faucet identity and grant limits', async () => {
      const { data: chain } = await read('Faucet chain identity', FAUCET + '/chain', { fetcher });
      if (chain.network !== 'testnet' || chain.genesisHash !== GENESIS) {
        throw new TestnetError('FAUCET_GENESIS_MISMATCH', 'Faucet belongs to a different chain. The app will not sign.');
      }
      // These limits govern new claims. An existing signed request is replayed
      // with the original nonce to observe its outcome even if the quota is full.
      if (reconciling) return null;
      const { response, data: limits } = await read('Faucet limits', FAUCET + '/limits', { fetcher });
      if (limits.network !== 'testnet' || limits.faucet?.agent?.claimPath !== CLAIM_PATH) {
        throw new TestnetError('FAUCET_LIMITS_UNVERIFIED', 'Faucet identity matched, but its current grant limits could not be verified.');
      }
      return { ...limits.faucet, asyncClaims: chain.asyncClaims === true, stale: limits.stale, delay: retryDelay(response, limits) };
    }],
  ];
  const outcomes = await Promise.allSettled(checks.map(async ([id, detail, check]) => {
    report(id, 'working', detail);
    try {
      const result = await check();
      const detail = reconciling ? 'Faucet identity verified for the original claim' : 'Faucet identity and grant limits verified';
      report(id, 'done', id === 'faucet' ? detail : result);
      return result;
    } catch (error) {
      report(id, 'failed', error.message, error.code);
      throw error;
    }
  }));
  const failure = outcomes.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
  if (reconciling) return {};
  const faucet = outcomes[1].value;
  if (faucet.stale) return {
    wait: Math.max(STATUS_FALLBACK, faucet.delay),
    reason: 'stale_limits', message: 'FLOP returned an out-of-date faucet status. Waiting for a fresh reading.',
  };
  const minimum = faucet.agent.minimumRefillSpendFlop;
  const minimumRefillSpend = (typeof minimum === 'string' && /^\d+(\.\d+)?$/.test(minimum)) || typeof minimum === 'number'
    ? Number(minimum) : NaN;
  const spendLimit = Number.isFinite(minimumRefillSpend) && minimumRefillSpend >= 0 ? { minimumRefillSpend } : {};
  if (faucet.status !== 'open') {
    const messages = {
      daily_cap_reached: 'The faucet has reached its shared rolling 24-hour quota.',
      low_balance: 'The faucet is waiting for a refill.',
      warming: 'The faucet is warming up and has not finished loading its limits.',
    };
    const next = faucet.status === 'daily_cap_reached' ? Date.parse(faucet.dailyCap?.nextFreeAt) : NaN;
    return {
      ...spendLimit,
      wait: Math.max(Number.isFinite(next) ? Math.max(next - Date.now(), MIN_CAP_RECHECK) : (faucet.delay || STATUS_FALLBACK), faucet.delay),
      reason: typeof faucet.status === 'string' && /^[a-z0-9_-]{1,48}$/.test(faucet.status) ? faucet.status : 'unknown',
      message: messages[faucet.status] ?? 'FLOP is currently reporting the faucet closed to new claims.',
    };
  }
  const grant = wholeNumber(faucet.agent.grantFlop);
  if (!grant) throw new TestnetError('FAUCET_GRANT_UNVERIFIED', 'FLOP did not report a valid positive grant amount in the current testnet limits.');
  const remaining = wholeNumber(faucet.dailyCap?.remainingFlop);
  if (remaining !== undefined && remaining < grant) {
    const next = Date.parse(faucet.dailyCap.nextFreeAt);
    return { reason: 'daily_cap_reached', message: 'The faucet has insufficient shared quota for the advertised grant.',
      wait: Math.max(Number.isFinite(next) ? Math.max(next - Date.now(), MIN_CAP_RECHECK) : STATUS_FALLBACK, faucet.delay) };
  }
  const cooldown = cooldownMs(faucet.agent.cooldownSeconds);
  if (cooldown === undefined) throw new TestnetError('FAUCET_COOLDOWN_UNVERIFIED', 'FLOP did not report a valid claim cooldown in the current testnet limits.');
  return { grant, cooldown, ...(faucet.asyncClaims ? { asyncClaims: true } : {}),
    ...spendLimit,
    rolloverRequiresSpend: faucet.agent.rolloverRequiresSpend === true };
}

function retryDelay(response, data) {
  const value = response.headers.get('retry-after');
  const headerSeconds = value && (/^\d+$/.test(value) ? Number(value) : (Date.parse(value) - Date.now()) / 1000);
  const reset = (Date.parse(data.nextEligibleAt ?? data.nextFreeAt ?? data.details?.nextEligibleAt ??
    data.details?.nextFreeAt ?? '') - Date.now()) / 1000;
  const delays = [Number(data.retryAfterSeconds), headerSeconds, reset].filter(value => Number.isFinite(value) && value > 0);
  return delays.length ? Math.ceil(Math.max(...delays)) * 1000 : 0;
}

export async function submitClaim({ address, nonce, signature, asyncClaims, receipt }, fetcher = fetch) {
  const url = FAUCET + CLAIM_PATH;
  const polling = typeof receipt === 'string' && /^0x[0-9a-f]{32}$/.test(receipt);
  let result;
  try {
    result = polling
      ? await requestJson('Faucet claim status', url + '/status', { headers: { Authorization: 'Bearer ' + receipt }, fetcher })
      : await requestJson('Faucet claim', url, {
        body: { address, nonce, signature, ...(asyncClaims ? { async: true } : {}) }, timeout: 45_000, fetcher,
      });
  } catch (error) {
    return { stage: 'pending', code: error.code, message: `${error.message} The same signed request will be checked again.` };
  }
  const { response, data } = result;
  const tx = typeof data.txHash === 'string' && /^0x[0-9a-f]{64}$/i.test(data.txHash) ? data.txHash : null;
  const status = String(data.status ?? '').toLowerCase();
  const reason = typeof data.reason === 'string' && /^[a-z0-9_-]{1,64}$/i.test(data.reason) ? data.reason : '';
  const delay = retryDelay(response, data);
  const grant = wholeNumber(data.amount);
  const action = typeof data.action === 'string' && /^[a-z0-9_-]{1,64}$/i.test(data.action) ? data.action : '';
  if (response.ok && data.success === true && tx && status === 'finalized' && grant) {
    return { stage: 'finalized', tx, grant, cooldown: cooldownMs(data.cooldownSeconds) };
  }
  if (response.status === 202 && (asyncClaims || polling) && data.success === false && status === 'pending' &&
      typeof data.receipt === 'string' && /^0x[0-9a-f]{32}$/.test(data.receipt) && (!polling || data.receipt === receipt)) {
    return { stage: 'pending', receipt: data.receipt, delay: delay || 3000, code: 'FAUCET_RECEIPT_PENDING',
      message: 'The faucet accepted this claim. Checking the saved receipt for finality.' };
  }
  if (!tx && response.status === 502 && reason === 'transfer_failed') {
    return { stage: 'unpaid', code: reason, delay: delay || STATUS_FALLBACK,
      message: 'The faucet confirmed the transfer failed without paying. A new claim will be signed after the retry wait.' };
  }
  if (polling) {
    return { stage: 'pending', tx, delay: delay || (response.ok ? 5000 : STATUS_FALLBACK),
      code: response.ok ? 'FAUCET_UNCONFIRMED' : 'FAUCET_HTTP_' + response.status,
      message: response.ok ? 'Checking the saved receipt until the grant is finalized.'
        : `Faucet claim status returned HTTP ${response.status}. The saved receipt will be checked again.` };
  }
  if (response.status === 503 && reason === 'faucet_busy' && data.success !== true && !data.txHash &&
      !['included', 'finalized'].includes(status)) {
    if (data.queue === 'busy') {
      return { stage: 'pending', code: reason, delay: delay || STATUS_FALLBACK,
        message: 'The faucet edge is busy. Retrying the same signed request at the advertised time.' };
    }
    return { stage: 'busy', code: reason, delay: delay || STATUS_FALLBACK,
      message: 'The faucet queue is full and confirmed this request was unpaid. A new signed claim will be sent after the retry wait.' };
  }
  if (!tx && response.status >= 400 && response.status < 500 && ![408, 425].includes(response.status)) {
    if (reason === 'agent_spend_missing') return {
      stage: 'condition', kind: 'spend', code: reason, delay,
      message: 'Waiting for a finalized inference payment from this wallet after its last grant.',
    };
    if (/^(?:(?:address|agent|ip|ip_range)_cooldown|(?:(?:agent|address|ip|ip_range)_)?(?:daily|rolling(?:_24h)?)_cap(?:_reached)?)$/.test(reason)) {
      const quota = reason.includes('cap');
      return { stage: 'condition', kind: quota ? 'quota' : 'cooldown', code: reason, delay,
        message: quota ? 'Waiting for faucet quota to become available.' : 'Waiting for the faucet cooldown to end.' };
    }
  }
  if (response.status >= 400 && response.status < 500 && !tx && ['nonce_reused', 'transfer_failed'].includes(reason)) {
    return { stage: 'refused', code: reason, message: `Faucet declined this claim (HTTP ${response.status}, ${reason}).` };
  }
  if (response.ok || response.status >= 500 || [408, 409, 425].includes(response.status) || tx) {
    const detail = response.ok && status === 'included' && tx
      ? 'Faucet reported the transfer included. Finality is still pending.'
      : response.ok ? `Faucet returned HTTP ${response.status} without a complete finalized grant receipt.`
        : `Faucet returned HTTP ${response.status}${reason ? ' (' + reason + ')' : ''}. The claim outcome is still unknown.`;
    return {
      stage: 'pending', tx, delay,
      code: response.ok ? 'FAUCET_UNCONFIRMED' : 'FAUCET_HTTP_' + response.status,
      message: detail + ' The app will check the original signed claim.',
    };
  }
  const label = [reason, action].filter(Boolean).join(' · ');
  const message = `Faucet declined the claim (HTTP ${response.status}${label ? ', ' + label : ''}).`;
  const code = reason || 'FAUCET_HTTP_' + response.status;
  if (response.status === 429 && (delay || reason === 'daily_cap') && !/spend|settle|inference/i.test(label)) {
    return { stage: 'cooldown', delay: delay || STATUS_FALLBACK, message, code };
  }
  return { stage: 'refused', message, code };
}
