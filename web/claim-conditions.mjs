import { accountBytes, requestJson, TestnetError } from './testnet.mjs';

export async function readPaidInference(address, after, excluded, fetcher = fetch) {
  const endpoint = 'https://testnet.flopscan.io/api/compute-channels?' + new URLSearchParams({ agent: address, limit: 20 });
  const { response, data } = await requestJson('Testnet inference history', endpoint, { fetcher, timeout: 10_000 });
  if (!response.ok) throw new TestnetError('INFERENCE_HISTORY_UNAVAILABLE', `Testnet inference history returned HTTP ${response.status}.`);
  const channels = data.items ?? data.channels ?? data.data ?? data;
  if (!Array.isArray(channels)) throw new TestnetError('INFERENCE_HISTORY_UNVERIFIED', 'Testnet inference history did not return a channel list.');
  const wallet = accountBytes(address);
  for (const channel of channels) {
    const id = channel?.channelId;
    if (typeof id !== 'string' || !/^0x[0-9a-f]{64}$/i.test(id) || excluded?.includes(id) ||
        channel.paymentStatus !== 'PAID' || String(channel.status).toLowerCase() !== 'settled') continue;
    const updated = channel.settledAt ?? channel.updatedAt;
    const at = typeof updated === 'number' ? updated : Date.parse(updated);
    if (!(at > after && at <= Date.now())) continue;
    try {
      if (wallet.equals(accountBytes(channel.agentAddress ?? channel.agent))) return { id, at };
    } catch {
      // A record without a verifiable payer cannot authorize another claim.
    }
  }
  return null;
}
