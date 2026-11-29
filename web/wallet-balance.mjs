import { GENESIS, RPC } from './testnet.mjs';

const INTERVAL = 60_000;
const UNITS = 10n ** 18n;

function formatBalance(raw) {
  const units = BigInt(raw);
  if (units < 0n) throw new Error('Invalid finalized account balance.');
  const whole = units / UNITS;
  const remainder = units % UNITS;
  if (!remainder) return whole.toString();
  const fraction = remainder.toString().padStart(18, '0').slice(0, 6).replace(/0+$/, '');
  if (!fraction && !whole) return '<0.000001';
  if (!fraction) return whole.toString();
  return whole + '.' + fraction;
}

export function createBalanceReader() {
  let client;
  const connect = async () => {
    const { FlopClient } = await import('@flop-labs/sdk');
    return FlopClient.create({ endpoint: RPC, expectedGenesisHash: GENESIS });
  };
  return async address => {
    const current = client ??= connect();
    try {
      const { api } = await current;
      const head = await api.rpc.chain.getFinalizedHead();
      const account = await api.query.system.account.at(head, address);
      return account.data.free.toString();
    } catch (error) {
      if (client === current) {
        client = null;
        void current.then(connected => connected.disconnect(), () => {}).catch(() => {});
      }
      throw error;
    }
  };
}

export class WalletBalance {
  constructor(read = createBalanceReader()) {
    this.read = read;
  }

  view(address, revision) {
    if (!address) return { status: 'unselected' };
    if (address !== this.entry?.address || revision !== this.entry.revision) {
      const last = this.entry?.address === address ? this.entry : {};
      this.entry = { address, revision, value: last.value, checkedAt: last.checkedAt, next: 0 };
    }
    const entry = this.entry;
    if (!entry.pending && Date.now() >= entry.next) {
      entry.pending = true;
      void this.refresh(entry);
    }
    const { value, checkedAt, failed, pending } = entry;
    return { value, checkedAt, status: pending ? 'checking' : failed ? 'stale' : 'verified' };
  }

  async refresh(entry) {
    try {
      entry.value = formatBalance(await this.read(entry.address));
      entry.checkedAt = Date.now();
      entry.failed = false;
    } catch {
      entry.failed = true;
    } finally {
      entry.pending = false;
      entry.next = Date.now() + INTERVAL;
    }
  }
}
