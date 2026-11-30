import { GENESIS, RPC, requestJson } from './testnet.mjs';

export async function verifyMinerSettlement(api, channel, height, escrow) {
  const head = await api.rpc.chain.getFinalizedHead();
  const header = await api.rpc.chain.getHeader(head);
  if (height > header.number.toNumber()) return null;
  const hash = await api.rpc.chain.getBlockHash(height);
  const events = await api.query.system.events.at(hash);
  const terminal = events.find(({ phase, event }) => phase.isApplyExtrinsic && event.section === 'computeChannel' &&
    ['Settled', 'TimedOutRefunded', 'ForceOpenExpired'].includes(event.method) && event.data[0].toHex() === channel);
  if (!terminal) return null;
  const { block } = await api.rpc.chain.getBlock(hash);
  const tx = block.extrinsics[terminal.phase.asApplyExtrinsic.toNumber()]?.hash.toHex();
  if (!/^0x[0-9a-f]{64}$/i.test(tx ?? '')) return null;
  if (terminal.event.method !== 'Settled') return { refunded: true, tx };
  const minerPaid = BigInt(terminal.event.data[1].toString());
  const spent = minerPaid + BigInt(terminal.event.data[2].toString());
  if (minerPaid < 0n || spent < minerPaid || spent > BigInt(escrow)) return null;
  return { spent: Number(spent) / 1e18, minerPaid: Number(minerPaid) / 1e18, channel, tx };
}

export async function readMinerSettlement(intent) {
  const { channelId, escrow } = intent;
  if (!/^0x[0-9a-f]{64}$/i.test(channelId ?? '') || !/^\d{1,39}$/.test(escrow ?? '')) return null;
  const { response, data } = await requestJson('FLOP Scan channel history', 'https://testnet.flopscan.io/api/compute-channels/' + channelId,
    { timeout: 8000 });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('FLOP Scan channel history returned HTTP ' + response.status + '.');
  const height = Number(data.statusBlockNumber);
  if (!['PAID', 'REFUNDED'].includes(data.paymentStatus) || !Number.isSafeInteger(height) || height <= 0) return null;
  const { FlopClient } = await import('@flop-labs/sdk');
  const client = await FlopClient.create({ endpoint: RPC, expectedGenesisHash: GENESIS });
  try {
    return await verifyMinerSettlement(client.api, channelId, height, escrow);
  } finally {
    await client.disconnect();
  }
}
