import { GENESIS, RPC, requestJson, TestnetError } from './testnet.mjs';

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

async function connectBalanceRpc() {
  const { ApiPromise, HttpProvider } = await import('@polkadot/api');
  // Use standard read-only Substrate RPC and chain metadata. FLOP's signing
  // compatibility gate still applies to every signed inference operation.
  class BalanceProvider extends HttpProvider {
    sequence = 0;

    async send(method, params) {
      const id = ++this.sequence;
      const { response, data } = await requestJson('Wallet balance RPC', RPC, {
        body: { jsonrpc: '2.0', id, method, params }, timeout: 10_000,
      });
      if (!response.ok) throw new TestnetError('HTTP_' + response.status, 'Wallet balance RPC returned HTTP ' + response.status + '.');
      if (data.id !== id || !Object.hasOwn(data, 'result')) {
        throw new TestnetError('BALANCE_RPC_RESPONSE', 'The testnet RPC did not return a usable balance response.');
      }
      return data.result;
    }
  }
  const api = new ApiPromise({ provider: new BalanceProvider(RPC), noInitWarn: true, throwOnConnect: true });
  let timer;
  try {
    return await Promise.race([api.isReadyOrError, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new TestnetError('BALANCE_RPC_TIMEOUT', 'Connecting to the wallet balance RPC timed out.')), 20_000);
    })]);
  } catch (error) {
    await api.disconnect().catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function createBalanceReader(connect = connectBalanceRpc) {
  let client;
  return async address => {
    const current = client ??= connect();
    try {
      const api = await current;
      if (api.genesisHash.toHex() !== GENESIS) {
        throw new TestnetError('BALANCE_GENESIS_MISMATCH', 'The balance RPC belongs to a different chain.');
      }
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
    const { value, checkedAt, issue, issueCode, pending } = entry;
    return { value, checkedAt, issue, issueCode, status: pending ? 'checking' : issue ? 'stale' : 'verified' };
  }

  async refresh(entry) {
    try {
      entry.value = formatBalance(await this.read(entry.address));
      entry.checkedAt = Date.now();
      entry.issue = undefined;
      entry.issueCode = undefined;
    } catch (error) {
      entry.issueCode = error instanceof TestnetError ? error.code : 'BALANCE_READ_FAILED';
      entry.issue = error instanceof TestnetError ? error.message : 'Could not read finalized account data from the testnet RPC.';
    } finally {
      entry.pending = false;
      entry.next = Date.now() + INTERVAL;
    }
  }
}
