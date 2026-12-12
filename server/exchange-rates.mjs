import { applyRates, checkedRates, currentRates, estimateKey, rateVersion } from "../src/exchange-rates.js";

export async function readRates(db, { lock = false } = {}) {
  const { rows } = await db.query("SELECT rates FROM catalog_exchange_rates WHERE singleton" + (lock ? " FOR SHARE" : ""));
  return checkedRates(rows[0]?.rates);
}

export async function loadRates(db, options) {
  const next = await readRates(db, options);
  const before = rateVersion();
  applyRates(next);
  return before !== rateVersion();
}

// Never clear a good snapshot on connection loss. Coalesce concurrent refreshes.
export function rateReader(db, onChange) {
  let pending;
  return () => pending ??= readRates(db).then(next => {
    const changed = estimateKey(currentRates) !== estimateKey(next);
    applyRates(next);
    if (changed) onChange();
  }).finally(() => { pending = undefined; });
}

export function embedRates(html, rates) {
  // checkedRates limits the values to numbers and a validated calendar date.
  return html.replace("</head>", `<meta name="abcars-rates" content='${JSON.stringify(checkedRates(rates))}'></head>`);
}
