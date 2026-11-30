import { accountBytes, GENESIS, RPC, TestnetError } from './testnet.mjs';

const UNITS = 10n ** 18n;

export async function verifyFinalizedGrant(api, { tx, address }, height) {
  const recipient = accountBytes(address);
  const head = await api.rpc.chain.getFinalizedHead();
  const header = await api.rpc.chain.getHeader(head);
  if (height > header.number.toNumber()) {
    throw new TestnetError('CLAIM_BLOCK_NOT_FINALIZED', 'This block has not reached finalized testnet history.');
  }

  const hash = await api.rpc.chain.getBlockHash(height);
  const { block } = await api.rpc.chain.getBlock(hash);
  const index = block.extrinsics.findIndex(extrinsic => extrinsic.hash.toHex() === tx.toLowerCase());
  if (block.header.number.toNumber() !== height || index < 0) {
    throw new TestnetError('CLAIM_TX_NOT_IN_BLOCK', 'The saved claim transaction was not found in that finalized block.');
  }

  const events = (await api.query.system.events.at(hash)).filter(({ phase }) =>
    phase.isApplyExtrinsic && phase.asApplyExtrinsic.toNumber() === index);
  const success = events.some(({ event }) => event.section === 'system' && event.method === 'ExtrinsicSuccess');
  const transfers = events.filter(({ event }) =>
    event.section === 'balances' && event.method === 'Transfer' && accountBytes(event.data[1].toString()).equals(recipient));
  if (!success || transfers.length !== 1) {
    throw new TestnetError('CLAIM_TRANSFER_UNVERIFIED', 'The saved transaction does not show a single successful transfer to this wallet.');
  }

  const raw = BigInt(transfers[0].event.data[2].toString());
  const grant = Number(raw / UNITS);
  if (raw <= 0n || raw % UNITS || !Number.isSafeInteger(grant)) {
    throw new TestnetError('FAUCET_GRANT_UNVERIFIED', 'The transfer amount is outside the supported test FLOP grant format.');
  }
  const timestamp = block.extrinsics.find(extrinsic => api.tx.timestamp.set.is(extrinsic.method))?.method.args[0].toString();
  const time = Number(timestamp);
  return { tx, grant, confirmedAt: Number.isSafeInteger(time) && time > 0 ? Math.min(time, Date.now()) : Date.now() };
}

export async function readFinalizedGrant(request, height) {
  if (typeof request.tx !== 'string' || !/^0x[0-9a-f]{64}$/i.test(request.tx)) {
    throw new TestnetError('CLAIM_TX_MISSING', 'A saved claim transaction hash is required to verify a block.');
  }
  if (!Number.isSafeInteger(height) || height < 1) throw new Error('Enter a valid testnet block number.');
  const { FlopClient } = await import('@flop-labs/sdk');
  const client = await FlopClient.create({ endpoint: RPC, expectedGenesisHash: GENESIS });
  try {
    return await verifyFinalizedGrant(client.api, request, height);
  } finally {
    await client.disconnect();
  }
}
