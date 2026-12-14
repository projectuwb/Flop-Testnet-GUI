import { readFileSync } from 'node:fs';
import { lookup } from 'node:dns/promises';
import { BlockList } from 'node:net';
import { inferenceSettings } from './inference.mjs';
import { flopMicros } from './inference-budget.mjs';
import { findSignedMinerOffers } from './signed-offer-discovery.mjs';
import { accountBytes, requestJson, TestnetError } from './testnet.mjs';

const listings = 'https://github.com/flop-labs/network/issues/1884';
const directSessions = 'https://github.com/flop-labs/network/issues/1338';
const communityTools = 'https://github.com/flop-labs/network/issues/2162';
const publishers = new Map([
  ['frederik-maker', { name: 'TensorMesh', host: /^edge-\d{2,3}\.f\.tensormesh\.app$/ }],
  ['joachimber', { name: 'FLOP Mesh', host: /^m\d{2,3}\.flopmesh\.com$/ }],
  ['AMCONSEIL', { name: 'Collectif FLOP', host: /^antju2?\.5-am\.fr$/ }],
  ['BloodMaryDev', { name: 'Ambitious Labs', host: /^m\d{2}\.ambitiouslabs\.duckdns\.org$/ }],
  ['woodfuturebj-boop', { name: 'GPUPark', host: /^m\d{1,2}\.gpupark\.xyz$/ }],
  ['bitscale-listing', { name: 'Bitscale.vc', host: /^m\d{1,2}-flop\.quantnode\.xyz$/ }],
  ['sshamanov', { name: 'Bitscale.vc', host: /^m0[1-8]-flop\.quantnode\.xyz$/, port: '8443' }],
  ['luckyinno', { name: 'Luckyinno', host: /^miner[12]\.luckyinno\.com$/ }],
]);
const tensorMeshFeed = 'https://flop.tensormesh.app/api/miners';
const seed = JSON.parse(readFileSync(new URL('./miners-seed.json', import.meta.url), 'utf8'));
const refreshInterval = 60 * 60_000;
const statusInterval = 10 * 60_000;
const staleAfter = 24 * 60 * 60_000;
const tensorMeshTerms = 'Operator minimum can change. Transaction fees are additional.';

function matchesPublisher(url, publisher) {
  return publisher.host.test(url.hostname) && url.port === (publisher.port ?? '') && url.pathname === '/';
}

function verifiedRows(rows, fields, publisher) {
  return rows.flatMap(([miner, endpoint, model, minimum]) => {
    try {
      const settings = inferenceSettings({ miner, endpoint, model });
      const url = new URL(settings.endpoint);
      if (!matchesPublisher(url, publisher)) return [];
      return [{ ...settings, ...fields, minimum: minimum ?? fields.minimum, operator: publisher.name, label: url.hostname.split('.')[0] }];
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
    const source = /^https:\/\/github\.com\/flop-labs\/network\/issues\/(1884|1338|2162)#issuecomment-\d+$/.exec(value.url);
    if (publishers.has(value.author?.login) && typeof value.body === 'string' &&
        ((source?.[1] === '1884' && value.author.login !== 'sshamanov') ||
          (source?.[1] === '1338' && value.author.login === 'BloodMaryDev') ||
          (source?.[1] === '2162' && value.author.login === 'sshamanov'))) comments.push(value);
    Object.values(value).forEach(visit);
  }
  for (const [, json] of documents) visit(JSON.parse(json));
  const miners = new Map(Object.entries(seed).flatMap(([login, { rows, ...fields }]) =>
    verifiedRows(rows, { ...fields, reportedOnline: true }, publishers.get(login)).map(entry => [entry.miner, entry])));
  let recognized = false;
  comments.sort((a, b) => Date.parse(a.lastEditedAt ?? a.createdAt) - Date.parse(b.lastEditedAt ?? b.createdAt));
  for (const comment of comments) {
    const login = comment.author.login;
    const operator = publishers.get(login);
    const directFleetUpdate = login === 'BloodMaryDev' && /17 Qwen3-4B Testnet miners open for direct sessions/i.test(comment.body);
    const forceMinimum = login === 'BloodMaryDev'
      ? /(?:for\s+`?--via force`?[,\s]+|force-open\s+minimum\s*[:=]?\s*)(?:please escrow at least\s+)?\*{0,2}`?(\d+(?:\.\d+)?)\s+FLOP/i.exec(comment.body)?.[1]
      : undefined;
    const rows = comment.body.split('\n').filter(line => line.startsWith('|')).flatMap(line => {
      const fields = line.split('|').map(cell => cell.trim().replace(/^`|`$/g, ''));
      const miner = fields.find(cell => /^[1-9A-HJ-NP-Za-km-z]{46,50}$/.test(cell));
      const endpoint = fields.find(cell => cell.startsWith('https://'));
      const model = fields.find(cell => /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(cell)) ??
        (login === 'BloodMaryDev' && /\bqwen\/qwen3-4b\b/i.test(comment.body) ? 'qwen/qwen3-4b' : undefined);
      return miner && endpoint && model ? [[miner, endpoint, model]] : [];
    });
    const reported = login === 'BloodMaryDev' ? forceMinimum ?? (directFleetUpdate
      ? /\bminimum escrow (\d+(?:\.\d+)?)\s+FLOP/i.exec(comment.body)?.[1] : undefined)
      : /\bminimum(?: escrow)?\s+(?:is\s+)?(?:now\s+)?(\d+(?:\.\d+)?)\s+FLOP per (?:turn|session)/i.exec(comment.body)?.[1];
    const minimum = flopMicros(reported) > 0 ? Number(reported) : null;
    const reportedAt = comment.lastEditedAt ?? comment.createdAt;
    if (!Number.isFinite(Date.parse(reportedAt))) continue;
    if (login === 'AMCONSEIL') {
      for (const listing of comment.body.split(/^\d+\. /m).slice(1)) {
        const model = /\b(qwen\/[a-z0-9.-]+)\b/i.exec(listing)?.[1];
        const miner = /Account:\s*`([1-9A-HJ-NP-Za-km-z]{46,50})`/i.exec(listing)?.[1];
        const endpoint = /Endpoint:\s*`(https:\/\/[^`]+)`/i.exec(listing)?.[1];
        const price = /Min escrow:\s*\*\*`(\d+(?:\.\d+)?)\s+FLOP`/i.exec(listing)?.[1];
        if (model && miner && endpoint) rows.push([miner, endpoint, model, flopMicros(price) > 0 ? Number(price) : null]);
      }
    }
    const terms = login === 'frederik-maker' ? tensorMeshTerms : seed[login]?.terms;
    const entries = verifiedRows(rows, { source: comment.url, reportedAt, terms, minimum,
      ...(login === 'sshamanov' ? { forceOpen: false } : {}),
      reportedOnline: /open for direct|Testnet miners live/i.test(comment.body) }, operator);
    for (const entry of entries) {
      const prior = miners.get(entry.miner);
      if (!prior || Date.parse(prior.reportedAt) <= Date.parse(reportedAt)) {
        // A table without current force-open terms may add a miner for manual use.
        // An offer minimum must never overwrite an explicit force-open minimum.
        if (login === 'BloodMaryDev' && prior && minimum === null) continue;
        miners.set(entry.miner, entry);
      }
    }
    recognized ||= entries.length > 0;
    const fleetTerms = (login === 'frederik-maker' && !entries.length && /tensormesh/i.test(comment.body)) ||
      (login === 'BloodMaryDev' && (directFleetUpdate || /all 17|our Qwen3-4B miners/i.test(comment.body)));
    if (minimum !== null && fleetTerms) {
      for (const [address, entry] of miners) {
        if (entry.operator !== operator.name || Date.parse(entry.reportedAt) > Date.parse(reportedAt)) continue;
        miners.set(address, { ...entry, minimum, terms, source: comment.url, reportedAt });
        recognized = true;
      }
    }
  }
  return recognized ? [...miners.values()] : [];
}

export function minerCost(entry, ceiling) {
  if (entry.forceOpen === false || entry.minimum === null || entry.minimum > ceiling) return null;
  return ceiling;
}

const nonPublicV6 = new BlockList();
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3ffe::', 16], ['3fff::', 20]]) {
  nonPublicV6.addSubnet(address, prefix, 'ipv6');
}

export async function checkPublicMinerHost(endpoint, resolve = lookup) {
  let addresses;
  try {
    addresses = await resolve(new URL(endpoint).hostname, { all: true });
  } catch {
    throw new TestnetError('MINER_UNREACHABLE', 'The published miner hostname could not be resolved.');
  }
  // Accept public A and AAAA answers. Reject mixed public and private answers,
  // including IPv6 transition ranges which can embed a private IPv4 address.
  if (!addresses.length || addresses.some(record => {
    if (record.family === 6) {
      const prefix = Number.parseInt(record.address.split(':')[0], 16);
      return !(prefix >= 0x2000 && prefix < 0x4000) || nonPublicV6.check(record.address, 'ipv6');
    }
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
      const pages = await Promise.allSettled([listings, listings + '?timeline_page=1', directSessions, communityTools].map(async url => {
        const response = await this.fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(9000) });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        return response.text();
      }));
      if (pages.every(page => page.status === 'rejected')) throw pages[0].reason;
      const entries = parseOperatorListings(pages.flatMap(page => page.status === 'fulfilled' ? [page.value] : []).join('\n'));
      if (!entries.length) throw new Error('No recognized operator listings were returned');
      this.entries = await this.refreshModels(entries);
      this.checkedAt = Date.now();
      this.issue = null;
    } catch (error) {
      this.issue = 'Miner refresh unavailable. Using the last loaded list. ' + error.message;
    }
  }

  async refreshModels(entries) {
    try {
      const { response, data } = await requestJson('TensorMesh miner directory', tensorMeshFeed, { fetcher: this.fetcher, timeout: 5000 });
      if (!response.ok || !Array.isArray(data.data)) return entries;
      const models = new Map(data.data.map(entry => [entry.miner, entry]));
      return entries.map(entry => {
        const current = models.get(entry.miner);
        if (entry.operator !== 'TensorMesh' || current?.endpoint?.replace?.(/\/$/, '') !== entry.endpoint.replace(/\/$/, '') ||
            typeof current.model !== 'string' || !/^qwen\/[a-z0-9_.-]{1,70}$/i.test(current.model)) return entry;
        return { ...entry, model: current.model, modelCheckedAt: Date.now() };
      });
    } catch {
      return entries;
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

  async signedCandidates(maxEscrow, wallet, offset) {
    const miners = this.view().miners;
    const available = new Map(miners.filter(entry => this.eligible(entry, wallet)).map(entry => [accountBytes(entry.miner).toString('hex'), entry]));
    const known = new Set(miners.map(entry => accountBytes(entry.miner).toString('hex')));
    return findSignedMinerOffers({ maxEscrow, wallet, offset, fetcher: this.fetcher, matchEndpoint: (offer, endpoint, ad) => {
      const key = accountBytes(offer.miner).toString('hex');
      const existing = available.get(key);
      if (existing || known.has(key) || !ad) return existing;
      // Automatic connections to newly advertised ports are scoped to the
      // independently published operator origins. The proof still binds the peer to the offer.
      const url = new URL(endpoint);
      const publisher = [...publishers.values()].find(publisher => matchesPublisher(url, publisher));
      if (!publisher) return undefined;
      const settings = inferenceSettings({ miner: offer.miner, endpoint, model: '0x' + Buffer.from(offer.modelHash).toString('hex') });
      const entry = { ...settings, label: url.host, operator: publisher.name, minimum: null };
      return this.eligible(entry, wallet) ? { ...entry, advertisedModelHash: ad.modelIdentityHash } : undefined;
    } });
  }

  eligible(entry, wallet) {
    return entry.miner !== wallet && (this.failures.get(entry.miner)?.until ?? 0) <= Date.now() &&
      !(entry.chainActive === false && Date.now() - entry.chainChecked < statusInterval);
  }

  candidateList(ceiling, proven, preferred, wallet, signedOffers = false) {
    return this.view(proven).miners.filter(entry => this.eligible(entry, wallet) &&
      (signedOffers || minerCost(entry, ceiling) !== null)).sort((a, b) =>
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
