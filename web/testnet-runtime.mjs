import { readFileSync } from 'node:fs';
import { GENESIS, RPC, requestJson, TestnetError } from './testnet.mjs';

const day = 86_400_000;
const retry = 300_000;
const sdkVersion = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).dependencies['@flop-labs/sdk'];

export async function readRuntime(fetcher = fetch) {
  async function rpc(id, method, params) {
    const { response, data } = await requestJson('Testnet runtime RPC', RPC, {
      fetcher, timeout: 8000, body: { jsonrpc: '2.0', id, method, params },
    });
    if (!response.ok || data.id !== id || !Object.hasOwn(data, 'result')) {
      throw new TestnetError('RUNTIME_RPC_ERROR', 'The Testnet RPC did not return a valid runtime check.');
    }
    return data.result;
  }
  const [genesis, head] = await Promise.all([rpc(1, 'chain_getBlockHash', [0]), rpc(2, 'chain_getFinalizedHead', [])]);
  if (genesis !== GENESIS) throw new TestnetError('RUNTIME_GENESIS_MISMATCH', 'The runtime RPC points to a different chain.');
  if (!/^0x[0-9a-f]{64}$/i.test(head ?? '')) throw new TestnetError('RUNTIME_RPC_ERROR', 'The Testnet RPC did not return a finalized head.');
  const result = await rpc(3, 'state_getRuntimeVersion', [head]);
  if (result?.specName !== 'flop-testnet' || !Number.isSafeInteger(result.specVersion)) {
    throw new TestnetError('RUNTIME_RPC_ERROR', 'The finalized runtime could not be verified.');
  }
  return result.specVersion;
}

export class TestnetRuntime {
  constructor(read = readRuntime, supported = async () => (await import('@flop-labs/sdk')).SUPPORTED_SPEC_VERSIONS) {
    this.read = read;
    this.supported = supported;
    this.state = { status: 'waiting', sdkVersion };
  }

  check(force = false) {
    if (this.pending) return this.pending;
    if (!force && this.state.nextCheck > Date.now()) return Promise.resolve(this.state);
    this.pending = this.refresh().finally(() => { this.pending = null; });
    return this.pending;
  }

  async refresh() {
    try {
      const [spec, supported] = await Promise.all([this.read(), this.supported()]);
      const now = Date.now();
      this.state = { status: supported.includes(spec) ? 'supported' : 'update_required', sdkVersion,
        spec, checkedAt: now, nextCheck: now + day };
    } catch (error) {
      this.state = { ...this.state, status: 'unavailable', issue: error instanceof TestnetError
        ? error.message : 'The app could not check the current Testnet runtime.', nextCheck: Date.now() + retry };
    }
    return this.state;
  }
}
