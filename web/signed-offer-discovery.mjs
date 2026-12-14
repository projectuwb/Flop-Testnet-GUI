import { accountBytes, GENESIS } from './testnet.mjs';

export const mailbox = 'https://mailbox.testnet.flop.network';
export const mesh = 'https://flopmesh.com';
const feeds = [[mailbox, 'FLOP mailbox'], [mesh, 'FLOP Mesh']];
const pageSize = 100;
const testnet = Buffer.from(GENESIS.slice(2), 'hex');

export function sdkModule(path) {
  return import(new URL('./' + path + '.js', import.meta.resolve('@flop-labs/sdk')));
}

export function compareSignedOffers(a, b) {
  if (a.minEscrow !== b.minEscrow) return a.minEscrow < b.minEscrow ? -1 : 1;
  return a.expiry === b.expiry ? 0 : a.expiry > b.expiry ? -1 : 1;
}

export async function findSignedMinerOffers({ maxEscrow, wallet, offset = 0, fetcher = fetch, matchEndpoint }) {
  const [sdk, { cappedOfferText, offerFromRow }, { verifyMinerEndpointAd, ENDPOINT_AD_REPUBLISH_MS }] = await Promise.all([
    import('@flop-labs/sdk'), sdkModule('compute-channel/offer-row'), sdkModule('miner-admission'),
  ]);
  const { computeChannel } = sdk;
  const account = accountBytes(wallet);
  const params = new URLSearchParams({ limit: String(pageSize), offset: String(offset) });
  const pages = await Promise.allSettled(feeds.map(async ([origin]) => {
    const response = await fetcher(origin + '/api/session-offers?' + params, {
      redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('HTTP ' + response.status);
    }
    const text = await cappedOfferText(response, 1024 * 1024);
    const rows = text && JSON.parse(text)?.data;
    if (!Array.isArray(rows)) throw new Error('Invalid or oversized offer listing');
    return rows.slice(0, pageSize);
  }));
  await computeChannel.ready();
  const offers = new Set();
  const matched = new Map();
  for (const page of pages) {
    if (page.status !== 'fulfilled') continue;
    for (const row of page.value) {
      try {
        const session = offerFromRow(row);
        const { offer, minerSignature } = session;
        const miner = accountBytes(offer.miner);
        if (miner.equals(account) || offer.forward || offer.minEscrow > maxEscrow ||
            offer.maxTurns < 1 || offer.maxDuration <= 0n ||
            !computeChannel.verify(miner, computeChannel.sessionOfferMessage(testnet, offer), minerSignature)) continue;
        const id = `${miner.toString('hex')}:${offer.nonce}`;
        offers.add(id);
        // Bare URLs on offer rows are venue metadata. Use an existing operator
        // listing or an account-signed endpoint ad bound to this offer's key.
        const wireAd = row.endpointAd ?? row.endpoint_ad;
        const ad = wireAd && typeof wireAd === 'object' ? verifyMinerEndpointAd(wireAd, testnet) : undefined;
        const age = ad && Date.now() - ad.issuedAtMs;
        const verifiedAd = ad && age >= -60_000 && age <= 3 * ENDPOINT_AD_REPUBLISH_MS &&
          miner.equals(ad.account) && Buffer.from(offer.enclaveKey).equals(ad.enclaveKey) ? ad : undefined;
        const entry = matchEndpoint(offer, verifiedAd?.endpoint, verifiedAd);
        if (!entry) continue;
        const minerId = miner.toString('hex');
        const alternates = matched.get(minerId) ?? new Map();
        alternates.set(`${id}:${entry.endpoint}:${Buffer.from(minerSignature).toString('hex')}`,
          { ...entry, sessionOffer: session });
        matched.set(minerId, alternates);
      } catch {
        // Bad rows neither become candidates nor prevent inspecting the rest of the page.
      }
    }
  }
  const candidates = [...matched.values()].map(alternates => {
    const sessionOffers = [...alternates.values()].sort((a, b) => compareSignedOffers(a.sessionOffer.offer, b.sessionOffer.offer));
    const { sessionOffer, ...miner } = sessionOffers[0];
    return { ...miner, sessionOffers };
  }).sort((a, b) => compareSignedOffers(a.sessionOffers[0].sessionOffer.offer, b.sessionOffers[0].sessionOffer.offer));
  return { candidates, offers: offers.size, unavailable: feeds.flatMap(([, label], i) => pages[i].status === 'rejected' ? [label] : []),
    nextOffset: pages.some(page => page.status === 'fulfilled' && page.value.length === pageSize) ? offset + pageSize : 0 };
}
