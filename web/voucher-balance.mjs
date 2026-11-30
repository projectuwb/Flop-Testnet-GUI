import { GENESIS, TestnetError } from './testnet.mjs';
import { createFinalizedReader, formatBalance } from './wallet-balance.mjs';

export async function readAgentVouchers(at, address) {
  const [configuration, cutoff] = await Promise.all([
    at.query.retainedBootstrap?.configuration?.(), at.query.retainedMint?.cutoff?.(),
  ]);
  if (!configuration?.isSome || !at.query.assets?.account || !at.query.assets?.asset || !at.query.ledger?.instruments) {
    throw new TestnetError('VOUCHER_LEDGER_UNAVAILABLE', 'Testnet voucher configuration is unavailable.');
  }
  const { deployment, descriptors } = configuration.unwrap();
  if (deployment.genesis.toHex() !== GENESIS || deployment.environment.toString() !== 'Testnet' ||
      deployment.instruments.length !== descriptors.length) {
    throw new TestnetError('VOUCHER_LEDGER_UNVERIFIED', 'Could not verify the Testnet voucher campaign configuration.');
  }
  const agents = deployment.instruments.filter((_, index) => descriptors[index].source.toString() === 'Agent');
  if (agents.length !== 1) throw new TestnetError('VOUCHER_LEDGER_UNVERIFIED', 'Could not identify a single agent voucher asset.');
  const [id] = agents;
  const [descriptor, asset, account] = await Promise.all([
    at.query.ledger.instruments(id), at.query.assets.asset(id), at.query.assets.account(id, address),
  ]);
  if (!descriptor.isSome || descriptor.unwrap().source.toString() !== 'Agent' ||
      descriptor.unwrap().campaign.toHex() !== deployment.campaign.toHex() ||
      descriptor.unwrap().genesis.toHex() !== GENESIS || !asset.isSome) {
    throw new TestnetError('VOUCHER_LEDGER_UNVERIFIED', 'Could not verify the registered agent voucher asset.');
  }
  return { raw: account.isSome ? account.unwrap().balance.toString() : '0',
    asset: id.toHex(), cutoff: cutoff?.isSome ? Number(cutoff.unwrap().toString()) : null };
}

export function createVoucherReader() {
  return createFinalizedReader(async (api, head, address) => readAgentVouchers(await api.at(head), address));
}

export function formatVoucherBalance(result) {
  // The Testnet mint credits agent units in the same atomic units as escrow.
  // The chain's asset metadata does not currently set display decimals.
  return formatBalance(result.raw);
}
