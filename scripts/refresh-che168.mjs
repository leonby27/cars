// Refresh — price and availability for the Che168 catalog.
//
// The source's list layer carries the current dollar price for every visible
// card, so the bulk of the refresh is a list walk; detail requests are spent
// only where the lists are silent. Two hard-won facts shape the walk:
//
// 1. List pagination is dishonest at depth. Every request reshuffles the
//    order (even with sort=), and beyond ~300 pages the source keeps serving
//    the same shallow window — a flat walk of the ~7.5k-page petrol feed sees
//    barely half the cars. So the petrol feed is walked in slices that are
//    each shallow enough to be honest: per brand (config/che168-brands-1.json),
//    and for brands too big even for that — per model (series), with the live
//    series list asked from Autohome and config/che168-giant-series.json as
//    the fallback. A measured 220-page brand slice yields ~94% of its cars in
//    one pass, so every slice is walked twice: each request reshuffles the
//    order, and the second pass recovers most of what the first one missed.
//    The EV/hybrid feeds (7/5/6) are shallow and honest; they stay unsliced
//    (but still double-passed — a single pass of feed 6 measured only 81%).
//
// 1a. С 26.08.2026 источник узнаёт браузер без экрана: невидимое окно ловится
//    проверкой «не робот» с первого же запроса, окно с экраном проходит её
//    свободно — замерено на трёх режимах и с двух разных адресов. Поэтому
//    браузер поднимается видимым, а на сервере ему рисуют виртуальный экран
//    (`xvfb-run -a npm run refresh`). Никакой блокировки по адресу за этим не
//    стояло: тот же сервер, тот же час — окно с экраном пускают.
//
// The default refresh uses a complete list snapshot. Existing cards are
// reconciled by ID and only new or returning cards need a detail request.
// --legacy-refresh keeps the previous detail-based workflow available.

// Earlier volume/quota explanations were not established: browser/request
// configuration caused the observed failures. Keep the proven transport and
// failure handling, but do not truncate a healthy run to an assumed quota.
//
// Usage:
//   npm run refresh                     # полный круг по снимку выдачи
//   npm run refresh -- --legacy-refresh --new-circle
//   npm run refresh -- --shift=ev      # явная смена: ev | petrol-a | petrol-b | petrol-c
//   npm run refresh -- --dry-run       # measure only, no database writes
//   npm run refresh -- --skip-detail   # discovery only, existing listings remain pending
//   npm run refresh -- --detail-limit=500
//   npm run refresh -- --pace=1200     # пауза каждого потока между запросами, мс
//   npm run refresh -- --feeds=1 --brand-limit=2   # укороченный прогон для проверки
import { loadRates } from "../server/exchange-rates.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import pg from "pg";
import "../config/load-env.mjs";
import { discoveryCandidate } from "./lib/che168-discovery.mjs";
import { FLIGHT_SHAPE, FLIGHT_MIN_LENGTH } from "./lib/che168-flight-shape.mjs";
import { SHIFT_ORDER, shiftForDate, feedsForShift, petrolShiftByBrand, shiftOfCar } from "./lib/refresh-shifts.mjs";
import { PENDING_CYCLE_SQL, resumeRefreshCycle, startNewRefreshCycle, readCheckLimit, checkPendingListings, finishRefreshCycle } from "./lib/refresh-cycle.mjs";
import { estimateLandedCost } from "../src/pricing.js";
import { IMPORT_BRANDS, EXCLUDED_BRANDS, canonicalImportBrand, sourceBrandOf, importPolicyViolation, isAbovePriceCeiling } from "../config/import-policy.mjs";
import { sendTelegram } from "./lib/telegram.mjs";
import { refreshAfterManualCatalog } from "./lib/sitemap-refresh.mjs";
import { circleFailure } from "./lib/circle-report.mjs";
import { positiveSourceAmount, sourceQuoteChange } from './lib/source-money.mjs';
import { CHE168_VERIFICATION_VERSION, che168PriceCny } from './lib/che168-result.mjs';
import { CHE168_CHECK_BATCH_SIZE, che168IdentityGuard, validateChe168CheckBatch } from './lib/che168-integrity.mjs';
import { buildVerifiedChe168Car, checkChe168PublicPage, createChe168DetailPageProvider } from './lib/che168-public-check.mjs';
import { checkChe168CompactPage } from './lib/che168-compact-check.mjs';
import { acceptsChe168ListTail, assertChe168Running, collectChe168ListPage, collectChe168Snapshots, inspectChe168ListResponse, planChe168Snapshot, retryChe168ListPage, selectChe168ImportQueues } from "./lib/che168-snapshot.mjs";
import { canCompleteWithProblems, CHE168_CIRCLE_PROBLEM_LIMIT } from "./lib/circle-completion.mjs";
import { writeChe168ListSnapshot, writeChe168Observations } from './lib/che168-write.mjs';
import { quarantineListing } from './lib/catalog-quarantine.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Машины источника, которых у нас нет: обход списков всё равно проходит мимо
// каждой, так что находки достаются даром. Отсюда их забирает пополнение вместо
// собственного обхода — см. `scripts/lib/che168-discovery.mjs`.
const DISCOVERIES_PATH = path.join(ROOT, "runtime", "che168-discoveries.json");
const BRAND_MAP_PATH = path.join(ROOT, "config", "che168-brands-1.json");
const GIANT_SERIES_PATH = path.join(ROOT, "config", "che168-giant-series.json");
const FEED_URL = "https://global.che168.com/ru/used-cars?vehicle_list=1&fueltype=7";
// Подпись браузера НЕ подменяем: пусть говорит правду о себе. Мы годами выдавали
// себя за макбук, работая на линуксовом сервере, — а всё остальное в нас (набор
// шрифтов, тип системы внутри страницы, отпечаток соединения) кричало «линукс».
// Замеры 31.08.2026: ручной прогон в этом же браузере БЕЗ подмены прошёл 150–211
// страниц, наш скрипт С подменой останавливали на 107–113. Для запросов к
// Autohome (не к источнику) подпись всё ещё нужна — там она безобидна.
const USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
// Feeds 7/5/6 (EV, plug-in, hybrid) are walked whole; feed 1 (petrol) is the
// one that needs brand/series slicing — see the header note.
const FUEL_TYPES = [7, 5, 6, 1];
// Глубже этого срез не листаем: дальше пагинация начинает подсовывать одно и
// то же (замерено на марках в несколько сотен страниц). Марка глубже порога
// идёт в разрез по моделям.
const SLICE_MAX_PAGES = 250;
const SNAPSHOT_LIST_POLICY_VERSION = 1;
const SNAPSHOT_IMPORT_CHECKPOINT_SIZE = 250;
// Порядок обхода и норма одного подхода живут в настройке, а не в программе:
// поменять очередь марок можно правкой config/refresh-order.json.
const ORDER_PATH = "config/refresh-order.json";
// Day-to-day the source re-quotes yuan prices in dollars at the current rate,
// which moves almost every card by $10–20. Persist the actual observed quote;
// this threshold controls only the change badge and reported price movements.
const PRICE_STEP_USD = 100;
// Столько безответных запросов подряд значит «источник закрылся»: в здоровом
// прогоне безответных нет вообще, а при блокировке они идут сплошной стеной.
// Каждый безответный запрос дорог (и по времени, и по счётчику источника —
// пустой ответ тоже обращение), поэтому порог низкий: стена распознаётся
// быстро, пока не сожгла запас подхода.
const SILENCE_LIMIT = 30;

const args = new Map(process.argv.slice(2).map((arg) => {
  const [key, value = "true"] = arg.replace(/^--/, "").split("=");
  return [key, value];
}));
const dryRun = args.get("dry-run") === "true";
const onlyUnverified = args.get("only-unverified") === "true";
const skipDetail = args.get("skip-detail") === "true";
if (skipDetail && args.get('verify-all-details') === 'true') throw Error('--verify-all-details нельзя совмещать с --skip-detail');
// Explicit diagnostic filters can intentionally produce incomplete lists.
const useListSnapshot = process.env.ABCARS_CHE168_REFRESH_MODE !== 'legacy'
  && !['legacy-refresh', 'verify-all-details', 'priority-first'].some(key => args.get(key) === 'true')
  && !skipDetail && !onlyUnverified
  && !['feeds', 'shift', 'max-pages', 'detail-limit', 'detail-per-brand'].some(key => args.has(key));
const verifyAllDetails = !useListSnapshot && !skipDetail;
const snapshotScope = useListSnapshot ? JSON.stringify([args.get('brands') ?? null, args.get('brand-limit') ?? null]) : null;
const scopedSnapshot = useListSnapshot && (args.has('brands') || args.has('brand-limit'));
const REPORT_NAME = onlyUnverified ? "refresh-unverified" : scopedSnapshot ? "refresh-scoped" : "refresh";
const CURSOR_PATH = `runtime/${REPORT_NAME}-cursor.json`;
const SNAPSHOT_PATH = path.join(ROOT, 'runtime', `${REPORT_NAME}-list-snapshot.json`);
const REPORT_PATH = path.join(ROOT, "runtime", `${REPORT_NAME}${dryRun ? "-dry-run" : ""}-report.json`);
// Без явного ограничения проверяются все карточки. Числовой лимит — только
// для сокращённых запусков; остаток сохраняется в текущем круге.
const detailLimit = readCheckLimit(args.get("detail-limit"));
const detailPerBrand = readCheckLimit(args.get("detail-per-brand"));
const newPerBrand = readCheckLimit(args.get("new-per-brand"));
// Один поток: замер 31.08.2026 с пропуском прошёл 500 страниц подряд именно
// так — одно обращение раз в ~2 секунды. Два потока с той же паузой (втрое
// чаще) в то же утро упёрлись в стену через несколько минут.
const concurrency = Number(args.get("concurrency") || 1);
// Пауза каждого потока между запросами. Спешить некуда: бережный темп важнее
// скорости, лишь бы прогон укладывался в ночное окно.
const pace = Number(args.get("pace") || 1200);
// Квота источника — на сессию: после стольких запросов окно меняется заранее,
// не дожидаясь блокировки.
const sessionMax = Number(args.get("session-max") || 8000);
// Смена ночи: за какую часть каталога отвечаем сегодня. По умолчанию очередь
// идёт по календарю; явное имя нужно для проверочных прогонов и для того,
// чтобы догнать пропущенную ночь.
const shift = args.get("shift") && args.get("shift") !== "auto" ? args.get("shift") : shiftForDate();
if (!SHIFT_ORDER.includes(shift)) throw new Error(`неизвестная смена ${shift}; бывают: ${SHIFT_ORDER.join(", ")}`);
// Для укороченных проверочных прогонов: какие фиды обходить и сколько марок.
const activeFeeds = args.get("feeds")
  ? args.get("feeds").split(",").map(Number)
  // Смены остались только как способ вручную ограничить прогон одним типом
  // топлива (`--shift=ev`). Без явного указания доступны все фиды: что именно
  // берётся этой ночью, решают очередь из настройки и курсор.
  : (args.get("shift") && args.get("shift") !== "auto" ? feedsForShift(shift) : [7, 5, 6, 3, 1]);
const brandLimit = Number(args.get("brand-limit") || 0);
// Потолок глубины среза для проверочных прогонов: боевой прогон листает срез
// целиком, а короткая проверка — три страницы, чтобы не тревожить источник.
const maxPages = Number(args.get("max-pages") || 0);
// Норма подхода и пауза: значения по умолчанию перекрываются настройкой
// config/refresh-order.json и ключами командной строки.
let burstLimit = Number(args.get("burst") || 450);
let burstPauseMin = Number(args.get("burst-pause") || 15);
// Сколько подходов за одну сессию работы. Полный круг длиннее одной сессии —
// остаток берёт следующая, курсор помнит место.
let burstsMax = Number(args.get("bursts") ?? 0);
// Ценовой срез по моделям: у крупной марки каждая модель листается только на
// первые N страниц по возрастанию цены — посетителей интересуют дешёвые
// предложения внутри модели (у дорогого в целом Туарега есть свои дешёвые
// карточки, и они попадут в срез). 0 — выключено, модели листаются целиком.
let modelTopPages = Number(args.get("model-top") || 0);
// Перепись марок бензинового фида: она же задаёт, какая марка в какую ночь
// проверяется — и для обхода списков, и для наших карточек.
const brandMap = JSON.parse(await fs.readFile(BRAND_MAP_PATH, "utf8"));
const petrolShifts = petrolShiftByBrand(brandMap);
// Машина сегодняшней смены. Неизвестный тип (shiftOfCar вернул null) проверяем
// в любую ночь: таких единицы, и потерять их хуже, чем лишний раз проверить.
const inShift = (row) => {
  const own = shiftOfCar({ type: row.type, brand: row.brand }, petrolShifts.byCanonical);
  return own === null || own === shift;
};

// ---- Фильтры источника ------------------------------------------------------
// Проверено 31.08.2026: список слушается параметрами min_price/max_price (в тысячах
// долларов, цена в Китае) и min_regdate (год первой регистрации). У Volkswagen год
// от 2021 срезает ровно половину выдачи — то есть это вдвое меньше страниц за тот же
// результат, и заодно мы не читаем машины, которые всё равно не завели бы.
// Числа живут в config/refresh-order.json, здесь только значения на случай, если
// файла нет.
const FILTERS_FALLBACK = {
  chinese: { minPrice: 7, maxPrice: 100, minYear: 2021 },
  other: { minPrice: 7, maxPrice: 100, minYear: 2022 },
  chineseBrands: [],
};
let filters = FILTERS_FALLBACK;
let chineseBrandSet = new Set();
// Фильтр для марки: у китайских порог ниже и год раньше — их машины и так свежие,
// а дешёвый сегмент у них самый ходовой.
const filterFor = (brandCanon) => (chineseBrandSet.has(brandCanon) ? filters.chinese : filters.other);
const filterParams = (brandCanon, { minPrice = null, maxPrice = null } = {}) => {
  const own = filterFor(brandCanon);
  const lo = minPrice ?? own.minPrice;
  const hi = maxPrice ?? own.maxPrice;
  return `min_price=${lo}&max_price=${hi}&min_regdate=${own.minYear}`;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const startedAt = Date.now();

// Same in-page fetch as import-v2: the request must run inside the challenged
// page so it carries the anti-bot cookies. 429 and the quieter empty-shell
// throttle answer are both retried against the marker the caller expects.
// Жёсткий предел на одно обращение. Своего лимита времени у fetch внутри страницы
// мало: 31.08.2026 источник подсунул страницу проверки, и `page.evaluate` не
// завершился вообще — прогон стоял 13 минут без единой доли процессора, а
// предохранитель молчания даже не начал считать (он считает ОТВЕТЫ, а тут не было
// и их). Теперь не ответил за FLIGHT_TIMEOUT — значит безответный, идём дальше.
const FLIGHT_TIMEOUT = Number(args.get("flight-timeout") || 45_000);
async function flight(page, url, expectMarker) {
  let timer = null;
  const guard = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ status: 0, text: "", timedOut: true }), FLIGHT_TIMEOUT);
  });
  try {
    return await Promise.race([flightInPage(page, url, expectMarker), guard]);
  } finally {
    clearTimeout(timer);
  }
}

async function flightInPage(page, url, expectMarker) {
  return page.evaluate(async ([target, marker, flightShape, minLength, attempts]) => {
    const looksLikeFlight = (text) => Boolean(text) && text.length > minLength && new RegExp(flightShape).test(text);
    let last = { status: 0, text: "" };
    // Snapshot mode handles all page retries outside the transport.
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      // Сорванное соединение — обычное дело на длинном прогоне. Раньше такая
      // ошибка выбрасывалась наружу и роняла весь скрипт вместе с несохранёнными
      // результатами; теперь это просто ещё одна попытка.
      let response;
      try {
        // Свой лимит времени обязателен: придержанный источником запрос иначе
        // висит минутами, и предохранитель не успевает заметить стену молчания.
        response = await fetch(target, { credentials: "include", headers: { RSC: "1" }, signal: AbortSignal.timeout(20_000) });
      } catch (error) {
        last = error.name === 'TimeoutError'
          ? { status: 0, text: "", timedOut: true }
          : { status: 0, text: "", failure: 'сетевая ошибка при запросе страницы' };
        if (attempt + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
        continue;
      }
      if (!response.ok) {
        last = { status: response.status, text: "" };
        if (response.status !== 429) return last;
        if (attempt + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
        continue;
      }
      last = { status: response.status, text: await response.text() };
      if (!marker || last.text.includes(marker)) return last;
      // Ответ без ожидаемого куска — ещё не молчание. Снятая с продажи машина и
      // страница за последней страницей списка приходят как полноценный ответ
      // приложения (те же служебные строки вида `3:I[...]`), просто без машин.
      // Это окончательный ответ: повторять запрос незачем, а считать его
      // молчанием — прямая дорога к выдуманной стене (06.09.2026).
      if (looksLikeFlight(last.text)) return { ...last, answered: true };
      if (attempt + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, 2000 * (attempt + 1)));
    }
    return last;
  }, [url, expectMarker, FLIGHT_SHAPE, FLIGHT_MIN_LENGTH, useListSnapshot ? 1 : 2]);
}

// ---- Сессия к источнику -----------------------------------------------------
// Одно окно с пройденной проверкой «не робот» на всех: у источника квота на
// сессию, поэтому окно живёт ограниченное число запросов и меняется целиком.
let browser = null;
let context = null;
let page = null;
let sessionRequests = 0;
// Все обращения к источнику за прогон, включая загрузку страниц и их скрипты.
let sourceRequests = 0;
let requestCounterOn = false;
let sessionRotations = 0;
let rotating = null;

// Видимое окно — не прихоть, а единственный режим, который источник пускает
// (см. заметку 1a в шапке). На сервере экран виртуальный: служба запускает
// прогон через `xvfb-run`. `--headless=true` оставлен для отладки.
const headless = args.get("headless") === "true";
// Постоянный профиль браузера: тот же каталог на диске от прогона к прогону.
// Смысл — накапливать то, что сайт сам про нас записывает (свои метки посетителя,
// счётчики, кэш кусков приложения), вместо того чтобы каждый раз приходить с
// чистого листа. Лучший результат за 31.08.2026 (500 страниц подряд) был получен
// именно в постоянном профиле; чистые окна останавливали на 51–170.
const PROFILE_DIR = args.get("profile") || path.join(ROOT, "runtime", "source-profile-run");
async function launchBrowser() {
  if (!headless && process.platform === "linux" && !process.env.DISPLAY) {
    throw new Error("нужен экран: запускайте через `xvfb-run -a npm run refresh` (или --headless=true, но источник такое окно не пустит)");
  }
  return chromium.launchPersistentContext(PROFILE_DIR, {
    headless,
    viewport: { width: 1440, height: 900 },
    locale: "en-US",
    args: ["--disable-blink-features=AutomationControlled"],
  });
}

// Пропуск проверки «не робот», выданный человеком (см. runtime/iptest/hold.mjs).
// Источник с 27.08.2026 держит непрошедших на коротком поводке: стена молчания
// приходила на 75–105 запросе. С пропуском в замере прошло 500 страниц подряд
// без единой заминки. Файла может не быть — тогда работаем как раньше.
const SOURCE_STATE_PATH = path.join(ROOT, "runtime", "source-state.json");
let sourceState;
async function loadSourceState() {
  if (sourceState !== undefined) return sourceState;
  try {
    const raw = JSON.parse(await fs.readFile(SOURCE_STATE_PATH, "utf8"));
    const ticket = (raw.cookies || []).find((c) => /EO-Bot-Captcha/i.test(c.name));
    if (!ticket) { console.log("[pass] в runtime/source-state.json нет пропуска — иду без него"); sourceState = null; }
    else {
      const daysLeft = (ticket.expires * 1000 - Date.now()) / 86400000;
      if (daysLeft <= 0) { console.log("[pass] пропуск просрочен — нужно обновить (npm run source-pass)"); sourceState = null; }
      else { console.log(`[pass] пропуск на месте, годен ещё ${daysLeft.toFixed(1)} суток`); sourceState = raw; }
    }
  } catch { console.log("[pass] пропуска нет — иду без него, источник будет прижимать"); sourceState = null; }
  return sourceState;
}

// Порядок обхода из настройки. Файла может не быть — тогда идём по убыванию
// количества машин, как раньше.
let orderConfig;
async function loadOrder() {
  if (orderConfig !== undefined) return orderConfig;
  try {
    orderConfig = JSON.parse(await fs.readFile(path.join(ROOT, ORDER_PATH), "utf8"));
    console.log(`[order] очередь из настройки: ${orderConfig.stages?.length ?? 0} этапов`);
  } catch {
    orderConfig = null;
    console.log("[order] настройки очереди нет — иду по убыванию количества машин");
  }
  return orderConfig;
}

const BRAND_TABLES = { 7: "config/che168-brands.json", 5: "config/che168-brands-5-6.json", 6: "config/che168-brands-5-6.json" };
const brandTableCache = {};
async function loadBrandTable(fuelType) {
  if (brandTableCache[fuelType]) return brandTableCache[fuelType];
  const file = BRAND_TABLES[fuelType];
  if (!file) return (brandTableCache[fuelType] = {});
  try {
    const raw = JSON.parse(await fs.readFile(path.join(ROOT, file), "utf8"));
    brandTableCache[fuelType] = raw.brands || {};
  } catch {
    console.log(`[order] справочник марок для фида ${fuelType} не прочитался`);
    brandTableCache[fuelType] = {};
  }
  return brandTableCache[fuelType];
}

// Марки фида, которые нам нужны, в порядке из настройки: сначала перечисленные
// поимённо, потом (если стоит "*") все прочие по убыванию количества машин.
function orderedBrands(fuelType, table, doneSet, { restartWhenEmpty = true } = {}) {
  const done = doneSet ?? new Set(cursor?.brandsDone || []);
  const allowed = new Set(IMPORT_BRANDS);
  const rows = Object.entries(table)
    .map(([name, v]) => ({
      name,
      id: v.brandId,
      count: v.electricListings ?? v.listings ?? v.total ?? 0,
    }))
    .filter((r) => r.id && r.count > 0 && allowed.has(canonicalImportBrand(r.name)));
  // Порядок разворота «звёздочки». Мелкие марки первыми — решение Сергея
  // 31.08.2026: источник обрывает работу примерно после сотни обращений, и мелкая
  // марка укладывается в один подход целиком, а крупная (600–800 страниц) выела бы
  // весь дневной запас, и до хвоста очереди дело не дошло бы никогда.
  const smallestFirst = String(orderConfig?.order || "smallest-first") !== "largest-first";
  const bySize = (a, b) => (smallestFirst ? a.count - b.count : b.count - a.count);
  const stages = (orderConfig?.stages || []).filter((st) => (st.feeds || []).includes(fuelType));
  if (!stages.length) return rows.sort(bySize);
  const out = [];
  const taken = new Set();
  for (const stage of stages) {
    const names = stage.brands === "*" ? ["*"] : stage.brands || [];
    for (const wanted of names) {
      if (wanted === "*") {
        for (const r of rows.sort(bySize)) {
          if (!taken.has(r.name)) { taken.add(r.name); out.push(r); }
        }
        continue;
      }
      const hit = rows.find((r) => r.name === wanted || canonicalImportBrand(r.name) === canonicalImportBrand(wanted));
      if (hit && !taken.has(hit.name)) { taken.add(hit.name); out.push(hit); }
    }
  }
  // Что обошли в предыдущие ночи этого круга — сегодня пропускаем.
  const left = out.filter((r) => !done.has(canonicalImportBrand(r.name)));
  if (!left.length && out.length && restartWhenEmpty) {
    console.log(`[order] фид ${fuelType}: круг пройден целиком, начинаю заново`);
    return out;
  }
  return left;
}

// Курсор: докуда дошли в прошлую ночь. Полный круг длиннее одной ночи, и без
// курсора каждая ночь начинала бы с первой марки, а хвост очереди не обновлялся
// бы никогда.
async function loadCursor() {
  try { return JSON.parse(await fs.readFile(path.join(ROOT, CURSOR_PATH), "utf8")); }
  catch { return { brandsDone: [], round: 1, uncheckedBeforeByBrand: {} }; }
}
async function saveCursor(cursor) {
  if (dryRun) return;
  const target = path.join(ROOT, CURSOR_PATH);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(`${target}.tmp`, JSON.stringify({ ...cursor, snapshotScope, verificationVersion: CHE168_VERIFICATION_VERSION }, null, 2));
  await fs.rename(`${target}.tmp`, target);
}

async function openSession() {
  // Браузер мог умереть целиком (сигнал остановки, сбой) — тогда поднимаем новый,
  // а не пытаемся открыть окно в мёртвом.
  // Постоянный профиль — это сразу контекст, а не браузер: новых контекстов в нём
  // не создают, работаем в том же и просто открываем новую страницу.
  if (browser && !browser.browser()?.isConnected()) browser = null;
  if (!browser) {
    browser = await launchBrowser();
    // Пропуск подкладываем только в свежий профиль: если сайт уже записал в него
    // свои метки, свои и оставляем — они как раз и делают нас «знакомым».
    // Пропуск подкладываем только если попросили явно (`--use-pass=true`): метка,
    // выданная другому браузеру, выглядит как чужой паспорт, а вход с сервера
    // 31.08.2026 открыт и без неё.
    if (args.get("use-pass") === "true") {
      const state = await loadSourceState();
      const own = await browser.cookies().catch(() => []);
      if (state?.cookies?.length && !own.some((c) => /EO-Bot-Captcha/i.test(c.name))) {
        await browser.addCookies(state.cookies).catch(() => {});
        console.log("[pass] подложил пропуск по просьбе (--use-pass)");
      }
    }
  }
  const freshContext = browser;
  if (!requestCounterOn) {
    requestCounterOn = true;
    freshContext.on("request", (r) => {
      if (/che168\.com|autoimg\.cn/.test(r.url())) sourceRequests += 1;
    });
  }
  const freshPage = await freshContext.newPage();
  await freshPage.goto(FEED_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await freshPage.waitForFunction(() => document.querySelectorAll("[data-uc-car-card]").length > 0, null, { timeout: 60_000 });
  // Даём странице отстояться: приложение сайта дозагружает свои куски, регистрирует
  // сессию в их аналитике и ставит собственные метки. Во всех успешных опытах
  // 31.08.2026 страница жила минуту-другую до первого запроса за данными, а наш
  // прогон начинал через две секунды — то есть просил данные у ещё не ожившей
  // страницы. Секунды дешевле, чем стена.
  const settle = Number(args.get("settle") || 12_000);
  if (settle > 0) await freshPage.waitForTimeout(settle);
  const stalePage = page;
  context = freshContext;
  page = freshPage;
  sessionRequests = 0;
  if (stalePage) await stalePage.close().catch(() => {});
}

// Первый вход — единственное место, где источник встречает нас проверкой «не
// робот» на голом месте. Одна неудача здесь раньше роняла весь ночной прогон
// (ночь 26→27.08.2026: скрипт умер через 78 секунд и до утра никто не знал).
// Проверка бывает и капризной, поэтому ждём и пробуем снова — но редко и не
// подряд: стучаться чаще в закрытую дверь только вредит.
// Две попытки вместо пяти, и после них — тишина на два часа.
// 31.08.2026 мы весь день стучались в закрытую дверь: пять попыток подряд, потом
// перезапуск, потом снова. Каждый стук продлевал наказание — часть блокировок мы
// устроили себе сами. Правило теперь простое: не пустили дважды — уходим надолго
// и говорим об этом, а не пробуем ещё.
const ENTRY_WAITS_MS = args.get("entry-waits")
  ? args.get("entry-waits").split(",").filter(Boolean).map(Number)
  : [60_000, 300_000];
const LOCKOUT_HOURS = Number(args.get("lockout-hours") || 2);
const LOCKOUT_PATH = path.join(ROOT, "runtime", "source-lockout.json");

// Дверь закрыта: запоминаем, до какого времени не тревожить источник, и молчим.
async function markLockout(reason) {
  const until = new Date(Date.now() + LOCKOUT_HOURS * 3600_000).toISOString();
  await fs.writeFile(LOCKOUT_PATH, `${JSON.stringify({ until, reason, at: new Date().toISOString() }, null, 2)}\n`).catch(() => {});
  console.log(`[lockout] источник не пустил дважды — не тревожу его до ${until.slice(11, 16)} UTC`);
  // Access failures are included in the single final report.
}

// Не пора ли ещё молчать: если запрет свежий, прогон даже не поднимает браузер.
async function underLockout() {
  try {
    const saved = JSON.parse(await fs.readFile(LOCKOUT_PATH, "utf8"));
    const until = new Date(saved.until).getTime();
    if (Number.isFinite(until) && until > Date.now()) {
      const minutes = Math.round((until - Date.now()) / 60_000);
      console.log(`[lockout] источник закрыт после прошлой неудачи, до конца тишины ${minutes} мин — выхожу, не тревожа его`);
      return true;
    }
  } catch {}
  return false;
}

async function openSessionWithRetries() {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await openSession();
      if (attempt) console.log(`[browser] challenge passed с ${attempt + 1}-й попытки`);
      else console.log("[browser] challenge passed");
      return true;
    } catch (error) {
      const wait = ENTRY_WAITS_MS[attempt];
      console.log(`[browser] источник не пустил (${String(error.message).slice(0, 80)})`);
      if (wait === undefined) {
        await markLockout(String(error.message).slice(0, 80));
        return false;
      }
      console.log(`[browser] жду ${Math.round(wait / 60_000)} мин и пробую снова (попытка ${attempt + 2} из ${ENTRY_WAITS_MS.length + 1})`);
      await new Promise((resolve) => setTimeout(resolve, wait));
      if (stopped) return false;
    }
  }
}

function rotateSession(reason) {
  if (!rotating) {
    sessionRotations += 1;
    console.log(`[session] ${reason} — открываю новую сессию (№${sessionRotations + 1})`);
    rotating = openSession()
      .catch((error) => console.log(`[session] не открылась: ${String(error.message).slice(0, 120)}`))
      .finally(() => { rotating = null; });
  }
  return rotating;
}

// Единственная дверь к источнику: ждёт смену сессии, меняет её по счётчику и
// никогда не бросает исключение — потокам достаётся пустой ответ, не обвал.
// Доклад после подхода: коротко и по делу — всё ли в порядке, сколько машин
// актуализировали и сколько новых нашли. Ошибка отправки прогон не роняет.
// Сообщение после каждого подхода — это до двенадцати сообщений за ночь, шум.
// Пишем в телеграм только когда что-то не так; спокойный подход остаётся в
// журнале. Итог за прогон отправляет отдельное сообщение в конце.
async function reportBurst(reason, { force = false } = {}) {
  const now = {
    priced: seenPrices.size,
    found: discoveries.size,
    sold: soldTotal,
    pages: listPages,
    empty: listPagesEmpty,
    detail: detailChecked,
  };
  const d = {
    priced: now.priced - lastSnapshot.priced,
    found: now.found - lastSnapshot.found,
    sold: now.sold - lastSnapshot.sold,
    pages: now.pages - lastSnapshot.pages,
    empty: now.empty - lastSnapshot.empty,
    detail: now.detail - lastSnapshot.detail,
  };
  lastSnapshot = now;
  // «Не ок» — это когда источник начал отвечать пустыми страницами: пятая часть
  // пустых уже означает, что мы упёрлись в его ограничение.
  const emptyShare = d.pages > 0 ? d.empty / d.pages : 0;
  const bad = (stopped && !budgetSpent) || emptyShare > 0.2 || sessionRotations > 0 || wallPauses > 0;
  const head = bad ? "⚠️ Актуализация: есть проблемы" : "✅ Актуализация идёт нормально";
  // Марки показываем целиком, а не хвостом: важно видеть, что именно обновили.
  // Если их совсем много, длинный список ни к чему — оставляем начало.
  const brandList = [...burstBrands];
  burstBrands.clear();
  const brands = brandList.length > 10
    ? `${brandList.slice(0, 10).join(", ")} и ещё ${brandList.length - 10}`
    : brandList.join(", ");
  const lines = [
    `${head}`,
    `Подход ${burstsDone} из ${burstsMax} за сессию · ${reason}`,
    "",
    `Обновили цену: ${d.priced} машин (за сессию ${now.priced})`,
    `Нашли новых: ${d.found} (за сессию ${now.found})`,
    `Продано и снято: ${d.sold} (за сессию ${now.sold})`,
    `Страниц прочитано: ${d.pages}${d.empty ? ` (пустых ${d.empty})` : ""}`,
  ];
  if (d.detail) lines.push(`Проверено поштучно: ${d.detail}`);
  if (brands) lines.push("", `Обновляли: ${brands}`);
  if (budgetSpent) lines.push("", "Дневная норма выработана полностью — остаток каталога возьмёт следующая сессия.");
  else if (stopped) lines.push("", "Прогон свернулся досрочно — остаток возьмёт следующая сессия.");
  else if (emptyShare > 0.2) lines.push("", "Источник начал отдавать пустые страницы — похоже, упёрлись в его лимит.");
  else if (sessionRotations > 0) lines.push("", `Пришлось заново открывать окно ${sessionRotations} раз.`);
  else lines.push("", `Дальше пауза ${burstPauseMin} мин, потом следующий подход.`);
  if (dryRun) lines.push("", "(пробный прогон, в базу ничего не пишется)");
  if (tgQuiet) { console.log("[tg] тихий режим: " + lines.join(" | ")); return; }
  // Стена и пауза — это будни, а не беда: сообщать о них не нужно, они видны
  // в журнале и попадают в итог. В телеграм уходит только итог прогона.
  console.log(`[burst] ${bad ? "с заминкой" : "спокойно"}: ${reason} · ${lines.filter(Boolean).slice(2).join(" | ")}`);
}

async function reserveSourceRead() {
  if (rotating) await rotating;
  // Норма подхода: набрали столько обращений — отдыхаем. Иначе источник
  // отвечает пустыми страницами и в конце ставит проверку «не робот».
  if (burstLimit && burstRequests >= burstLimit && !stopped) {
    burstRequests = 0;
    burstsDone += 1;
    if (burstsMax && burstsDone >= burstsMax) {
      stopped = true;
      budgetSpent = true;
      console.log(`[burst] подходов за сессию сделано ${burstsDone} из ${burstsMax} — на сегодня всё, остаток возьмёт следующая сессия`);
      await reportBurst("норма подходов за сессию исчерпана");
      return false;
    }
    await reportBurst("подход завершён");
    console.log(`[burst] подход ${burstsDone} закончен (${burstLimit} обращений) — пауза ${restMinutes} мин`);
    const until = Date.now() + restMinutes * 60_000;
    while (Date.now() < until && !stopped) await sleep(5_000);
    // Окно после паузы не меняем: пропуск и куки в нём живые, а каждая новая
    // сессия — лишняя проверка «не робот», которые источник считает.
  }
  if (stopped) return false;
  if (sessionRequests >= sessionMax) await rotateSession("плановая смена после " + sessionRequests + " запросов");
  if (stopped) return false;
  sessionRequests += 1;
  burstRequests += 1;
  return true;
}

async function safeFlight(url, expectMarker) {
  if (!await reserveSourceRead()) return { status: 0, text: "" };
  try {
    return await flight(page, url, expectMarker);
  } catch {
    return { status: 0, text: "", failure: 'браузер не смог выполнить запрос страницы' };
  }
}

// ---- Предохранитель ---------------------------------------------------------
// Стена молчания — сигнал «на сегодня слишком много», а не «окно испортилось».
// Открывать новую сессию бесполезно и вредно: свежая проверка «не робот» 31.08
// дважды подряд повисала, а череду таких проверок источник как раз и считает
// подозрительной. Поэтому при стене отдыхаем в том же окне (пропуск в нём
// остаётся живым) и продолжаем; если стена вернулась и после двух пауз —
// останавливаемся вежливо: всё проверенное уже в базе.
let consecutiveSilence = 0;
let wallPauses = 0;
let answersSinceWallPause = 0;
let lastAnswerAt = Date.now();
let stopped = false;
// Исчерпанная норма подходов — штатный конец работы, а не авария: в отчёте
// такие ночи не должны выглядеть оборванными.
let budgetSpent = false;
// Текущая длина отдыха: подбирается по ходу дела, см. noteAnswer.
let restMinutes = burstPauseMin;

// Сигнал остановки (systemd, Ctrl+C) не должен выбрасывать наработанное:
// потоки сворачиваются, всё проверенное дозаписывается, отчёт сохраняется.
// Playwright по этому же сигналу сам закрывает браузер — оставшиеся запросы
// мгновенно вернутся пустыми, так что ожидание короткое.
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    if (!stopped) console.log(`[stop] получен ${signal} — сворачиваюсь, всё проверенное сохраняю`);
    stopped = true;
  });
}

async function noteAnswer(ok) {
  if (stopped) return;
  if (ok) {
    consecutiveSilence = 0;
    answersSinceWallPause += 1;
    lastAnswerAt = Date.now();
    return;
  }
  consecutiveSilence += 1;
  // Две картины блокировки: стена быстрых пустых ответов (ловится счётчиком)
  // и стена медленных зависаний (счётчик растёт еле-еле — ловим по времени).
  const wall = consecutiveSilence >= SILENCE_LIMIT
    || (consecutiveSilence >= 12 && Date.now() - lastAnswerAt > 180_000);
  if (!wall) return;
  consecutiveSilence = 0;
  lastAnswerAt = Date.now();
  // Пауза, после которой работа шла как следует, считается сработавшей —
  // лимит на подряд идущие безуспешные паузы, а не на все за ночь.
  if (answersSinceWallPause >= 100) wallPauses = 0;
  if (wallPauses >= 4) {
    stopped = true;
    console.log("[stop] источник молчит и после четырёх передышек — заканчиваю, всё проверенное сохранено");
    return;
  }
  // Отдых подбирается сам. Замеры 31.08.2026: запас у источника скользящий и к
  // вечеру скупеет — утром рывок давал 150–170 страниц, днём 100, а десяти
  // минут отдыха уже не хватало (пустил ноль). Поэтому: рывок вышел коротким —
  // отдыхаем дольше, вышел полным — понемногу сокращаем. Новая сессия здесь не
  // помогает: запас общий, чистую сессию сразу после стены не пускают вовсе.
  if (answersSinceWallPause < 40) restMinutes = Math.min(restMinutes + 10, 45);
  else if (answersSinceWallPause >= 100) restMinutes = Math.max(burstPauseMin, restMinutes - 5);
  wallPauses += 1;
  console.log(`[wall] источник замолчал после ${answersSinceWallPause} ответов (всего обращений к источнику: ${sourceRequests}) — отдыхаю ${restMinutes} мин (передышка ${wallPauses} из 4)`);
  answersSinceWallPause = 0;
  const until = Date.now() + restMinutes * 60_000;
  while (Date.now() < until && !stopped) await sleep(5_000);
}

// Метка `_rsc` — ключ кэша, по которому приложение сайта просит данные. Настоящее
// приложение ставит ОДНО значение на раздел, чтобы ответ можно было переиспользовать.
// Мы её нумеровали (r1, r2, r3…) — то есть каждым запросом требовали считать заново.
// Замеры 31.08.2026 показали: во всех успешных прогонах руками (браузер Сергея —
// 150 страниц, инкогнито — 125, наш браузер на сервере — 70+) метка была одна и та
// же, а наш скрипт со сквозной нумерацией останавливали на 51–170. Ставим постоянную.
const RSC_LIST = args.get("rsc") || "r2";
async function listFlight(params) {
  const response = await safeFlight(`/ru/used-cars?vehicle_list=1&${params}&_rsc=${RSC_LIST}`, "infoid");
  const expectedPage = Number(new URLSearchParams(params).get('page') || 1);
  return inspectChe168ListResponse(response, expectedPage);
}

const listPageFingerprint = payload => payload.items.map(item => String(item.infoid)).sort().join(',');

async function readListPage(params, label, retryPage, fingerprints = null) {
  const read = async () => {
    const result = await listFlight(params);
    const fingerprint = result.payload && listPageFingerprint(result.payload);
    const repeatedPage = fingerprints?.get(fingerprint);
    const response = repeatedPage
      ? { payload: null, error: `те же ID, что на странице ${repeatedPage}` }
      : { ...result, fingerprint };
    await noteAnswer(Boolean(response.payload));
    await sleep(pace);
    return response;
  };
  if (!retryPage) return read();
  return retryChe168ListPage({
    read,
    stopped: () => stopped,
    pause: async ms => {
      const end = Date.now() + ms;
      while (!stopped && Date.now() < end) await sleep(Math.min(1000, end - Date.now()));
    },
    retry: ({ delay, attempt, previousError }) => console.log(
      `[snapshot] ${label}: ${previousError}. Попытка ${attempt}${delay ? ` через ${delay / 60_000} мин` : ''}`),
  });
}

const { pool, withPricingTransaction, withTransaction, DATABASE_URL } = await import("../server/db.mjs");
const runLock = new pg.Client({ connectionString: DATABASE_URL });
let lockFailure;
await runLock.connect();
if (!(await runLock.query("SELECT pg_try_advisory_lock(hashtext('abcars-che168-refresh')) AS acquired")).rows[0].acquired) {
  await runLock.end();
  throw Error('Круг Che168 уже запущен');
}
runLock.on('error', error => {
  lockFailure = error;
  stopped = true;
  console.error('[lock] потеряно подключение блокировки Che168:', error.message);
});
// Запись новых машин: та же функция, которой пользуется пополнение каталога.
await loadRates(pool);
const { importCars, upsertCar, purgeExpiredSoldFavorites } = await import("../server/repository.mjs");
// Use the database clock, which also writes last_checked_at. Persist BEFORE
// checking any card; an abrupt exit then cannot lose the cycle boundary.
const cycleNow = (await pool.query("SELECT now() AS at")).rows[0].at;
// --new-circle: начать круг заново со всех марок (команда «круг» в боте). Без
// него прогон продолжает незакрытый круг с того места, где тот остановился.
const newCircle = args.get("new-circle") === "true";
const savedCursor = await loadCursor();
const startFresh = newCircle || dryRun || savedCursor.snapshotImport?.finishedWithSkippedBrands
  || savedCursor.verificationVersion !== CHE168_VERIFICATION_VERSION
  || (savedCursor.snapshotScope ?? null) !== snapshotScope;
const cursor = (startFresh ? startNewRefreshCycle : resumeRefreshCycle)(savedCursor, cycleNow);
const failedDiscoveries = new Map((startFresh ? [] : savedCursor.failedDiscoveries || []).map(item => [String(item.externalId), item]));
cursor.failedDiscoveries = [...failedDiscoveries.values()];
if (useListSnapshot && !startFresh) cursor.snapshotImport = savedCursor.snapshotImport;
await saveCursor(cursor);
const unverifiedSql = onlyUnverified
  ? "AND (last_checked_at IS NULL OR date_trunc('day', last_checked_at) <= date_trunc('day', first_seen_at))"
  : "";
// Порядок важен: очередь поштучных проверок берётся из этого же списка, и
// «сначала самые давно не проверенные» превращает ограниченный ночной запас
// проверок в честную карусель по всему каталогу.
const { rows } = await pool.query(`SELECT id, external_id, status, price_cny,
    estimated_total_usd, last_checked_at, first_seen_at,
    date_trunc('day', last_checked_at) <= date_trunc('day', first_seen_at) AS never_rechecked,
    source_payload->>'usdPrice' AS usd_price,
    (source_payload->>'year')::int AS year,
    source_payload->>'type' AS type,
    source_payload->>'brand' AS brand,
    source_payload->>'rawSeries' AS raw_series,
    source_payload->>'engine' AS engine,
    source_payload->>'sourceFuelType' AS fuel_type,
    source_payload->>'transmission' AS transmission,
    source_payload->>'manufactureDate' AS manufacture_date,
    source_payload->>'city' AS city,
    source_payload->>'dimensions' AS dimensions,
    (source_payload->>'curbWeight')::numeric AS curb_weight,
    title
  FROM listings WHERE source='Che168' AND ${useListSnapshot ? "status='active' AND first_seen_at <= $1::timestamptz" : `status IN ('active','skipped') AND ${PENDING_CYCLE_SQL} ${unverifiedSql}`}
  ORDER BY last_checked_at ASC NULLS FIRST, id`, [cursor.startedAt]);
console.log(`[db] ${rows.length} ожидают проверки в круге №${cursor.round} (начат ${cursor.startedAt})`);

// Все наши идентификаторы, вместе с проданными: машина, снятая с витрины, иногда
// ещё мелькает в списках, и без этого списка находки предлагали бы качать её
// каждую ночь заново.
const { rows: knownRows } = await pool.query(`SELECT id, external_id, status, source_payload->>'brand' AS brand FROM listings WHERE source='Che168'`);
const knownIds = new Set(knownRows.map((row) => row.id));
const activeCountByBrand = new Map();
for (const row of knownRows) {
  if (row.status !== "active") continue;
  const brand = sourceBrandOf(row.brand);
  activeCountByBrand.set(brand, (activeCountByBrand.get(brand) || 0) + 1);
}

// Cards visitors actually opened in the last month jump the queue: each gets a
// detail-page check and a database write before the list sweep even starts, so
// the cars people look at are fresh within the first minutes of a run.
const { rows: popular } = useListSnapshot ? { rows: [] } : await pool.query(`SELECT listing_id, count(*)::int AS views
  FROM analytics_events
  WHERE listing_id IS NOT NULL
    AND created_at >= now() - interval '30 days'
    AND event_name IN ('vehicle_view','availability_click','favorite_added')
  GROUP BY listing_id ORDER BY views DESC LIMIT 300`);
const activeById = new Map(rows.map((row) => [row.id, row]));
const popularRows = popular.map((p) => activeById.get(p.listing_id)).filter(Boolean);

const seenPrices = new Map(); // externalId -> current USD price on the source
const discoveries = new Map(failedDiscoveries); // externalId -> кандидат на скачивание, см. lib/che168-discovery.mjs
let discoveriesSkipped = 0; // машины источника, которых у нас нет и которые не проходят правила
let listPages = 0;
let listPagesEmpty = 0;
let seriesWalked = 0;
let brandsWalked = 0;
// Марки, чьи списки этой ночью действительно обойдены ДО КОНЦА: только за них
// мы вправе считать «в списке не нашлось — значит продана». Отметка ставится
// после последней страницы марки, а не после первой — иначе обрыв посреди
// марки отправлял бы десятки тысяч её невиданных машин на поштучную проверку
// (так 31.08 в очереди оказалось 74 тысячи карточек).
const coveredBrands = new Set();
// Простые марки, пролистанные целиком: их машины без цены в списках — пропавшие.
const answeredBrands = new Set();
// Крупные марки, пройденные по моделям до конца (пусть и с ценовым срезом).
const giantAnswered = new Set();
// Модели, пролистанные целиком (без среза): их машины отвечают как у простых марок.
const answeredSeries = new Set();
// Модели с ценовым срезом: имя модели -> самая дорогая увиденная цена (USD).
// Машина этой модели дешевле потолка обязана была попасться в срезе; дороже —
// «за срезом», её не трогаем.
const seriesCeiling = new Map();
// Машины за ценовым срезом: не пропавшие, просто вне зоны ответственности ночи.
let beyondSlice = 0;
const seriesKeyOf = (value) => String(value || "").trim().toLowerCase();
// Подходами: столько запросов подряд, потом пауза. Источник считает обращения,
// а не скорость, и после паузы запас восстанавливается (замер 31.08.2026).
let burstRequests = 0;
let burstsDone = 0;
// Показатели на конец прошлого подхода: доклад считает разницу, чтобы в
// сообщении были цифры именно этого подхода, а не всей ночи.
let lastSnapshot = { priced: 0, found: 0, sold: 0, pages: 0, empty: 0, detail: 0 };
// Проданные считаются внутри обхода, а доклад читает показатели снаружи —
// поэтому итог дублируется сюда.
let soldTotal = 0;
// Марки, обновлённые именно в текущем подходе: после доклада набор очищается,
// чтобы в следующем сообщении были уже другие.
const burstBrands = new Set();
// Все марки за прогон — для итогового сообщения: burstBrands по ходу чистится.
const allBrandsThisRun = new Set();
const tgQuiet = dryRun || args.get("quiet") === "true" || process.env.ABCARS_CIRCLE_REPORT_OWNER === 'scheduler';
const runTotals = { brands: 0, priced: 0, rePriced: 0, added: 0, sold: 0, addFailed: 0, errors: [] };
// Курсор читается до обхода, пишется после: ночь продолжает с места остановки.
const verifiedThisRun = new Set();

// Страница списка учтена: цены — в общую копилку, незнакомые машины — в находки.
function absorbList(payload, fuelType) {
  if (!payload?.items?.length) return false;
  for (const item of payload.items) {
    const id = String(item.infoid || "");
    const price = positiveSourceAmount(item.price);
    if (/^\d+$/.test(id) && price && !seenPrices.has(id)) seenPrices.set(id, price);
    // Незнакомая машина попадается здесь бесплатно — страница всё равно
    // прочитана ради цен. Отбор идёт по списку, окончательное решение
    // остаётся за карточкой при скачивании.
    if (!onlyUnverified && id && !knownIds.has(`che168-${id}`) && !discoveries.has(id)) {
      const candidate = discoveryCandidate(item, { fuelType, knownIds, requirePowertrain: false });
      if (candidate) discoveries.set(id, candidate);
      else discoveriesSkipped += 1;
    }
  }
  return true;
}

// Живой список моделей гигантской марки: нумерация моделей у Autohome общая с
// Che168, а запасной список из репозитория страхует от недоступности Autohome
// и сам по себе стареет медленно.
async function autohomeSeriesIds(brandId) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(`https://car.autohome.com.cn/price/brand-${brandId}.html`, {
        headers: { "user-agent": USER_AGENT },
        signal: AbortSignal.timeout(15_000),
      });
      if (response.ok) {
        const text = await response.text();
        const ids = [...new Set([...text.matchAll(/series-(\d+)/g)].map((m) => Number(m[1])))];
        if (ids.length) return ids;
      }
    } catch {}
    await sleep(1000 * (attempt + 1));
  }
  return [];
}

// Самая дорогая цена на странице: для ценового среза по модели важно знать,
// до какой цены мы долистали — это и есть потолок ответственности.
function pageMaxUsd(payload) {
  let max = 0;
  for (const item of payload?.items || []) {
    const price = Number(String(item.price).replace(/[^\d.]/g, "")) || 0;
    if (price > max) max = price;
  }
  return max;
}

// Листает срез со второй страницы (первую уже прочитала разведка) до глубины
// depth. Возвращает, дошли ли до конца без обрыва и пустот, и самую дорогую
// увиденную цену. Раньше каждый срез проходился дважды (перемешивание выдачи),
// но источник с 27.08.2026 считает обращения — теперь один проход, остальное
// добирает карусель поштучных проверок.
async function walkSlice(baseParams, firstPage, fuelType, depthCap, observe, failFast, label) {
  const { pageCount } = firstPage;
  let depth = Math.min(pageCount, depthCap);
  if (maxPages) depth = Math.min(depth, maxPages);
  let empties = 0;
  let walked = 0;
  let maxUsd = 0;
  const fingerprints = new Map([[listPageFingerprint(firstPage), 1]]);
  for (let pageIndex = 2; pageIndex <= depth && !stopped; pageIndex += 1) {
    const { payload, error, fingerprint, history } = await readListPage(
      `${baseParams}&page=${pageIndex}`, `${label}, страница ${pageIndex}`, failFast, fingerprints);
    const ok = Boolean(payload && observe(payload, fuelType));
    if (!ok && failFast && acceptsChe168ListTail(pageIndex, pageCount)) {
      console.log(`[snapshot] ${label}: принят диапазон без страниц ${pageIndex}–${pageCount} (${error || 'пустая страница'})`);
      return { complete: true, maxUsd, acceptedTail: { firstUnreadPage: pageIndex, lastPage: pageCount } };
    }
    if (ok) fingerprints.set(fingerprint, pageIndex);
    if (!ok) { listPagesEmpty += 1; empties += 1; }
    else maxUsd = Math.max(maxUsd, pageMaxUsd(payload));
    listPages += 1;
    walked += 1;
    if (listPages % 200 === 0) console.log(`[lists] ${listPages} pages, ${seenPrices.size} cars, ${discoveries.size} new`);
    if (!ok && failFast) {
      return { complete: false, failedPage: pageIndex, reason: error || 'пустая страница', history };
    }
  }
  // Missing, repeated or truncated pages leave discovery incomplete.
  const complete = !stopped && empties === 0 && walked === pageCount - 1;
  return { complete, maxUsd };
}

// ---- Очередь марок ----------------------------------------------------------
// Одна марка — один адрес, без разделения по типу топлива: фильтр в адресе и так
// отбирает нужное, а прежний обход по фидам заходил в каждую марку трижды.
// Номера марок берём из наших переписей (config/che168-brands*.json) — спрашивать
// источник не нужно. У части марок номеров два (Audi 33 и 626 — обычная и новая
// электрическая AUDI): обходим оба.
async function brandQueue(ourCountByBrand) {
  const ids = new Map();
  for (const file of ["config/che168-brands.json", "config/che168-brands-5-6.json", "config/che168-brands-1.json"]) {
    let table;
    try { table = JSON.parse(await fs.readFile(path.join(ROOT, file), "utf8")).brands || {}; }
    catch { continue; }
    for (const [name, value] of Object.entries(table)) {
      if (!value.brandId) continue;
      const canon = canonicalImportBrand(name);
      if (!IMPORT_BRANDS.includes(canon)) continue;
      // Вычеркнутую марку не обходим, даже если она осталась в списках ввоза.
      if (EXCLUDED_BRANDS.includes(canon)) continue;
      const rec = ids.get(canon) || { brand: canon, ids: new Set(), sourceCount: 0 };
      rec.ids.add(value.brandId);
      const per = value.byFuelType
        ? Object.values(value.byFuelType).reduce((sum, x) => sum + (Number(x) || 0), 0)
        : (value.electricListings ?? value.listings ?? 0);
      rec.sourceCount += per;
      ids.set(canon, rec);
    }
  }
  // Refresh every saved brand, even if it no longer occurs in discovery maps
  // or current import policy. Without a map, all its cards use detail checks.
  for (const brand of ourCountByBrand.keys()) {
    if (!ids.has(brand)) ids.set(brand, { brand, ids: new Set(), sourceCount: 0 });
  }
  const done = new Set(cursor?.brandsDone || []);
  let list = [...ids.values()].map((rec) => ({
    brand: rec.brand,
    ids: [...rec.ids],
    sourceCount: rec.sourceCount,
    ourCars: ourCountByBrand.get(rec.brand) || 0,
  }));
  // В целевом проходе не тратим запросы на марки, у которых уже нет карточек
  // без повторной проверки.
  if (onlyUnverified) list = list.filter((item) => item.ourCars > 0);
  // Мелкие первыми: марка укладывается в один подход целиком, и отбивка по ней
  // уходит сразу. Крупные иначе выели бы весь дневной запас источника.
  const smallestFirst = String(orderConfig?.order || "smallest-first") !== "largest-first";
  list.sort((a, b) => (smallestFirst ? a.ourCars - b.ourCars || a.sourceCount - b.sourceCount : b.ourCars - a.ourCars || b.sourceCount - a.sourceCount));
  const failedBrands = new Set([...failedDiscoveries.values()].map(item => canonicalImportBrand(item.brand)));
  const left = list.filter((item) => !done.has(item.brand) || item.ourCars > 0 || failedBrands.has(item.brand));
  return { all: list, queue: left };
}

// Крупную марку режем окнами по цене: окно из нескольких страниц источник отдаёт
// целиком, а на двухсотой странице выдача уже «вязнет» и перемешивается — оттуда и
// брались пропавшие машины, которые потом приходилось проверять поштучно.
// Границы окон считаем по ценам НАШИХ машин этой марки: свои данные знаем, лишних
// обращений к источнику не нужно.
function priceWindowsFor(brandCanon, ourPrices, pageCount) {
  const own = filterFor(brandCanon);
  if (pageCount <= SLICE_MAX_PAGES) return [{ minPrice: own.minPrice, maxPrice: own.maxPrice }];
  const parts = Math.min(8, Math.ceil(pageCount / 150));
  const prices = ourPrices.filter(usd => usd >= own.minPrice * 1000 && usd <= own.maxPrice * 1000).sort((a, b) => a - b);
  if (prices.length < parts * 10) {
    // Своих машин мало — делим диапазон цен ровно, без квантилей.
    const step = (own.maxPrice - own.minPrice) / parts;
    return Array.from({ length: parts }, (_, i) => ({
      minPrice: Math.round(own.minPrice + step * i),
      maxPrice: i === parts - 1 ? own.maxPrice : Math.round(own.minPrice + step * (i + 1)),
    }));
  }
  const bounds = [own.minPrice];
  for (let i = 1; i < parts; i += 1) {
    const usd = prices[Math.floor((prices.length * i) / parts)];
    const thousands = Math.min(own.maxPrice - (parts - i), Math.max(bounds.at(-1) + 1, Math.round(usd / 1000)));
    bounds.push(thousands);
  }
  bounds.push(own.maxPrice);
  return bounds.slice(0, -1).map((lo, i) => ({ minPrice: lo, maxPrice: bounds[i + 1] }));
}

// Переводим открытую страницу на адрес того самого среза, который собираемся
// листать. Зачем: замеры 31.08.2026 показали, что запрос за данными «с чужой
// страницы» источник терпит вдвое хуже. Наш прогон стоял на общей странице
// электромобилей и спрашивал с неё сорок четыре марки подряд — у настоящего
// приложения так не бывает: страница и запрос всегда об одном и том же. Руками с
// той же машины: со своей страницы 211 страниц до стены, наш скрипт с чужой — 107.
async function standOn(params) {
  try {
    await page.goto(`https://global.che168.com/ru/used-cars?vehicle_list=1&${params}`, { waitUntil: "domcontentloaded", timeout: 45_000 });
    await page.waitForFunction(() => document.querySelectorAll("[data-uc-car-card]").length > 0, null, { timeout: 30_000 });
    await page.waitForTimeout(Number(args.get("stand-settle") || 3000));
    return true;
  } catch {
    return false;
  }
}

async function walkBrand(entry, ourPrices, observe = absorbList, failFast = false) {
  let ok = true;
  let why = null;
  let windows = 0;
  let history;
  const acceptedTails = [];

  for (const brandId of entry.ids) {
    if (failFast && !ok) break;
    if (stopped) break;
    const brandParams = `brandid=${brandId}&${filterParams(entry.brand)}&sort=2`;
    // Вставать на страницу каждой марки оказалось вредно: загрузка страницы стоит
    // 113 обращений на холодном профиле, а потолок источника считается по всем
    // обращениям. Замеры 31.08.2026: со «своей» страницей 113 прочитанных страниц,
    // без неё 107 — разницы нет, а половина запаса уходила на саму загрузку.
    // `--stand-on-brand=true` включает прежнее поведение для опытов.
    if (args.get("stand-on-brand") === "true" && !(await standOn(brandParams))) {
      ok = false;
      why = "не удалось открыть страницу марки";
      if (failFast) break;
      continue;
    }
    const first = await readListPage(brandParams, `${entry.brand}, страница 1`, failFast);
    const probe = first.payload;
    if (!probe?.pageCount || probe.totalCount === 0) {
      // Молчание на разведке — не «марка пустая», а закрытая дверь: отмечать её
      // пройденной нельзя, иначе её машины уйдут в проверку пропавших зря.
      if (!probe) { ok = false; why = `страница 1: ${first.error}`; history = first.history; }
      if (failFast && !ok) break;
      continue;
    }
    observe(probe, null);
    brandsWalked += 1;
    const wins = priceWindowsFor(entry.brand, ourPrices, probe.pageCount);
    if (wins.length > 1) windows += wins.length;
    if (wins.length > 1) console.log(`[brand] ${entry.brand}: ${probe.totalCount} машин, ${probe.pageCount} страниц — режу на ${wins.length} ценовых окон`);
    const pendingWindows = [...wins];
    const fullWindow = wins.length === 1 ? wins[0] : null;
    for (const win of pendingWindows) {
      if (failFast && !ok) break;
      if (stopped) break;
      const base = `brandid=${brandId}&${filterParams(entry.brand, win)}&sort=2`;
      const range = `диапазон $${win.minPrice}–${win.maxPrice} тыс.`;
      let head = probe;
      if (win !== fullWindow) {
        if (args.get("stand-on-brand") === "true" && !(await standOn(base))) { ok = false; why = "не удалось открыть окно по цене"; continue; }
        const response = await readListPage(base, `${entry.brand}, ${range}, страница 1`, failFast);
        head = response.payload;
        if (!head) { ok = false; why = `страница 1, ${range}: ${response.error}`; history = response.history; continue; }
        if (head.totalCount === 0) continue;
        observe(head, null);
      }
      if (head.pageCount > SLICE_MAX_PAGES && win.maxPrice - win.minPrice > 1) {
        const middle = Math.floor((win.maxPrice + win.minPrice) / 2);
        pendingWindows.push({ ...win, maxPrice: middle }, { ...win, minPrice: middle });
        windows += 2;
        continue;
      }
      const walked = await walkSlice(base, head, null, SLICE_MAX_PAGES, observe, failFast, `${entry.brand}, ${range}`);
      if (walked.acceptedTail) acceptedTails.push({ brandId, minPrice: win.minPrice, maxPrice: win.maxPrice, ...walked.acceptedTail });
      if (!walked.complete) {
        ok = false;
        why = walked.failedPage ? `страница ${walked.failedPage}, ${range}: ${walked.reason}` : "выдача прочитана не полностью";
        history = walked.history;
      }
    }
  }

  return { ok: ok && !stopped, why, windows, history, acceptedTails };
}

// Сброс кэша готовых страниц: без него заведённая машина появится на витрине
// только после следующей выкладки. Работает, когда прогон запущен от root (боевая
// служба); иначе молча пропускаем. 31.08.2026 функция пропала при правках, и 98
// новых машин не появлялись, пока кэш не сбросили руками — отсюда и тест на неё.
async function purgePageCache() {
  try {
    const { execFile } = await import("node:child_process");
    await new Promise((resolve, reject) => {
      execFile("/bin/bash", ["-c", "find /var/cache/nginx/abcars -type f -delete && systemctl reload nginx"], (error) => (error ? reject(error) : resolve()));
    });
    console.log("[cache] кэш страниц каталога сброшен");
  } catch (error) {
    console.warn(`[cache] сбросить кэш не удалось: ${String(error.message).slice(0, 100)}`);
  }
}

// Brand details remain in the server log; Telegram receives only the result.
async function reportBrand(entry, res) {
  const head = res.ok ? `✅ ${entry.brand}` : `⚠️ ${entry.brand} — не до конца`;
  const lines = [
    head,
    `Машин в выдаче источника: ${res.priced}`,
    `Цены изменились у: ${res.rePriced}`,
    `Новых заведено: ${res.added}${res.addFailed ? ` (не удалось: ${res.addFailed})` : ""}`,
    `Снято с продажи: ${res.sold}`,
    ...(res.unchecked ? [`Не проверено: ${res.unchecked} — остались в текущем круге`] : []),
    `Осталось в каталоге: ${res.remaining}`,
    `Страниц прочитано: ${res.pages}${res.windows > 1 ? ` в ${res.windows} ценовых окнах` : ""} · ${res.minutes} мин`,
  ];
  if (!res.ok && res.why) lines.push("", res.why);
  if (dryRun) lines.push("", "(пробный прогон, в базу ничего не пишется)");
  console.log(`[brand-result] ${lines.join(" | ")}`);
}

// Итог круга: последняя марка пройдена, каталог обновлён целиком.
async function reportCircleDone(round, totals) {
  const lines = [
    onlyUnverified ? "🏁 Проверка объявлений без повторного обновления завершена" : "✅ Круг 1 · Che168 завершён",
    `Круг №${round} закрыт: обойдено марок ${totals.brands}`,
    "",
    `За эту сессию проверено наших объявлений: ${totals.checked} · изменилось цен: ${totals.rePriced}`,
    `За эту сессию новых заведено: ${totals.added}`,
    `За эту сессию снято с продажи: ${totals.sold}`,
    ...(totals.hidden ? [`Скрыто с витрины: ${totals.hidden}`] : []),
    ...(totals.reactivated ? [`Возвращено на витрину: ${totals.reactivated}`] : []),
    ...(totals.skippedProblems ? [`Проблемных карточек пропущено до следующего круга: ${totals.skippedProblems}`] : []),
    `В каталоге сейчас: ${totals.remaining}`,
    `Заняло: ${totals.hours} ч`,
  ];
  if (tgQuiet) { console.log(`[tg] ${lines.join(" | ")}`); return; }
  await sendTelegram(lines.join("\n"), { root: ROOT, log: console.log }).catch(() => {});
}

// Находки переживают прогон в файле: пополнение запускается отдельной службой
// позже ночью. Пустой список тоже записываем — иначе пополнение возьмёт
// вчерашний файл и полезет за машинами, которые уже завело.
async function writeDiscoveries() {
  const payload = {
    generatedAt: new Date().toISOString(),
    feeds: activeFeeds,
    catalogKnown: knownIds.size,
    skippedByPolicy: discoveriesSkipped,
    items: [...discoveries.values()],
  };
  await fs.mkdir(path.dirname(DISCOVERIES_PATH), { recursive: true });
  await fs.writeFile(DISCOVERIES_PATH, `${JSON.stringify(payload, null, 2)}\n`);
  console.log(`[new] записано в ${path.relative(ROOT, DISCOVERIES_PATH)}: ${payload.items.length}`);
}

// Missing/malformed card data is inconclusive. A generic Flight shell must
// never authorize a sale (and irreversible sold-photo cleanup).
const detailProblems = new Map();
const checkIdentityPattern = che168IdentityGuard();
const getPublicDetailPage = createChe168DetailPageProvider();
let compactDetailChecked = 0;
let compactDetailConclusive = 0;
let publicDetailChecked = 0;
let publicDetailConclusive = 0;
let catalogChanged = false;
async function checkDetail(externalId, { requireCar = false } = {}) {
  if (!await reserveSourceRead()) return { verdict: 'unknown', reason: 'stopped' };
  compactDetailChecked += 1;
  const compact = await checkChe168CompactPage(page, externalId, { requireCar });
  if (compact) {
    compactDetailConclusive += 1;
    detailProblems.delete(String(externalId));
    return compact;
  }
  if (!await reserveSourceRead()) return { verdict: 'unknown', reason: 'stopped' };
  const publicDetailPage = await getPublicDetailPage(context);
  publicDetailChecked += 1;
  const result = await checkChe168PublicPage(publicDetailPage, externalId);
  if (stopped && result.verdict === 'unknown') return { verdict: 'unknown', reason: 'stopped' };
  if (result.verdict === 'unknown') detailProblems.set(String(externalId), { externalId: String(externalId), ...result });
  else {
    publicDetailConclusive += 1;
    detailProblems.delete(String(externalId));
  }
  return result;
}

async function addNewCar(externalId, fromSnapshot = false) {
  const result = await checkDetail(externalId, { requireCar: true });
  checkIdentityPattern(result, externalId);
  await noteAnswer(result.verdict !== 'unknown');
  if (result.verdict === 'sold') return 'rejected';
  if (result.verdict === 'unknown') return 'failed';
  let car;
  try {
    car = result.car || buildVerifiedChe168Car(result);
  } catch (error) {
    detailProblems.set(externalId, { externalId, reason: 'invalid-specifications', code: error.code, attemptedAt: result.attemptedAt });
    return 'failed';
  }
  if (!car) {
    detailProblems.set(externalId, { externalId, reason: 'required-fields-missing', attemptedAt: result.attemptedAt });
    return 'failed';
  }
  if (importPolicyViolation(car) || isAbovePriceCeiling(estimateLandedCost(car).totalUsd) || (!fromSnapshot && knownIds.has(car.id))) return 'rejected';
  if (stopped) return 'failed';
  if (!dryRun) {
    if (fromSnapshot) {
      const saved = await withPricingTransaction(async client => {
        const current = await client.query("SELECT status FROM listings WHERE source='Che168' AND external_id=$1 FOR UPDATE", [externalId]);
        if (current.rows[0]?.status === 'active') return false;
        await upsertCar(car, client, { resetPriceBaseline: current.rowCount > 0 });
        return true;
      });
      if (!saved) return 'present';
    } else {
      await importCars([car]);
    }
    catalogChanged = true;
  }
  knownIds.add(car.id);
  return 'added';
}

const landedTotal = (row, usd) => estimateLandedCost({
  source: "Che168",
  usdPrice: usd,
  chinaPrice: che168PriceCny(usd),
  year: row.year,
  type: row.type,
  engine: row.engine,
  // Без этих полей расчёт не узнает гибрид с генератором и не увидит настоящий
  // возраст машины — и переписал бы цену по старым правилам.
  sourceFuelType: row.fuel_type,
  transmission: row.transmission,
  manufactureDate: row.manufacture_date,
  city: row.city,
  dimensions: row.dimensions,
  curbWeight: row.curb_weight,
}).totalUsd;

async function loadSnapshotState(brands) {
  const initial = { startedAt: cursor.startedAt, brands, snapshots: [], failures: [], listPolicyVersion: SNAPSHOT_LIST_POLICY_VERSION };
  if (startFresh) return initial;
  try {
    const saved = JSON.parse(await fs.readFile(SNAPSHOT_PATH, 'utf8'));
    if (saved.startedAt === cursor.startedAt) {
      // A brand rejected under the old list policy can be read again before
      // applying a plan. Keep all the completed brand snapshots.
      if (!saved.plan && saved.listPolicyVersion !== SNAPSHOT_LIST_POLICY_VERSION) {
        saved.failures = [];
        saved.listPolicyVersion = SNAPSHOT_LIST_POLICY_VERSION;
      }
      return saved;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (cursor.brandsDone.length || cursor.snapshotImport) throw Error('Che168: сохранённый снимок отсутствует; начните новый круг');
  return initial;
}

async function saveSnapshotState(state) {
  if (dryRun) return;
  await fs.mkdir(path.dirname(SNAPSHOT_PATH), { recursive: true });
  await fs.writeFile(`${SNAPSHOT_PATH}.tmp`, JSON.stringify(state));
  await fs.rename(`${SNAPSHOT_PATH}.tmp`, SNAPSHOT_PATH);
}

let latestSnapshotReport;
async function runListSnapshot(brands, ourPricesByBrand) {
  const state = await loadSnapshotState(brands);
  const snapshots = new Map(state.snapshots);
  const failures = new Map(state.failures);
  const knownStatuses = new Map(knownRows.map(row => [String(row.external_id), row.status]));
  const activeIds = new Set(knownRows.filter(row => row.status === 'active').map(row => row.id));
  cursor.brandsDone = [...snapshots.keys()];
  await collectChe168Snapshots({
    brands: state.brands,
    snapshots,
    failures,
    stopped: () => stopped,
    readBrand: async entry => {
      const quotes = new Map();
      const walk = await walkBrand(entry, ourPricesByBrand.get(entry.brand) || [], (payload, fuelType) => {
        collectChe168ListPage(quotes, payload.items, item =>
          discoveryCandidate(item, { fuelType, knownIds: activeIds, requirePowertrain: false }));
        return payload.items.length > 0;
      }, true);
      return { ...walk, covered: entry.ids.length > 0, quotes: walk.ok ? [...quotes.values()] : [] };
    },
    saveBrand: async (brand, snapshot) => {
      state.snapshots.push([brand, snapshot]);
      state.failures = state.failures.filter(([name]) => name !== brand);
      await saveSnapshotState(state);
      cursor.brandsDone.push(brand);
      await saveCursor(cursor);
      console.log(`[snapshot] ${brand}: сохранено ID ${snapshot.quotes.length}`);
    },
    saveFailure: async (brand, failure) => {
      state.failures = [...new Map(state.failures).set(brand, failure)];
      await saveSnapshotState(state);
      console.warn(`[snapshot] ${brand}: марка пропущена, ${failure.reason}. Перехожу к следующей`);
    },
  });
  assertChe168Running(() => stopped);
  const skipped = new Map([...failures].filter(([brand, failure]) => failure.exhausted && !snapshots.has(brand)));
  const skippedBrands = [...skipped.keys()];
  latestSnapshotReport = {
    mode: 'list-snapshot', circleRound: cursor.round, cycleStartedAt: cursor.startedAt,
    brandsCoveredThisRun: snapshots.size, remainingBrands: skipped.size, skippedBrands,
    acceptedListTails: [...snapshots].flatMap(([brand, snapshot]) => (snapshot.acceptedTails || []).map(tail => ({ brand, ...tail }))),
    errors: [...skipped].map(([brand, failure]) => ({ brand, stage: 'read', error: failure.reason, history: failure.history })),
  };
  const skippedBrandsError = () => Object.assign(
    Error(`Che168: не завершён обход марок (${skipped.size})`), { code: 'CHE168_SKIPPED_BRANDS', stage: 'обход выдачи' });
  if (!state.plan) {
    if (skipped.size && ![...snapshots.values()].some(snapshot => snapshot.covered)) {
      cursor.snapshotImport = { finishedWithSkippedBrands: true };
      await saveCursor(cursor);
      throw skippedBrandsError();
    }
    if (!scopedSnapshot && rows.length && ![...snapshots.values()].some(snapshot => snapshot.quotes.length)) {
      throw Object.assign(Error('Che168: все выдачи пусты при действующем каталоге; снимок отклонён'),
        { code: 'CHE168_EMPTY_SNAPSHOT', stage: 'сверка выдачи' });
    }
    const selected = new Set(state.brands.map(entry => entry.brand));
    const active = rows.map(row => ({ ...row, sourceBrand: sourceBrandOf(row.brand) }))
      .filter(row => !skipped.has(row.sourceBrand) && (!scopedSnapshot || selected.has(row.sourceBrand)));
    const candidateStatuses = new Map(knownStatuses);
    for (const row of knownRows) {
      if (skipped.has(sourceBrandOf(row.brand))) candidateStatuses.set(String(row.external_id), 'active');
    }
    const plan = planChe168Snapshot(snapshots, active, candidateStatuses,
      { estimate: landedTotal, reportingThreshold: PRICE_STEP_USD });
    plan.candidates = plan.candidates.filter(({ candidate }) => !skipped.has(sourceBrandOf(candidate.brand)));
    state.plan = plan;
    await saveSnapshotState(state);
  }

  const { updates, counts, candidates, pricedByLists } = state.plan;
  const progress = cursor.snapshotImport ??= { applied: false, results: [] };
  if (!progress.applied) {
    assertChe168Running(() => stopped);
    if (!dryRun) {
      await withPricingTransaction(async db => {
        // A saved plan may predate the current rates. Reprice the changed
        // quotes under the same lock as the write, including resumed jobs.
        const byId = new Map(rows.map(row => [row.id, row]));
        for (const update of updates) {
          if (update.outcome === 'price') update.est = landedTotal(byId.get(update.id), update.usd);
        }
        await writeChe168ListSnapshot(db, updates, cursor.startedAt);
        assertChe168Running(() => stopped);
      });
      catalogChanged = counts.priceChanged + counts.hiddenMissing + counts.hiddenPrice > 0;
    }
    if (catalogChanged) {
      await purgePageCache();
      catalogChanged = false;
    }
    progress.applied = true;
    await saveCursor(cursor);
  }

  const results = new Map(progress.results);
  const queuedByBrand = selectChe168ImportQueues(snapshots.keys(), candidates, newPerBrand);
  for (const [brand, queue] of queuedByBrand) {
    assertChe168Running(() => stopped);
    let sinceCheckpoint = 0;
    for (const { externalId } of queue) {
      assertChe168Running(() => stopped);
      if (results.has(externalId) && results.get(externalId) !== 'failed') continue;
      const verdict = knownStatuses.get(externalId) === 'active' ? 'present' : await addNewCar(externalId, true);
      if (!dryRun && verdict === 'present') catalogChanged = true;
      assertChe168Running(() => stopped);
      if (!dryRun && verdict === 'failed' && knownStatuses.get(externalId) === 'unavailable') {
        const problem = detailProblems.get(externalId);
        const written = await quarantineListing(pool, {
          source: 'Che168', externalId, reason: problem.reason, checkedFrom: problem.attemptedAt, unavailableOnly: true,
        });
        catalogChanged ||= written.rowCount > 0;
      }
      results.set(externalId, verdict);
      sinceCheckpoint += 1;
      if (sinceCheckpoint === SNAPSHOT_IMPORT_CHECKPOINT_SIZE) {
        progress.results = [...results];
        await saveCursor(cursor);
        sinceCheckpoint = 0;
      }
      if (verdict !== 'present') await sleep(pace);
    }
    if (catalogChanged) {
      await purgePageCache();
      catalogChanged = false;
    }
    progress.results = [...results];
    await saveCursor(cursor);
    console.log(`[snapshot] ${brand}: очередь импорта обработана (${queue.length})`);
  }
  assertChe168Running(() => stopped);
  const added = candidates.filter(({ externalId, returning }) => !returning && ['added', 'present'].includes(results.get(externalId))).length;
  const reactivated = candidates.filter(({ externalId, returning }) => returning && ['added', 'present'].includes(results.get(externalId))).length;
  const addFailed = [...results.values()].filter(verdict => verdict === 'failed').length;
  // Only records actually hidden can use the individual-card allowance.
  // Conflicting quotes keep their old price; unmapped brands lack coverage.
  const remainingListings = counts.hiddenPrice;
  const problems = remainingListings + addFailed;
  const detailLayerUnavailable = compactDetailChecked > 0 && compactDetailConclusive + publicDetailConclusive === 0;
  const circleClosed = !detailLayerUnavailable && canCompleteWithProblems({
    problems, problemLimit: CHE168_CIRCLE_PROBLEM_LIMIT, incompleteLists: skipped.size > 0 || counts.unmapped > 0,
  });
  const remainingActive = (await pool.query("SELECT count(*)::int AS n FROM listings WHERE source='Che168' AND status='active'")).rows[0].n;
  latestSnapshotReport = {
    ...latestSnapshotReport,
    startedAt: new Date(startedAt).toISOString(), cycleStartedAt: cursor.startedAt, finishedAt: new Date().toISOString(),
    scope: scopedSnapshot ? 'brands' : 'catalog', dryRun, verifyAllDetails: false, mode: 'list-snapshot',
    circleRound: cursor.round, circleClosed,
    checkedThisRun: updates.length, skippedProblemListings: problems, remainingListings, addFailed,
    added, reactivated, sold: 0, remainingActive, ...counts, pricedByLists,
    compactDetailChecked, compactDetailConclusive, publicDetailChecked, publicDetailConclusive,
    detailLayerUnavailable, listPages, sourceRequests, detailProblems: [...detailProblems.values()],
  };
  if (!dryRun && !scopedSnapshot) {
    for (const { externalId, candidate, returning } of candidates) {
      if (!returning && (!results.has(externalId) || results.get(externalId) === 'failed')) discoveries.set(externalId, candidate);
    }
    await writeDiscoveries();
  }
  await fs.mkdir(path.dirname(REPORT_PATH), { recursive: true });
  await fs.writeFile(REPORT_PATH, `${JSON.stringify(latestSnapshotReport, null, 2)}\n`);
  if (!circleClosed) {
    if (skipped.size) {
      progress.finishedWithSkippedBrands = true;
      await saveCursor(cursor);
      throw skippedBrandsError();
    }
    if (detailLayerUnavailable) throw Error('Che168: не удалось прочитать ни одной карточки для импорта');
    if (counts.unmapped) throw Error(`Che168: для ${counts.unmapped} карточек не настроен обход выдачи`);
    throw Error(`Che168: ${problems} проблемных карточек, допустимо до ${CHE168_CIRCLE_PROBLEM_LIMIT}`);
  }
  await saveCursor({ ...cursor, round: cursor.round + 1, startedAt: null, brandsDone: [], snapshotImport: undefined });
  if (!dryRun) await refreshAfterManualCatalog({ root: ROOT });
  await reportCircleDone(cursor.round, {
    brands: snapshots.size, checked: updates.length, rePriced: counts.priceChanged, added, reactivated,
    sold: 0, hidden: counts.hiddenMissing + counts.hiddenPrice, remaining: remainingActive,
    hours: Math.round((Date.now() - startedAt) / 360000) / 10, skippedProblems: problems,
  });
}

let detailChecked = 0;
let detailSkipped = 0;
// Закрытая дверь — не поломка: прогон сворачивается тихо, без стека в журнале.
let entryDenied = false;

async function refresh() {
  console.log(`[feeds] фиды этой ночи: ${activeFeeds.join(", ")}${args.get("shift") ? ` (ограничено ключом --shift=${args.get("shift")})` : ""}`);
  // Если дверь закрыли в прошлый раз — даже не подходим к ней.
  if (await underLockout()) {
    entryDenied = true;
    throw new Error("источник под запретом после прошлой неудачи");
  }
  if (!await openSessionWithRetries()) {
    // Не пустили совсем — это не поломка кода, а закрытая дверь. Уходим с
    // понятным следом в журнале: утренняя проверка (scripts/night-watch.mjs)
    // увидит его и сообщит в телеграм.
    console.log("[stop] источник не пустил ни разу — прогон отменён, каталог остался как был");
    process.exitCode = 1;
    entryDenied = true;
    throw new Error("entry-denied");
  }

  let unknown = 0;
  const stats = { rePriced: 0, priceUpdates: [], drops: [], estimateOnly: 0, unchanged: 0, sold: 0 };
  const persistChecks = async checks => {
    try {
      validateChe168CheckBatch(checks);
    } catch (error) {
      if (!dryRun && error.diagnostic?.listings) {
        const suspectIds = new Set(error.diagnostic.listings.map(item => item.id));
        await withTransaction(async client => {
          for (const { row, result } of checks) {
            if (suspectIds.has(String(row.external_id))) {
              const written = await quarantineListing(client, { source: 'Che168', externalId: String(row.external_id),
                reason: 'batch-price-anomaly', checkedFrom: result.attemptedAt });
              if (written.rowCount !== 1) throw Error(`Che168: не удалось скрыть ценовую аномалию для ${row.id}`);
            }
          }
        });
        catalogChanged = true;
      }
      throw error;
    }
    const updates = checks.map(({ row, result }) => {
      if (result.verdict === 'sold') return { id: row.id, sold: true, evidence: result.evidence };
      const change = sourceQuoteChange(row.usd_price, result.price, PRICE_STEP_USD);
      const est = landedTotal(row, result.price);
      if (!Number.isFinite(est) || est <= 0) throw Error(`Che168: результат расчёта цены отсутствует для ${row.id}`);
      return {
        id: row.id, reactivated: row.status === 'skipped', usd: result.price, cny: che168PriceCny(result.price), est, old_usd: Number(row.usd_price) || 0,
        title: row.title, changed: change.changed || Number(row.price_cny) !== che168PriceCny(result.price), significant: change.significant,
        estimateChanged: Math.abs(est - Number(row.estimated_total_usd || 0)) >= 1, evidence: result.evidence,
      };
    });
    if (!dryRun) {
      await withPricingTransaction(client => {
        for (const [index, update] of updates.entries()) {
          if (!update.sold) update.est = landedTotal(checks[index].row, update.usd);
        }
        return writeChe168Observations(client, updates);
      });
      catalogChanged ||= updates.some(update => update.sold || update.changed || update.reactivated || update.estimateChanged);
    }
    for (const update of updates) {
      verifiedThisRun.add(update.id);
      if (update.sold) stats.sold += 1;
      else if (update.changed) {
        const change = { ...update, oldUsd: update.old_usd };
        stats.priceUpdates.push(change);
        if (update.significant) stats.rePriced += 1;
        if (update.significant && update.usd < update.old_usd) stats.drops.push(change);
      } else if (update.estimateChanged) stats.estimateOnly += 1;
      else stats.unchanged += 1;
    }
    soldTotal = stats.sold;
  };
  const checkOptions = {
    stopped: () => stopped,
    check: checkDetail,
    persistBatch: persistChecks,
    batchSize: CHE168_CHECK_BATCH_SIZE,
    quarantine: async (row, result) => {
      if (result.reason === 'stopped') return;
      if (!dryRun) {
        const written = await quarantineListing(pool, { source: 'Che168', externalId: row.external_id, reason: result.reason || 'unverified', checkedFrom: result.attemptedAt });
        if (written.rowCount !== 1) throw Object.assign(new Error('Che168: не удалось скрыть карточку с неподтверждённым статусом'), { code: 'CHE168_INTEGRITY_FAILED' });
        catalogChanged ||= row.status === 'active';
      }
      checkIdentityPattern(result, row.external_id);
    },
    afterAttempt: async result => {
      detailChecked += 1;
      await noteAnswer(result.verdict !== 'unknown');
      await sleep(pace);
    },
  };

  // Priority pass: the cars visitors opened get their authoritative detail
  // check and a write immediately, before the long list walk begins.
  const prioritized = new Set();
  // По умолчанию проверку «популярных» машин делаем ПОСЛЕ обхода списков: раньше
  // она шла первой и съедала часть запаса источника до того, как прочитана хотя бы
  // одна страница. Ручные замеры 31.08.2026 карточек не трогают и проходят вдвое
  // дальше. `--priority-first=true` возвращает прежний порядок.
  const priorityFirst = args.get("priority-first") === "true";
  if (priorityFirst && !skipDetail && popularRows.length) {
    console.log(`[priority] ${popularRows.length} visitor-viewed cars go first`);
    const result = await checkPendingListings(popularRows, { ...checkOptions, limit: detailLimit });
    unknown += result.unknown;
    for (const row of popularRows) if (result.attemptedIds.has(row.id)) prioritized.add(row.id);
    console.log(`[priority] done: ${prioritized.size} checked · ${result.sold} sold`);
  }

  await loadOrder();
  if (orderConfig?.burst) {
    // Ноль — осмысленное значение («заранее не отдыхаем»), поэтому проверяем
    // именно «задано или нет», а не правдивость: `0 || 450` вернуло бы 450.
    const given = (value, fallback) => (value === null || value === undefined || value === "" ? fallback : Number(value));
    if (!args.get("burst")) burstLimit = given(orderConfig.burst.requests, burstLimit);
    if (!args.get("burst-pause")) burstPauseMin = given(orderConfig.burst.pauseMinutes, burstPauseMin);
    if (!args.get("bursts")) burstsMax = given(orderConfig.burst.burstsPerSession ?? orderConfig.burst.burstsPerNight, burstsMax);
  }
  if (!args.get("model-top") && orderConfig?.modelPriceSlice?.pages != null) {
    modelTopPages = Number(orderConfig.modelPriceSlice.pages) || 0;
  }
  if (orderConfig?.filters) {
    filters = { ...FILTERS_FALLBACK, ...orderConfig.filters };
    chineseBrandSet = new Set((filters.chineseBrands || []).map((name) => canonicalImportBrand(name)));
    console.log(`[filters] китайские: от ${filters.chinese.minPrice} тыс. \$ и от ${filters.chinese.minYear} года · прочие: от ${filters.other.minPrice} тыс. \$ и от ${filters.other.minYear} года · потолок ${filters.other.maxPrice} тыс. \$`);
  } else {
    console.log("[filters] в настройке нет фильтров — обхожу списки целиком, как раньше");
  }
  console.log(burstLimit
    ? `[burst] норма подхода ${burstLimit} обращений, пауза ${burstPauseMin} мин, подходов за сессию до ${burstsMax}`
    : `[burst] заранее не отдыхаем: работаем, пока источник отвечает, и встаём на ${burstPauseMin} мин только когда он остановил`);
  if (!useListSnapshot && modelTopPages > 0) console.log(`[order] ценовой срез моделей: первые ${modelTopPages} страниц по возрастанию цены (~${modelTopPages * 24} самых дешёвых машин модели)`);
  console.log(`[order] круг №${cursor.round}, в нём уже обойдено марок: ${cursor.brandsDone.length}`);
  // The same brand aliases and source filters serve both refresh modes.
  let outOfShift = 0;
  const ourRowsByBrand = new Map();
  const ourPricesByBrand = new Map();
  for (const row of rows) {
    if (prioritized.has(row.id)) continue;
    if (args.get("shift") && args.get("shift") !== "auto" && !inShift(row)) continue;
    if (args.has("feeds")) {
      const rowFeeds = row.type === "Электромобиль" ? [7] : row.type === "Гибрид" ? [5, 6, 3] : row.type === "ДВС" ? [1] : activeFeeds;
      if (!rowFeeds.some((feed) => activeFeeds.includes(feed))) continue;
    }
    // Не наша марка, а марка источника: машина под именем Jaecoo лежит в списках
    // Chery, и искать её надо там, иначе она выпадет из обхода насовсем.
    const canon = sourceBrandOf(row.brand);
    if (!ourRowsByBrand.has(canon)) { ourRowsByBrand.set(canon, []); ourPricesByBrand.set(canon, []); }
    ourRowsByBrand.get(canon).push(row);
    const usd = Number(row.usd_price) || 0;
    if (usd > 0) ourPricesByBrand.get(canon).push(usd);
  }
  const ourCountByBrand = new Map([...ourRowsByBrand].map(([brand, list]) => [brand, list.length]));
  const { all: allBrands, queue: fullQueue } = await brandQueue(ourCountByBrand);
  // Для проверочных прогонов: `--brand-limit=N` берёт первые N марок очереди,
  // `--brands=Stelato,Kia` — только названные (имена как в каталоге, регистр не важен).
  const wantedBrands = args.get("brands")
    ? new Set(args.get("brands").split(",").map((name) => canonicalImportBrand(name.trim())).filter(Boolean))
    : null;
  let brandsToWalk = wantedBrands
    ? allBrands.filter((item) => wantedBrands.has(item.brand))
    : useListSnapshot ? allBrands : fullQueue;
  if (wantedBrands && !brandsToWalk.length) throw new Error(`марок не нашлось: ${args.get("brands")}`);
  if (brandLimit) brandsToWalk = brandsToWalk.slice(0, brandLimit);
  console.log(`[order] в очереди ${brandsToWalk.length} марок из ${allBrands.length}; первые: ${brandsToWalk.slice(0, 5).map((b) => `${b.brand} (${b.ourCars})`).join(", ")}`);

  if (useListSnapshot) return runListSnapshot(brandsToWalk, ourPricesByBrand);

  const totals = runTotals;

  for (const entry of brandsToWalk) {
    if (stopped) break;
    const began = Date.now();
    const ourRows = ourRowsByBrand.get(entry.brand) || [];
    const ourPrices = ourPricesByBrand.get(entry.brand) || [];
    const verifiedThisBrand = new Set();
    const pricedBefore = seenPrices.size;
    const pagesBefore = listPages;
    const rePricedBefore = stats.rePriced;
    const { ok, why, windows } = await walkBrand(entry, ourPrices);

    // The discovery list never refreshes an existing listing's status or quote.
    const checked = await checkPendingListings(ourRows, {
      ...checkOptions,
      limit: skipDetail ? 0 : Math.min(detailPerBrand, Math.max(0, detailLimit - detailChecked)),
    });
    const soldHere = checked.sold;
    unknown += checked.unknown;
    detailSkipped += checked.skipped;
    for (const id of checked.verified) verifiedThisBrand.add(id);

    // Пополнение — после актуализации текущих машин марки.
    let added = 0;
    let addFailed = 0;
    const fresh = onlyUnverified
      ? []
      : [...discoveries.values()].filter((item) => canonicalImportBrand(item.brand) === entry.brand).slice(0, newPerBrand);
    for (const item of fresh) {
      if (stopped) break;
      const verdict = await addNewCar(String(item.externalId));
      const id = String(item.externalId);
      if (verdict === 'failed') {
        if (!stopped) {
          addFailed += 1;
          failedDiscoveries.set(id, item);
        }
      } else {
        if (verdict === 'added') added += 1;
        failedDiscoveries.delete(id);
        discoveries.delete(id);
      }
      await sleep(pace);
    }

    const unchecked = ourRows.length - verifiedThisBrand.size;
    const attemptedActive = ourRows.filter(row => row.status === 'active' && checked.attemptedIds.has(row.id)).length;
    const conclusiveAlive = checked.verified.size - soldHere;
    activeCountByBrand.set(entry.brand, Math.max(0, (activeCountByBrand.get(entry.brand) || 0) - attemptedActive + conclusiveAlive + added));

    // Invalidate page caches after committed additions, removals or edits.
    if (catalogChanged) {
      await purgePageCache();
      catalogChanged = false;
    }

    const brandComplete = ok && !stopped && unchecked === 0;
    if (brandComplete) coveredBrands.add(entry.brand);
    const done = new Set(cursor.brandsDone);
    if (ok && !stopped) done.add(entry.brand);
    else done.delete(entry.brand);
    cursor.brandsDone = [...done];
    cursor.failedDiscoveries = [...failedDiscoveries.values()];
    await saveCursor(cursor);
    allBrandsThisRun.add(entry.brand);
    const res = {
      ok: brandComplete,
      why: stopped ? "прогон остановлен; незавершённые проверки сохранены" : why,
      priced: seenPrices.size - pricedBefore,
      rePriced: stats.rePriced - rePricedBefore,
      added,
      addFailed,
      sold: soldHere,
      unchecked,
      remaining: activeCountByBrand.get(entry.brand),
      pages: listPages - pagesBefore,
      windows,
      minutes: Math.round((Date.now() - began) / 6000) / 10,
    };
    totals.brands += 1;
    totals.priced += res.priced;
    totals.rePriced += res.rePriced;
    totals.added += added;
    totals.addFailed += addFailed;
    if (!res.ok || addFailed) totals.errors.push({ brand: entry.brand, incompleteLists: !ok, error: `${res.why || 'Есть незавершённые проверки'}${addFailed ? `; не удалось добавить карточек: ${addFailed}` : ''}` });
    totals.sold += soldHere;
    console.log(`[brand] ${entry.brand}: ${res.priced} цен, ${res.rePriced} изменилось, +${added} новых, ${soldHere} снято, ${unchecked} осталось в текущем круге, ${res.pages} страниц, ${res.minutes} мин${res.ok ? "" : " — не до конца"}`);
    await reportBrand(entry, res);
  }

  console.log(`[lists] done: ${listPages} pages (${listPagesEmpty} empty), ${seenPrices.size} cars priced`);
  // Ненайденные находки остаются в файле: их подберёт пополнение, если прогон
  // оборвался до того, как дошёл до их марки.
  if (!dryRun && !onlyUnverified) await writeDiscoveries();

  // Проданные машины остаются в избранном на весь срок временной карточки.
  // Чистим только истёкшие продажи, в том числе отмеченные другим источником.
  // Заказы не трогаем: по ним человек уже общается с нами, там машина должна остаться.
  const favoritesCleared = dryRun || onlyUnverified ? 0 : await purgeExpiredSoldFavorites();
  if (favoritesCleared) console.log(`[favorites] ${favoritesCleared} saved cards removed: their listings are gone`);

  // Курсор: дописываем обойденные этой ночью марки. Круг замкнулся, только
  // когда в очереди не осталось НИ ОДНОЙ марки ни в одном фиде — раньше здесь
  // была ошибка: остаток считался по уже отфильтрованному списку, и круг
  // «замыкался» после первой же ночи, а хвост очереди не доходил никогда.
  const doneNow = new Set(cursor.brandsDone);
  const remainingBrands = allBrands.filter((item) => !doneNow.has(item.brand)).length;
  outOfShift = remainingBrands;
  const remainingListings = dryRun
    ? rows.filter((row) => !verifiedThisRun.has(row.id)).length
    : (await pool.query(`SELECT count(*)::int AS n FROM listings
        WHERE source='Che168' AND status IN ('active','skipped') AND ${PENDING_CYCLE_SQL} ${unverifiedSql}`,
      [cursor.startedAt])).rows[0].n;
  totals.addFailed = failedDiscoveries.size;
  const detailLayerUnavailable = compactDetailChecked > 0 && compactDetailConclusive + publicDetailConclusive === 0;
  const { complete: circleClosed, cursor: nextCursor } = finishRefreshCycle(cursor, {
    remainingListings, remainingBrands, stopped,
    unresolvedListings: unknown, failedNewListings: totals.addFailed,
    incompleteLists: detailLayerUnavailable || remainingBrands > 0 || totals.errors.some(item => item.incompleteLists), skippedChecks: detailSkipped,
  });
  await saveCursor(nextCursor);
  console.log(
    circleClosed
      ? `[order] круг №${cursor.round} замкнулся — следующая сессия начнёт круг №${nextCursor.round}`
      : `[order] в круге №${nextCursor.round} обойдено марок: ${nextCursor.brandsDone.length} (за эту сессию ${coveredBrands.size})`
  );

  const drops = stats.drops;
  const report = {
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date().toISOString(),
    minutes: Math.round((Date.now() - startedAt) / 6000) / 10,
    dryRun,
    shift,
    outOfShift,
    stoppedEarly: stopped && !budgetSpent,
    budgetSpent,
    sessionRotations,
    wallPauses,
    pace,
    concurrency,
    burstLimit,
    burstPauseMin,
    burstsDone,
    modelTopPages,
    beyondSlice,
    circleRound: cursor.round || 1,
    brandsCoveredThisRun: coveredBrands.size,
    brandsCoveredInCircle: nextCursor.brandsDone.length,
    circleClosed,
    skippedProblemListings: circleClosed ? remainingListings + totals.addFailed : 0,
    cycleStartedAt: cursor.startedAt,
    remainingListings,
    remainingBrands,
    checkedThisRun: verifiedThisRun.size,
    scope: onlyUnverified ? "only-unverified" : "catalog",
    verifyAllDetails,
    verificationVersion: CHE168_VERIFICATION_VERSION,
    activeBefore: rows.length,
    listPages,
    listPagesEmpty,
    sourceRequests,
    brandsWalked,
    seriesWalked,
    pricedByLists: seenPrices.size,
    discovered: discoveries.size,
    added: totals.added,
    addFailed: totals.addFailed,
    errors: totals.errors,
    remainingActive: (await pool.query("SELECT count(*)::int AS n FROM listings WHERE source='Che168' AND status='active'")).rows[0].n,
    discoveriesSkipped,
    prioritized: prioritized.size,
    rePriced: stats.rePriced,
    minorPriceChanges: stats.priceUpdates.filter(item => !item.significant).length,
    priceDrops: drops.length,
    priceRises: stats.rePriced - drops.length,
    estimateOnly: stats.estimateOnly,
    unchanged: stats.unchanged,
    detailChecked,
    compactDetailChecked,
    compactDetailConclusive,
    publicDetailChecked,
    publicDetailConclusive,
    detailLayerUnavailable,
    detailSkipped,
    sold: stats.sold,
    noAnswer: unknown,
    detailProblems: [...detailProblems.values()],
    favoritesCleared,
    biggestDrops: [...drops].sort((a, b) => (a.usd - a.oldUsd) - (b.usd - b.oldUsd)).slice(0, 10)
      .map(({ id, title, oldUsd, usd }) => ({ id, title, oldUsd, usd })),
  };
  await fs.mkdir(path.dirname(REPORT_PATH), { recursive: true });
  await fs.writeFile(REPORT_PATH, `${JSON.stringify({ ...report, priceUpdates: stats.priceUpdates.map(({ id, title, oldUsd, usd }) => ({ id, title, oldUsd, usd })) }, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
  // Only one result: a successful summary or detailed incomplete/error report.
  if (circleClosed) {
    if (!dryRun) await refreshAfterManualCatalog({ root: ROOT });
    await reportCircleDone(cursor.round || 1, {
      brands: doneNow.size,
      checked: verifiedThisRun.size,
      priced: totals.priced,
      rePriced: totals.rePriced,
      added: totals.added,
      sold: totals.sold,
      remaining: report.remainingActive,
      hours: Math.round((Date.now() - startedAt) / 360000) / 10,
      skippedProblems: report.skippedProblemListings,
    });
  } else if (!tgQuiet) {
    const unfinished = allBrands.filter((item) => !doneNow.has(item.brand)).map((item) => item.brand);
    const reason = totals.addFailed ? `Не удалось добавить новых карточек: ${totals.addFailed}` : `Остались непроверенные машины${stopped ? '; прогон остановлен или источник перестал отвечать' : ''}`;
    await sendTelegram(circleFailure('che', Error(reason), { report, cursor: nextCursor, elapsedMs: Date.now() - startedAt,
      logTail: unfinished.length ? `Незавершённые марки: ${unfinished.join(', ')}` : null, logPath: '/tmp/circle.log' }), { root: ROOT, log: console.log }).catch(() => {});
  } else {
    console.log("[tg] итог передаст планировщик либо включён тихий режим");
  }
}

try {
  await refresh();
} catch (error) {
  if (lockFailure) error = Object.assign(Error('Che168: потеряно соединение с базой, удерживавшее блокировку круга'),
    { code: 'CHE168_ROUND_LOCK_LOST', cause: lockFailure });
  process.exitCode = 1;
  // Persist failures as well, so the scheduler has current progress to report.
  await fs.mkdir(path.dirname(REPORT_PATH), { recursive: true });
  const failedReport = {
    ...latestSnapshotReport,
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date().toISOString(),
    minutes: Math.round((Date.now() - startedAt) / 6000) / 10,
    shift,
    entryDenied,
    note: entryDenied ? "источник не пустил: проверка «не робот» не пройдена" : error.message,
    verificationVersion: CHE168_VERIFICATION_VERSION,
    failureCode: error.code,
    diagnostic: error.diagnostic,
    compactDetailChecked,
    compactDetailConclusive,
    publicDetailChecked,
    publicDetailConclusive,
    detailProblems: [...detailProblems.values()],
    circleClosed: false,
    stoppedEarly: stopped && !budgetSpent,
    checkedThisRun: latestSnapshotReport?.checkedThisRun ?? verifiedThisRun.size,
    added: latestSnapshotReport?.added ?? runTotals.added, sold: latestSnapshotReport?.sold ?? soldTotal,
    errors: latestSnapshotReport?.errors ?? runTotals.errors,
  };
  await fs.writeFile(REPORT_PATH, `${JSON.stringify(failedReport, null, 2)}\n`);
  console.error(error.stack || error.message);
  if (!tgQuiet) await sendTelegram(circleFailure('che', error, { report: failedReport, cursor, elapsedMs: Date.now() - startedAt,
    logTail: error.stack, logPath: '/tmp/circle.log' }), { root: ROOT, log: console.log }).catch(() => {});
} finally {
  if (catalogChanged) await purgePageCache();
  if (browser) await browser.close().catch(() => {});
  await runLock.end();
  await pool.end();
}
