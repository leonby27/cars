import { buildVerifiedChe168Car } from './che168-public-check.mjs';
import { CHE168_IN_STOCK, CHE168_VERIFICATION_VERSION, che168DetailOutcome, che168DetailUrl } from './che168-result.mjs';
import { positiveSourceAmount } from './source-money.mjs';

const COMPACT_TIMEOUT_MS = 10_000;
const LENGTH_TAGS = new Set('TAOobUSsLlGgMmV');

const compactUrl = url => `${url}?_rsc=d${url.split('/').at(-1)}`;

// Flight text records have a UTF-8 byte count and may contain newlines. Keep
// model records and referenced text separate from CSS and protocol hints.
function readFlightRecords(text) {
  const bytes = Buffer.from(text);
  const models = new Map();
  const strings = new Map();
  for (let offset = 0; offset < bytes.length;) {
    const colon = bytes.indexOf(58, offset);
    if (colon < 0 || colon + 1 >= bytes.length) throw Error('Incomplete Flight record');
    const id = bytes.toString('ascii', offset, colon);
    if (!/^[\da-f]*$/.test(id)) throw Error('Invalid Flight record ID');
    const tag = String.fromCharCode(bytes[colon + 1]);
    if (LENGTH_TAGS.has(tag)) {
      const comma = bytes.indexOf(44, colon + 2);
      const length = bytes.toString('ascii', colon + 2, comma);
      if (comma < 0 || !/^[\da-f]+$/.test(length)) throw Error('Invalid Flight record length');
      const end = comma + 1 + Number.parseInt(length, 16);
      if (end > bytes.length) throw Error('Incomplete Flight text');
      if (tag === 'T') {
        if (strings.has(id) || models.has(id)) throw Error('Duplicate Flight record');
        strings.set(id, bytes.toString('utf8', comma + 1, end));
      }
      offset = end;
    } else {
      const end = bytes.indexOf(10, colon + 1);
      if (end < 0 || tag === 'E') throw Error('Incomplete Flight model');
      if (tag === '[' || tag === '{') {
        if (models.has(id) || strings.has(id)) throw Error('Duplicate Flight record');
        models.set(id, JSON.parse(bytes.toString('utf8', colon + 1, end)));
      }
      offset = end + 1;
    }
  }
  return { models, strings };
}

const elementProps = node => Array.isArray(node) && node[0] === '$' ? node[3] : null;

function detailHasActiveTitle(children) {
  if (!Array.isArray(children)) return { titles: 0, unavailable: false };
  const props = elementProps(children);
  if (props) {
    const nested = detailHasActiveTitle(props.children);
    const title = children[1] === 'h1' && props['data-detail-title'] === '1' && typeof props.children === 'string' && props.children.trim();
    return {
      titles: nested.titles + Number(Boolean(title)),
      unavailable: nested.unavailable || ['data-detail-soldout', 'data-detail-soldout-title', 'data-detail-soldout-desc', 'data-detail-load-error']
        .some(marker => Object.hasOwn(props, marker)),
    };
  }
  return children.reduce((state, child) => {
    const nested = detailHasActiveTitle(child);
    return { titles: state.titles + nested.titles, unavailable: state.unavailable || nested.unavailable };
  }, { titles: 0, unavailable: false });
}

function readOffers(node, strings) {
  const props = elementProps(node);
  if (node?.[1] !== 'script' || props?.type !== 'application/ld+json') return [];
  const value = props.dangerouslySetInnerHTML?.__html;
  if (typeof value !== 'string') return [];
  const reference = /^\$([\da-f]+)$/.exec(value);
  const json = reference ? strings.get(reference[1]) : value;
  if (!json) throw Error('Missing Flight structured data');
  const schema = JSON.parse(json);
  const nodes = Array.isArray(schema?.['@graph']) ? schema['@graph'] : [schema];
  return nodes.filter(item => item?.['@type'] === 'Product').map(item => item.offers);
}

export function verifyChe168CompactDetail(externalId, response, attemptedAt = new Date().toISOString()) {
  const url = che168DetailUrl(externalId);
  if (!url || response.status !== 200 || response.url !== compactUrl(url)
    || !/^text\/x-component(?:\s*;|$)/i.test(response.contentType ?? '') || !response.text) return null;

  try {
    const { models, strings } = readFlightRecords(response.text);
    // Product data and the detail page share one model row. Its page holds
    // the SSR view and the critical props for this car, outside recommendations.
    const detailRows = [...models.values()].filter(row => Array.isArray(row) && row.some(node => elementProps(node)?.['data-detail-page'] === '1'));
    if (detailRows.length !== 1) return null;
    const row = detailRows[0];
    const pages = row.map(elementProps).filter(props => props?.['data-detail-page'] === '1');
    if (pages.length !== 1 || !Array.isArray(pages[0].children)) return null;
    const children = pages[0].children.map(elementProps).filter(Boolean);
    const components = children.filter(props => props.critical && Object.hasOwn(props.critical, 'ssrCarDetail'));
    if (components.length !== 1) return null;
    const { critical, belowFold } = components[0];
    if (critical.currentLocale !== 'en' || String(critical.carId) !== String(externalId) || critical.carNotFound !== false) return null;
    const roots = children.filter(props => props['data-detail-ssr-root'] === '1');
    if (roots.length !== 1) return null;
    const { titles, unavailable } = detailHasActiveTitle(roots[0].children);
    if (titles !== 1 || unavailable) return null;

    const specRef = /^\$L?([\da-f]+)$/.exec(elementProps(belowFold)?.children);
    const specs = elementProps(models.get(specRef?.[1]));
    const specGroups = specs?.currentLocale === 'en' && String(specs.carId) === String(externalId) && Array.isArray(specs.ssrSpecParam)
      ? specs.ssrSpecParam : [];
    const payload = { detail: critical.ssrCarDetail, specGroups };
    const result = che168DetailOutcome(payload, externalId, response.status);
    if (result.verdict !== 'alive') return null;
    const offers = row.flatMap(node => readOffers(node, strings));
    if (offers.length !== 1) return null;
    const [offer] = offers;
    if (offer?.['@type'] !== 'Offer' || offer.url !== url || offer.availability !== CHE168_IN_STOCK
      || offer.priceCurrency !== 'USD' || positiveSourceAmount(offer.price) !== result.price) return null;
    return { ...result, payload, attemptedAt, evidence: {
      version: CHE168_VERIFICATION_VERSION, externalId: String(externalId), returnedId: String(payload.detail.infoid),
      source: 'compact-active-card', url, status: response.status, observedAt: new Date().toISOString(),
      amount: result.price, currency: 'USD', basis: 'Vehicle Price',
      stockOffer: { url: offer.url, availability: offer.availability, amount: result.price, currency: offer.priceCurrency },
    } };
  } catch {
    return null;
  }
}

export async function checkChe168CompactPage(page, externalId, { requireCar = false } = {}) {
  const url = che168DetailUrl(externalId);
  if (!url) return null;
  const attemptedAt = new Date().toISOString();
  let timer;
  try {
    const request = page.evaluate(async ({ target, timeout }) => {
      const response = await fetch(target, {
        headers: { RSC: '1' }, credentials: 'same-origin', mode: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(timeout),
      });
      const contentType = response.headers.get('content-type');
      const text = response.ok && /^text\/x-component(?:\s*;|$)/i.test(contentType ?? '') ? await response.text() : '';
      return { status: response.status, url: response.url, contentType, text };
    }, { target: compactUrl(url), timeout: COMPACT_TIMEOUT_MS });
    // Bound the browser call as well as fetch, in case the page stops replying.
    const response = await Promise.race([request, new Promise(resolve => { timer = setTimeout(resolve, COMPACT_TIMEOUT_MS); })]);
    const result = response && verifyChe168CompactDetail(externalId, response, attemptedAt);
    if (!result || !requireCar) return result || null;
    if (!result.payload.specGroups.length) return null;
    const car = buildVerifiedChe168Car(result);
    return car ? { ...result, car } : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
