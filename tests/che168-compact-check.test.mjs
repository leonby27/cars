import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { checkChe168CompactPage, verifyChe168CompactDetail } from '../scripts/lib/che168-compact-check.mjs';
import { assertChe168Evidence, assertVerifiedChe168Car, CHE168_IN_STOCK, che168DetailUrl } from '../scripts/lib/che168-result.mjs';

const { payloads: [example] } = JSON.parse(readFileSync(new URL('./fixtures/che168-english-specs.json', import.meta.url)));
const id = String(example.detail.infoid);
const url = che168DetailUrl(id);
const element = (tag, props) => ['$', tag, null, props];

function detailFlight() {
  const critical = { currentLocale: 'en', carId: id, carNotFound: false, ssrCarDetail: structuredClone(example.detail) };
  const specs = { currentLocale: 'en', carId: id, ssrSpecParam: structuredClone(example.specGroups) };
  const offer = { '@type': 'Offer', url, price: critical.ssrCarDetail.price, priceCurrency: 'USD', availability: CHE168_IN_STOCK };
  const view = [element('h1', { 'data-detail-title': '1', children: 'Geely – modèle' })];
  return {
    critical, specs, offer, view,
    response() {
      const schema = JSON.stringify({ '@graph': [{ '@type': 'Product', name: 'modèle', offers: offer }, { '@type': 'BreadcrumbList' }] });
      const row = [element('script', { type: 'application/ld+json', dangerouslySetInnerHTML: { __html: '$a' } }),
        element('div', { 'data-detail-page': '1', children: [
          element('div', { 'data-detail-ssr-root': '1', children: view }),
          element('$L1', { critical, belowFold: element('$5', { children: '$Lb' }) }),
        ] })];
      return {
        status: 200, url: `${url}?_rsc=d${id}`, contentType: 'text/x-component; charset=utf-8',
        text: `a:T${Buffer.byteLength(schema).toString(16)},${schema}2:${JSON.stringify(row)}\nb:${JSON.stringify(element('$L1', specs))}\n`,
      };
    },
  };
}

test('compact Che168 evidence reaches the catalog write boundary with this car and its own specifications', async () => {
  const fixture = detailFlight();
  const page = { evaluate: async (_fn, options) => {
    assert.equal(options.target, `${url}?_rsc=d${id}`);
    return fixture.response();
  } };
  const result = await checkChe168CompactPage(page, id, { requireCar: true });
  assert.equal(result.verdict, 'alive');
  assert.equal(result.evidence.source, 'compact-active-card');
  assert.equal(result.car.id, `che168-${id}`);
  assert.deepEqual(result.payload.specGroups, example.specGroups);
  assertVerifiedChe168Car(result.car);
  assert.throws(() => assertChe168Evidence(result.evidence, id, 'sold'), { code: 'CHE168_INTEGRITY_FAILED' });
  const altered = { ...result.evidence, stockOffer: { ...result.evidence.stockOffer, url: che168DetailUrl('60591843') } };
  assert.throws(() => assertChe168Evidence(altered, id, 'alive', result.price), { code: 'CHE168_INTEGRITY_FAILED' });
});

test('compact Che168 checks defer missing or conflicting evidence to the public page', () => {
  const cases = [
    ['recommendation after a null detail', ({ critical }) => {
      critical.ssrCarDetail = null;
      critical.ssrSimilarCars = [{ infoid: 60591843, price: 11410 }];
    }],
    ['foreign listing', ({ critical }) => { critical.ssrCarDetail.infoid = 60591843; }],
    ['foreign page', ({ critical }) => { critical.carId = '60591843'; }],
    ['source marks the car missing', ({ critical }) => { critical.carNotFound = true; }],
    ['sold panel despite a retained price and title', ({ view }) => { view.push(element('div', { 'data-detail-soldout': '1' })); }],
    ['absent title', ({ view }) => { view.length = 0; }],
    ['foreign offer', ({ offer }) => { offer.url = che168DetailUrl('60591843'); }],
    ['inconsistent price', ({ offer }) => { offer.price = Number(offer.price) + 1; }],
    ['wrong currency', ({ offer }) => { offer.priceCurrency = 'CNY'; }],
    ['missing stock signal', ({ offer }) => { delete offer.availability; }],
  ];
  for (const [name, mutate] of cases) {
    const fixture = detailFlight();
    mutate(fixture);
    assert.equal(verifyChe168CompactDetail(id, fixture.response()), null, name);
  }
  const response = detailFlight().response();
  for (const override of [{ status: 429 }, { contentType: 'text/html' }, { url }, { text: response.text.slice(0, -20) }]) {
    assert.equal(verifyChe168CompactDetail(id, { ...response, ...override }), null);
  }
});

test('compact Che168 data without this car’s specifications falls back for imports', async () => {
  const fixture = detailFlight();
  fixture.specs.carId = '60591843';
  const page = { evaluate: async () => fixture.response() };
  const check = await checkChe168CompactPage(page, id);
  assert.equal(check.verdict, 'alive');
  assert.deepEqual(check.payload.specGroups, []);
  assert.equal(await checkChe168CompactPage(page, id, { requireCar: true }), null);
});
