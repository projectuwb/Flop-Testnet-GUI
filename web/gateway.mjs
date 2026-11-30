import { GENESIS, requestJson, signClaim, TestnetError } from './testnet.mjs';
import { flopRaw } from './inference-budget.mjs';

export const GATEWAY = 'https://gateway.testnet.flop.network';
const CHALLENGE = '/v1/enroll/wallet/challenge';
const SCALE = 10n ** 18n;
const PROMPT = 'Summarize in two sentences why software release checksums are useful.';

export function gatewayCredential(key, model) {
  if (typeof key !== 'string' || !/^flop_[A-Za-z0-9_-]{12,512}$/.test(key)) {
    throw new TestnetError('GATEWAY_INVALID_KEY', 'Use a FLOP testnet gateway key issued by FLOP.');
  }
  if (typeof model !== 'string' || !/^[a-z0-9][a-z0-9_.\/-]{1,127}$/i.test(model)) {
    throw new TestnetError('GATEWAY_INVALID_MODEL', 'Enter the exact model slug authorized for this gateway key.');
  }
  return { key, model };
}

function requireOk({ response, data }, action) {
  if (response.ok) return data;
  const code = typeof data.error === 'string' && /^[a-z0-9_-]{1,64}$/i.test(data.error) ? ' · ' + data.error : '';
  throw new TestnetError('GATEWAY_HTTP_' + response.status,
    `${action} at gateway.testnet.flop.network returned HTTP ${response.status}${code}.`);
}

// Match the challenge the published FLOP CLI accepts. Never sign arbitrary text
// from the gateway, even when its TLS connection and advertised route check out.
export function validateEnrollment(message, address, now = Date.now()) {
  const lines = typeof message === 'string' ? message.split('\n') : [];
  const issued = Date.parse(lines[6]?.replace(/^Issued At: /, ''));
  const expires = Date.parse(lines[7]?.replace(/^Expiration Time: /, ''));
  if (lines.length !== 8 ||
      lines[0] !== 'gateway.testnet.flop.network wants you to enroll a FLOP testnet gateway key with your account:' ||
      lines[1] !== address || lines[2] !== '' || lines[3] !== 'Action: flop-testnet-enroll/v1' ||
      lines[4] !== 'Genesis: ' + GENESIS || !/^Nonce: [0-9a-f]{64}$/.test(lines[5]) ||
      !Number.isFinite(issued) || !Number.isFinite(expires) ||
      lines[6] !== 'Issued At: ' + new Date(issued).toISOString() ||
      lines[7] !== 'Expiration Time: ' + new Date(expires).toISOString() ||
      issued > now || expires <= now || expires <= issued || expires - issued > 300_000) {
    throw new TestnetError('GATEWAY_BAD_CHALLENGE', 'FLOP gateway did not return a valid testnet enrollment challenge. The app did not sign it.');
  }
}

export function createGateway(fetcher = fetch) {
  const call = (path, options) => requestJson('FLOP gateway', GATEWAY + path, { ...options, fetcher });
  const headers = key => ({ Authorization: 'Bearer ' + key });

  async function checkAvailability(path, action) {
    try {
      return requireOk(await call(path), action);
    } catch (error) {
      if (/^(GATEWAY_HTTP_(429|5\d\d)|TIMEOUT|EAI_AGAIN|ECONNRESET|UND_ERR_CONNECT_TIMEOUT)$/.test(error.code)) {
        throw new TestnetError('GATEWAY_UNAVAILABLE', error.message);
      }
      throw error;
    }
  }

  async function discover() {
    const health = await checkAvailability('/health', 'Gateway health check');
    if (health.network?.network !== 'testnet' || health.network.observed_genesis_hash !== GENESIS) {
      throw new TestnetError('GATEWAY_GENESIS_MISMATCH', 'The gateway did not verify against the expected FLOP testnet genesis.');
    }
    const advertised = await checkAvailability('/v1', 'Gateway discovery');
    return { enrollment: advertised.wallet_enrollment === GATEWAY + CHALLENGE };
  }

  async function models() {
    const catalog = await checkAvailability('/v1/models', 'Gateway catalog');
    if (!Array.isArray(catalog.data)) throw new TestnetError('GATEWAY_MODEL', 'Gateway did not return a model catalog.');
    return catalog.data.filter(entry => typeof entry?.id === 'string' && /^[a-z0-9_.\/-]{2,128}$/i.test(entry.id))
      .map(entry => {
        const capacity = entry['x-flop']?.capacity_tpm;
        return {
          id: entry.id, name: typeof entry.name === 'string' ? entry.name.slice(0, 100) : entry.id,
          capacity: Number.isSafeInteger(capacity) && capacity >= 0 ? capacity : null,
        };
      });
  }

  async function inspect({ key, model }, cost) {
    const info = requireOk(await call('/v1/keys/me', { headers: headers(key) }), 'Gateway credential check');
    if (!Number.isFinite(info.remaining_quota) || info.remaining_quota <= 0 ||
        (cost !== undefined && info.remaining_quota < cost) ||
        (info.expires_at !== null && !(Number.isFinite(info.expires_at) && info.expires_at > Date.now())) ||
        info.uses_remaining === 0) {
      throw new TestnetError('GATEWAY_ALLOWANCE', 'The gateway key is expired, exhausted, or has less quota than the per-session cap.');
    }
    const catalog = requireOk(await call('/v1/models'), 'Gateway model check');
    if (!catalog.data?.some?.(entry => entry.id === model)) {
      throw new TestnetError('GATEWAY_MODEL', 'The configured model is missing from the current testnet gateway catalog.');
    }
    const scoped = info.scope?.models;
    if (Array.isArray(scoped) && scoped.length && !scoped.some(entry =>
      entry === model || entry?.requested_slug === model || entry?.id === model || entry?.model === model || entry?.openrouter_slug === model || entry?.slug === model)) {
      throw new TestnetError('GATEWAY_MODEL_SCOPE', 'The gateway key does not authorize the configured model.');
    }
  }

  async function enroll(address, key, active) {
    const { enrollment } = await discover();
    if (!enrollment) {
      throw new TestnetError('GATEWAY_ENROLLMENT_UNAVAILABLE', 'The testnet gateway is online but its official discovery endpoint does not advertise new wallet enrollment. Wait for FLOP to enable it, or use an already-issued testnet gateway key.');
    }
    const challenge = requireOk(await call(CHALLENGE + '?address=' + encodeURIComponent(address)), 'Gateway wallet challenge');
    validateEnrollment(challenge.message, address);
    if (!active()) return null;
    const signature = signClaim(key, challenge.message);
    const issued = requireOk(await call('/v1/enroll/wallet', {
      body: { address, message: challenge.message, signature }, timeout: 120_000,
    }), 'Gateway enrollment');
    return gatewayCredential(issued.key, issued.model);
  }

  async function submit({ key, model }, { id, cost, prompt = PROMPT }) {
    const result = await call('/v1/chat/completions', {
      headers: { ...headers(key), 'X-Request-ID': id, 'Idempotency-Key': id },
      body: {
        model, messages: [{ role: 'user', content: prompt }], max_tokens: 128,
        stream: false, max_cost_flop: cost, max_wait_ms: 60_000,
      },
      timeout: 75_000,
    });
    if (result.response.ok) {
      const output = result.data.choices?.[0]?.message?.content;
      if (typeof output === 'string' && output.trim()) return output.slice(0, 8192);
      throw new TestnetError('GATEWAY_OUTPUT_UNAVAILABLE', 'The gateway response had no readable completion. Checking the original receipt.');
    }
    try {
      requireOk(result, 'Gateway inference request');
    } catch (error) {
      if ([400, 401, 402, 403, 404, 422].includes(result.response.status)) error.definitive = true;
      throw error;
    }
  }

  async function receipt({ key, model }, { id, cost }) {
    const result = await call('/v1/keys/me/receipts/' + encodeURIComponent(id), { headers: headers(key) });
    if (result.response.status === 404) return { stage: 'pending' };
    const data = requireOk(result, 'Gateway receipt check');
    if (data.request_id !== id || data.model !== model) {
      throw new TestnetError('GATEWAY_RECEIPT_MISMATCH', 'Gateway receipt did not match the original request and model.');
    }
    if (data.state === 'released') return { stage: 'released' };
    if (data.state === 'settled' && typeof data.settled_spend_raw === 'string' && /^\d{1,40}$/.test(data.settled_spend_raw)) {
      const raw = BigInt(data.settled_spend_raw);
      if (raw <= flopRaw(cost)) {
        return {
          stage: 'settled', spent: Number(raw) / Number(SCALE),
          completed: Number.isInteger(data.response_status) && data.response_status >= 200 && data.response_status < 300,
        };
      }
      throw new TestnetError('GATEWAY_RECEIPT_BUDGET', 'Gateway reported a charge above the requested per-session cap.');
    }
    return { stage: 'pending' };
  }

  return { discover, models, inspect, enroll, submit, receipt };
}
