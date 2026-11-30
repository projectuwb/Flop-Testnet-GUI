import { readFileSync } from 'node:fs';
import { lookup } from 'node:dns/promises';
import { inferenceSettings } from './inference.mjs';
import { flopMicros } from './inference-budget.mjs';
import { requestJson, TestnetError } from './testnet.mjs';

const listings = 'https://github.com/flop-labs/network/issues/1884';
const publishers = new Map([
  ['frederik-maker', { name: 'TensorMesh', host: /^edge-\d{2,3}\.f\.tensormesh\.app$/ }],
  ['joachimber', { name: 'FLOP Mesh', host: /^m\d{2,3}\.flopmesh\.com$/ }],
]);
const seed = JSON.parse(readFileSync(new URL('./miners-seed.json', import.meta.url), 'utf8'));
const refreshInterval = 60 * 60_000;
const statusInterval = 10 * 60_000;
const staleAfter = 24 * 60 * 60_000;

function verifiedRows(rows, fields, publisher) {
  return rows.flatMap(([miner, endpoint, model]) => {
    try {
      const settings = inferenceSettings({ miner, endpoint, model });
      const url = new URL(settings.endpoint);
      if (!publisher.host.test(url.hostname) || url.port || url.pathname !== '/') return [];
      return [{ ...settings, ...fields, operator: publisher.name, label: url.hostname.split('.')[0] }];
    } catch {
      return [];
    }
  });
}

export function parseOperatorListings(html) {
  const documents = html.matchAll(/<script type="application\/json" data-target="react-app.embeddedData">([\s\S]*?)<\/script>/g);
  const comments = [];
  function visit(value) {
    if (!value || typeof value !== 'object') return;
    if (publishers.has(value.author?.login) && typeof value.body === 'string' &&
        typeof value.url === 'string' && /^https:\/\/github\.com\/flop-labs\/network\/issues\/1884#issuecomment-\d+$/.test(value.url)) comments.push(value);
    Object.values(value).forEach(visit);
  }
  for (const [, json] of documents) visit(JSON.parse(json));
  const miners = new Map();
  comments.sort((a, b) => Date.parse(a.lastEditedAt ?? a.createdAt) - Date.parse(b.lastEditedAt ?? b.createdAt));
  for (const comment of comments) {
    const rows = comment.body.split('\n').filter(line => line.startsWith('|')).flatMap(line => {
      const fields = line.split('|').map(cell => cell.trim().replace(/^`|`$/g, ''));
      const miner = fields.find(cell => /^[1-9A-HJ-NP-Za-km-z]{46,50}$/.test(cell));
      const endpoint = fields.find(cell => cell.startsWith('https://'));
      const model = fields.find(cell => /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(cell));
      return miner && endpoint && model ? [[miner, endpoint, model]] : [];
    });
    const reported = comment.body.match(/(?:the )?minimum is (?:now )?(\d+(?:\.\d+)?)\s+FLOP per turn/i);
    const minimum = reported && flopMicros(reported[1]) > 0 ? Number(reported[1]) : null;
    const reportedAt = comment.lastEditedAt ?? comment.createdAt;
    const login = comment.author.login;
    const terms = /goes back to 3\.5 FLOP|protocol floor/i.test(comment.body) ? seed[login]?.terms : null;
    for (const entry of verifiedRows(rows, { source: comment.url, reportedAt, minimum, terms,
      reportedOnline: /open for direct/i.test(comment.body) }, publishers.get(login))) miners.set(entry.miner, entry);
  }
  return [...miners.values()];
}

export function minerCost(entry, ceiling) {
  if (entry.minimum === null || entry.minimum > ceiling) return null;
  return Math.min(ceiling, Math.max(0.02, entry.minimum));
}

export async function checkPublicMinerHost(endpoint) {
  let addresses;
  try {
    addresses = await lookup(new URL(endpoint).hostname, { all: true });
  } catch {
    throw new TestnetError('MINER_UNREACHABLE', 'The published miner hostname could not be resolved.');
  }
  // The approved operator publishes IPv4 endpoints. Skip a host if any answer
  // falls outside publicly routed IPv4, including transition and private ranges.
  if (!addresses.length || addresses.some(record => {
    const [a, b, c] = record.address.split('.').map(Number);
    return record.family !== 4 || a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113);
  })) throw new TestnetError('MINER_UNREACHABLE', 'The published miner hostname did not resolve to a supported public address.');
}

export class MinerDirectory {
  constructor(fetcher = fetch) {
    this.fetcher = fetcher;
    this.entries = Object.entries(seed).flatMap(([login, { rows, ...fields }]) => verifiedRows(rows,
      { ...fields, reportedOnline: true }, publishers.get(login)));
    this.metrics = new Map();
    this.failures = new Map();
  }

  async refresh(force = false) {
    if (this.loading) return this.loading;
    if (this.lastAttempt && Date.now() - this.lastAttempt < (force ? 15_000 : refreshInterval)) return;
    this.lastAttempt = Date.now();
    this.loading = this.load().finally(() => { this.loading = undefined; });
    return this.loading;
  }

  async load() {
    try {
      const response = await this.fetcher(listings, { redirect: 'error', signal: AbortSignal.timeout(9000) });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const entries = parseOperatorListings(await response.text());
      if (!entries.length) throw new Error('No recognized operator listings were returned');
      this.entries = entries;
      this.checkedAt = Date.now();
      this.issue = null;
    } catch (error) {
      this.issue = 'Miner refresh unavailable. Using the last loaded list. ' + error.message;
    }
  }

  view(proven) {
    return {
      miners: this.entries.map(entry => ({
        ...entry, ...this.metrics.get(entry.miner),
        stale: !(Date.now() - Date.parse(entry.reportedAt) < staleAfter),
        lastSuccess: proven?.[entry.miner]?.at,
        lastFailure: this.failures.get(entry.miner)?.at,
      })),
      checkedAt: this.checkedAt, issue: this.issue,
    };
  }

  candidateList(ceiling, proven, preferred, wallet) {
    return this.view(proven).miners.filter(entry =>
      entry.miner !== wallet && minerCost(entry, ceiling) !== null &&
      (this.failures.get(entry.miner)?.until ?? 0) <= Date.now() &&
      !(entry.chainActive === false && Date.now() - entry.chainChecked < statusInterval)
    ).sort((a, b) =>
      Number(b.miner === preferred) - Number(a.miner === preferred) ||
      Number(!b.stale) - Number(!a.stale) ||
      (b.lastSuccess ?? 0) - (a.lastSuccess ?? 0) ||
      Number(!!b.paidAt) - Number(!!a.paidAt) ||
      Number(!!b.reachableAt) - Number(!!a.reachableAt) ||
      a.minimum - b.minimum);
  }

  failed(entry) {
    const at = Date.now();
    this.failures.set(entry.miner, { at, until: at + statusInterval });
  }

  reachable(entry) {
    this.updateMetric(entry, { reachableAt: Date.now(), unreachableAt: null });
  }

  unreachable(entry) {
    this.updateMetric(entry, { unreachableAt: Date.now() });
  }

  updateMetric(entry, metrics) {
    this.metrics.set(entry.miner, { ...this.metrics.get(entry.miner), ...metrics });
  }

  async chainStatus(entry) {
    const previous = this.metrics.get(entry.miner);
    if (Date.now() - (previous?.chainChecked ?? 0) < statusInterval) return;
    this.updateMetric(entry, { chainChecked: Date.now() });
    try {
      const { response, data } = await requestJson('FLOP Scan', 'https://testnet.flopscan.io/api/miners/' + encodeURIComponent(entry.miner),
        { fetcher: this.fetcher, timeout: 6500 });
      if (!response.ok) return;
      const sessions = Array.isArray(data.work?.recentSessions) ? data.work.recentSessions : [];
      const paidAt = Math.max(0, ...sessions.filter(session => session.paymentStatus === 'PAID' &&
        String(session.status).toLowerCase() === 'settled').map(session => {
        const at = session.settlement?.timestamp ?? session.updatedAt;
        return (typeof at === 'number' ? at : Date.parse(at)) || 0;
      }));
      this.updateMetric(entry, { paidAt: paidAt || null, chainActive: typeof data.isActive === 'boolean'
        ? data.isActive && data.blacklisted !== true && data.calibration?.leaseState !== 'expired' : null });
    } catch {
      // A failed index lookup leaves chain status unknown.
    }
  }
}
