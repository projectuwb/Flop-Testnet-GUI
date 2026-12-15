import { accountBytes, requestJson, TestnetError } from './testnet.mjs';

export async function readPaidInference(address, after, excluded, fetcher = fetch) {
  const endpoint = 'https://testnet.flopscan.io/api/compute-channels?' + new URLSearchParams({ agent: address, limit: 20 });
  const { response, data } = await requestJson('Testnet inference history', endpoint, { fetcher, timeout: 10_000 });
  if (!response.ok) throw new TestnetError('INFERENCE_HISTORY_UNAVAILABLE', `Testnet inference history returned HTTP ${response.status}.`);
  const channels = data.items ?? data.channels ?? data.data ?? data;
  if (!Array.isArray(channels)) throw new TestnetError('INFERENCE_HISTORY_UNVERIFIED', 'Testnet inference history did not return a channel list.');
  const wallet = accountBytes(address);
  const payments = [];
  for (const channel of channels) {
    const id = channel?.channelId;
    if (typeof id !== 'string' || !/^0x[0-9a-f]{64}$/i.test(id) || excluded?.includes(id) ||
        channel.paymentStatus !== 'PAID' || String(channel.status).toLowerCase() !== 'settled' ||
        channel.observationHead !== 'finalized' || channel.settlement?.event !== 'computeChannel.Settled' ||
        !/^[1-9]\d{0,38}$/.test(channel.minerPaid ?? '')) continue;
    const at = channel.settlement.timestamp;
    if (!Number.isSafeInteger(at) || !(at > after && at <= Date.now())) continue;
    try {
      if (wallet.equals(accountBytes(channel.agentAddress ?? channel.agent)) && !wallet.equals(accountBytes(channel.miner))) {
        payments.push({ id, at, minerPaidRaw: String(channel.minerPaid), finalized: true });
      }
    } catch {
      // Both parties must be identifiable to verify an independent payment.
    }
  }
  return payments;
}

export function refillSpend(claim, after, excluded, minimum) {
  const payments = new Map((claim.refillPayments ?? []).map(payment => [payment.id, payment]));
  const last = claim.paidInference;
  if (last && !payments.has(last.id)) payments.set(last.id, last);
  const eligible = [...payments.values()].filter(payment => payment.at > after && !excluded.includes(payment.id));
  const latest = eligible.reduce((newest, payment) => !newest || payment.at > newest.at ? payment : newest, null);
  if (!latest || !Number.isFinite(minimum)) return latest;
  const raw = eligible.reduce((sum, payment) => {
    if (payment.finalized !== true) return sum;
    if (payment.minerPaidRaw !== undefined) return sum + BigInt(payment.minerPaidRaw);
    return sum + BigInt(Math.round((payment.minerPaid ?? 0) * 1e18));
  }, 0n);
  const minerPaid = Number(raw) / 1e18;
  return minerPaid >= minimum ? { id: latest.id, at: latest.at, minerPaid, finalized: true } : null;
}
