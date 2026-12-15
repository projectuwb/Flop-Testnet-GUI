import { accountBytes, GENESIS, RPC, requestJson } from './testnet.mjs';
import { createFinalizedReader } from './wallet-balance.mjs';
import { walletFloors } from './inference-budget.mjs';

const terminalEvents = ['Settled', 'TimedOutRefunded', 'ForceOpenExpired'];

async function terminalAt(api, hash, channel, escrow, events) {
  events ??= await api.query.system.events.at(hash);
  const terminal = events.find(({ phase, event }) => phase.isApplyExtrinsic && event.section === 'computeChannel' &&
    terminalEvents.includes(event.method) && event.data[0].toHex() === channel);
  if (!terminal) return null;
  const { block } = await api.rpc.chain.getBlock(hash);
  const tx = block.extrinsics[terminal.phase.asApplyExtrinsic.toNumber()]?.hash.toHex();
  if (!/^0x[0-9a-f]{64}$/i.test(tx ?? '')) return null;
  if (terminal.event.method !== 'Settled') return { refunded: true, tx };
  const minerPaid = BigInt(terminal.event.data[1].toString());
  const burned = BigInt(terminal.event.data[2].toString());
  const maximum = BigInt(escrow);
  if (minerPaid < 0n || burned < 0n || minerPaid + burned > maximum) return null;
  const spent = terminal.event.data[4]?.isTrue ? maximum : minerPaid + burned;
  const timestamp = block.extrinsics.find(extrinsic => extrinsic.method?.section === 'timestamp' && extrinsic.method.method === 'set');
  return { spent: Number(spent) / 1e18, minerPaid: Number(minerPaid) / 1e18, minerPaidRaw: String(minerPaid), channel, tx,
    ...(timestamp ? { settledAt: Number(timestamp.method.args[0].toString()) } : {}) };
}

export async function verifyMinerSettlement(api, channel, height, escrow) {
  const head = await api.rpc.chain.getFinalizedHead();
  if (height > (await api.rpc.chain.getHeader(head)).number.toNumber()) return null;
  return terminalAt(api, await api.rpc.chain.getBlockHash(height), channel, escrow);
}

export function channelRecoveryState(channel, height) {
  const { state, sla, openedAt } = channel;
  if (state.isPendingAck) {
    const deadline = Number(state.asPendingAck.ackDeadline.toString());
    return { state: 'PendingAck', deadline, method: height > deadline ? 'expireForceOpen' : null };
  }
  if (state.isOpen) {
    const deadline = Number(openedAt.toString()) + Number(sla.maxDuration.toString());
    return { state: 'Open', deadline, method: height > deadline ? 'timeout' : null };
  }
  if (state.isSettling) {
    const deadline = Number(state.asSettling.challengeEnd.toString());
    return { state: 'Settlement posted', deadline: Number.isSafeInteger(deadline) ? deadline : null,
      method: Number.isSafeInteger(deadline) && height > deadline ? 'finalize' : null };
  }
  return { state: state.type ?? 'Unknown', deadline: null, method: null };
}

async function scanTerminal(api, intent, from, to) {
  for (let start = from; start <= to; start += 4) {
    const heights = Array.from({ length: Math.min(4, to - start + 1) }, (_, index) => start + index);
    const matches = await Promise.all(heights.map(async height =>
      terminalAt(api, await api.rpc.chain.getBlockHash(height), intent.channelId, intent.escrow)));
    const match = matches.find(Boolean);
    if (match) return match;
  }
  return null;
}

function matchesAccount(a, b) {
  return accountBytes(a.toString()).equals(accountBytes(b));
}

export async function observeMiner(api, head, { intent, recovery, opening, nextBlock, canSign }) {
  const height = (await api.rpc.chain.getHeader(head)).number.toNumber();
  const raw = await api.query.computeChannel.channels.at(head, intent.channelId);
  if (raw.isSome && !raw.unwrap().state.isClosed) {
    const channel = raw.unwrap();
    if (!matchesAccount(channel.agent, intent.agent) || !matchesAccount(channel.miner, intent.miner) ||
        channel.escrow.toString() !== intent.escrow || channel.nonce.toString() !== intent.nonce) {
      throw new Error('Finalized channel does not match the saved wallet, miner, nonce and escrow.');
    }
    const status = channelRecoveryState(channel, height);
    if (recovery?.rejected && recovery.method === status.method) {
      return { waiting: true, detail: 'The last recovery call failed in a finalized block. Waiting for the channel state to change before another attempt. ' + recovery.rejected };
    }
    const detail = status.method
      ? `The finalized chain is past the ${status.state} deadline at block ${status.deadline}. ${status.method === 'finalize' ? 'Settlement can be finalized.' : 'Escrow can be refunded.'}`
      : status.deadline === null ? `Finalized chain shows ${status.state} at block ${height}.`
        : `Finalized chain shows ${status.state} at block ${height}. Deadline block ${status.deadline}.`;
    if (recovery && height < recovery.expires) {
      return { waiting: true, detail: `Waiting for recovery transaction ${recovery.tx} to finalize.` };
    }
    return { waiting: true, detail, method: canSign ? status.method : null, height, nextBlock: height + 1 };
  }

  if (recovery || nextBlock) {
    const first = nextBlock ?? recovery?.birth;
    const last = Math.min(height, first + 31);
    if (first <= last) {
      const terminal = await scanTerminal(api, intent, first, last);
      if (terminal) return terminal;
      if (opening && last === height && height >= opening.expires) return { unopened: true };
      return { waiting: true, detail: `Checking finalized channel events through block ${last}.`, nextBlock: last + 1,
        checkingHistory: last < height };
    }
  }
  // The journaled open can only land inside its signed mortal era. Any opened
  // channel would still be in storage or leave a terminal event in the scan.
  if (opening && height >= opening.expires && nextBlock > height) return { unopened: true };
  // A 404 or missing storage value does not establish a refund or a failed open.
  // The explorer can supply a block locator, which we verify on the chain.
  const { response, data } = await requestJson('FLOP Scan channel history', 'https://testnet.flopscan.io/api/compute-channels/' + intent.channelId,
    { timeout: 6000 });
  const locator = Number(data.statusBlockNumber);
  if (response.ok && ['PAID', 'REFUNDED'].includes(data.paymentStatus) && Number.isSafeInteger(locator) && locator > 0 && locator <= height) {
    const terminal = await terminalAt(api, await api.rpc.chain.getBlockHash(locator), intent.channelId, intent.escrow);
    if (terminal) return terminal;
  }
  return { waiting: true, detail: `Channel absent at finalized block ${height}; awaiting a settlement or refund event.` +
    (response.ok || response.status === 404 ? '' : ` FLOP Scan returned HTTP ${response.status}.`) };
}

const queryMiner = createFinalizedReader(observeMiner);

async function recoverMiner(intent, method, options) {
  const [{ FlopClient, computeChannel }, { loadBurnerSigner }] = await Promise.all([
    import('@flop-labs/sdk'), import('./inference.mjs'),
  ]);
  const signer = await loadBurnerSigner(options.readKey());
  if (!matchesAccount(signer.address, intent.agent)) throw new Error('The selected wallet does not match the saved inference channel.');
  const client = await FlopClient.createWithKeypair(RPC.replace('https:', 'wss:'), signer, { expectedGenesisHash: GENESIS });
  try {
    const api = client.api;
    const head = await api.rpc.chain.getFinalizedHead();
    const fresh = await observeMiner(api, head, { intent, canSign: options.active() });
    if (fresh.method !== method || !options.active()) return fresh;
    const prepared = await new computeChannel.FlopChainSubmitter(api, signer, true).prepare('computeChannel', method, [intent.channelId],
      async (at, bytes) => {
        const [account, fee] = await Promise.all([
          at.query.system.account(signer.address), at.call.transactionPaymentApi.queryInfo(bytes, bytes.length),
        ]);
        const { free, feeFloor } = walletFloors(account, at.consts.balances.existentialDeposit);
        if (free < BigInt(fee.partialFee.toString()) + feeFloor) {
          throw new Error('The wallet cannot cover the current ' + method + ' fee. Recovery will check again.');
        }
      });
    if (!options.active()) return fresh;
    const birth = Number(prepared.eraBirth);
    const recovery = { tx: prepared.txHash, birth, expires: birth + Number(prepared.eraPeriod), method };
    options.saveRecovery(recovery);
    try {
      const result = await prepared.send();
      if (result.blockHash) {
        const decoded = await terminalAt(api, result.blockHash, intent.channelId, intent.escrow);
        if (decoded) return decoded;
      }
    } catch (error) {
      if (error.code === 'TRANSACTION_FINALIZED_FAILED') options.saveRecovery({ ...recovery, rejected: error.message });
      throw error;
    }
    return { waiting: true, detail: 'Recovery transaction submitted. Checking its finalized outcome.' };
  } finally {
    await client.disconnect();
  }
}

export async function readMinerSettlement(intent, options = {}) {
  const { channelId, escrow } = intent;
  if (!/^0x[0-9a-f]{64}$/i.test(channelId ?? '') || !/^\d{1,39}$/.test(escrow ?? '')) return null;
  const status = await queryMiner({ intent, recovery: options.recovery, opening: options.opening,
    nextBlock: options.nextBlock, canSign: !!options.active?.() });
  if (status?.method && options.active?.()) return recoverMiner(intent, status.method, options);
  return status;
}
