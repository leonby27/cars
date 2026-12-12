import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fetchRates } from "../scripts/lib/nbrb.mjs";
import { publishRates } from "../scripts/lib/reprice.mjs";
import { embedRates, rateReader } from "../server/exchange-rates.mjs";
import { applyRates, applyResponseRates, checkedRates, currentRates, estimateKey, fallbackRates } from "../src/exchange-rates.js";
import { PRICING, usdToRub, estimateLandedCost } from "../src/pricing.js";
import { parseQueryRanges } from "../src/search-query.js";

const next = { ...fallbackRates, rateDate: "13.12.2026", usdByn: 4, cnyBynPer10: 5, krwBynPer1000: 2, rubBynPer100: 5 };
const today = Date.parse("2026-12-12T21:05:00Z");
function bank(overrides = {}) {
  return async url => {
    const code = new URL(url).pathname.split("/").pop();
    const [scale, amount] = { USD:[1, 4], CNY:[100, 50], EUR:[1, next.eurByn], RUB:[10, 0.5], KRW:[100, 0.2] }[code];
    return { ok:true, json:async () => ({ Cur_Abbreviation:code, Date:"2026-12-13T00:00:00",
      Cur_OfficialRate:amount, Cur_Scale:scale, ...overrides[code] }) };
  };
}

test("НБРБ: полная котировка на минскую дату, пересчёт номиналов, отказ при сбое любой валюты", async () => {
  assert.deepEqual(await fetchRates(bank(), today), next);
  for (const invalid of [{ Cur_Abbreviation:"EUR" }, { Date:"2026-12-12" }, { Cur_Scale:0 }, { Cur_OfficialRate:100 }]) {
    await assert.rejects(fetchRates(bank({ KRW:invalid }), today));
  }
  await assert.rejects(fetchRates(async () => ({ ok:false, status:503 }), today), /503/);
  assert.throws(() => checkedRates({ ...next, rateDate:"31.02.2027" }));
  assert.throws(() => checkedRates({ ...next, rateDate:"13.12.2026'>" }));
  assert.equal(checkedRates({ ...next, serviceByn:0 }).serviceByn, undefined);
});

test("курс меняется без загрузки модулей заново, после ошибки сохраняется последняя версия", async t => {
  t.after(() => applyRates(fallbackRates));
  let invalidations = 0, calls = 0;
  const read = rateReader({ query:async () => {
    if (++calls === 3) throw Error("offline");
    return { rows:[{ rates:next }] };
  } }, () => invalidations++);
  const car = { source:"Encar", chinaPrice:20_000_000, year:2024, type:"ДВС", engine:"2.0" };
  const old = estimateLandedCost(car).totalUsd;
  await Promise.all([read(), read()]);
  await read();
  await assert.rejects(read(), /offline/);
  assert.equal(invalidations, 1);
  assert.equal(PRICING.rateDate, next.rateDate);
  assert.notEqual(estimateLandedCost(car).totalUsd, old);
  assert.equal(usdToRub(1000), 80000);
  assert.equal(parseQueryRanges("до 100000 юаней").priceMaxUsd, 12500);
  assert.equal(parseQueryRanges("до 10000000 вон").priceMaxUsd, 5000);
  const html = embedRates("<head></head>", currentRates);
  assert.deepEqual(JSON.parse(html.match(/content='([^']+)'/)[1]), next);
  assert.equal(applyResponseRates({ headers:new Headers({ "x-abcars-rates":JSON.stringify(fallbackRates) }) }), false);
  assert.deepEqual(currentRates, next);
});

test("смена дня или рубля не требует обхода, смена месяца изменяет таможенный возраст", async () => {
  const commands = [];
  const db = { query:async sql => {
    commands.push(sql);
    return { rows:sql.startsWith("SELECT rates") ? [{ rates:fallbackRates }] : [] };
  } };
  const later = { ...fallbackRates, rateDate:next.rateDate };
  for (const incoming of [fallbackRates, later, { ...later, rubBynPer100:5 }]) {
    assert.equal((await publishRates(db, { incoming })).scanned, 0);
  }
  assert.equal(commands.some(sql => sql.includes("listings")), false);
  assert.equal(commands.filter(sql => sql.startsWith("UPDATE catalog_exchange_rates")).length, 2);
  const january = { ...fallbackRates, rateDate:"01.01.2027" };
  assert.notEqual(estimateKey(january), estimateKey(fallbackRates));
  await publishRates(db, { incoming:january });
  assert.ok(commands.some(sql => sql.includes("WHERE l.status='active'")));
  await assert.rejects(publishRates(db, { incoming:{ ...later, rateDate:"01.11.2026" } }), /устаревший/);
  assert.equal(commands.at(-1), "ROLLBACK");
});

test("при ошибке во второй партии нет публикации частичных цен", async () => {
  const commands = [];
  let reads = 0;
  const db = { query:async sql => {
    commands.push(sql);
    if (sql.startsWith("SELECT rates")) return { rows:[{ rates:fallbackRates }] };
    if (sql.startsWith("FETCH")) {
      if (++reads > 1) throw Error("database write failed");
      return { rows:[{ id:"a", price_cny:100000, source:"Che168", year:2024, usd_price:14000 }] };
    }
    return { rowCount:1 };
  } };
  await assert.rejects(publishRates(db, { incoming:next, pauseMs:0 }), /database write failed/);
  assert.ok(commands.some(sql => sql.startsWith("UPDATE listings") && sql.includes("l.status='active'")));
  assert.ok(!commands.some(sql => sql.startsWith("UPDATE catalog_exchange_rates")));
  assert.equal(commands.at(-1), "ROLLBACK");
  assert.deepEqual(currentRates, fallbackRates);
});

test("ежедневная служба цен независима от сборки, Git и перезапуска сайта", () => {
  const read = file => readFileSync(new URL("../deploy/" + file, import.meta.url), "utf8");
  assert.match(read("abcars-rates.timer"), /OnCalendar=\*-\*-\* 07:10:00 Europe\/Minsk/);
  const service = read("abcars-rates.service");
  assert.match(service, /scripts\/update-rates.mjs --sync-cache/);
  assert.doesNotMatch(service, /pricing\.sh|npm run build|systemctl restart|git /);
});
