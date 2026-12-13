// Local PostgreSQL verification using an isolated schema in a rolled-back transaction.
import "../config/load-env.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pool } from "../server/db.mjs";
import { getAnalyticsUpdates, confirmHumanVisit, getAnalyticsDashboard, getAnalyticsTrend, getVisitsBenchmark, recordAnalyticsEvent } from "../server/analytics.mjs";

const client = await pool.connect();
let queued = Promise.resolve();
const db = { query:(sql, params) => {
  const result = queued.then(() => client.query(sql, params));
  queued = result.catch(() => {});
  return result;
} };
const now = Date.parse("2026-10-02T12:00:00Z");
let id = 0;
const add = async (visitor, at, path, event = "page_view", device = "desktop", human = true, properties = {}) => {
  id += 1;
  await client.query(`INSERT INTO analytics_events
    (id,event_id,visitor_id,session_id,event_name,path,listing_id,properties,created_at,human_action)
    VALUES ($1,$2,$3,$3,$4,$5,$6,$7,$8,$9)`,
    [id, `traffic-test-${id}`, visitor, event, path, event === "vehicle_view" ? "traffic-test-car" : null,
      JSON.stringify({ device, ...properties }), at, human]);
};
try {
  await client.query("BEGIN");
  await client.query(`CREATE SCHEMA analytics_traffic_test;
    SET LOCAL search_path = analytics_traffic_test, public;
    CREATE SEQUENCE event_id_sequence START 1000;
    CREATE TABLE analytics_events (LIKE public.analytics_events INCLUDING DEFAULTS INCLUDING INDEXES);
    ALTER TABLE analytics_events DROP COLUMN IF EXISTS excluded_single_car_visit,
      ALTER COLUMN id SET DEFAULT nextval('event_id_sequence');`);
  const directForeign = { entrySource:"direct", country:"US" };
  await add("historic-excluded", "2026-09-15T06:00:00Z", "/cars/old", "vehicle_view", "desktop", true, directForeign);
  await add("historic-excluded", "2026-09-15T06:00:01Z", "/cars/old", "page_view", "desktop", true, directForeign);
  await add("historic-excluded", "2026-09-16T06:01:00Z", "/catalog", "page_view", "desktop", false, directForeign);
  await add("historic-included", "2026-09-15T05:50:00Z", "/cars/keep", "page_view", "desktop", true, directForeign);
  await add("historic-included", "2026-09-15T06:01:00Z", "/contacts", "page_view", "desktop", true, directForeign);
  await add("historic-search", "2026-09-15T06:02:00Z", "/cars/keep?ysclid=search", "page_view", "desktop", true, directForeign);
  await client.query(`INSERT INTO analytics_events (event_id,visitor_id,session_id,event_name,path,properties)
    VALUES ('historic-open','historic-open','historic-open','page_view','/cars/open',
      '{"entrySource":"direct","device":"desktop","country":"US"}')`);
  await client.query(await readFile(new URL("../db/migrations/053_analytics_single_car_visits.sql", import.meta.url), "utf8"));
  const historic = await getAnalyticsDashboard("today", { db, now:Date.parse("2026-09-15T12:00:00Z") });
  assert.deepEqual(historic.visits.map((row) => [row.landingPath, row.pageViews]), [
    ["/cars/keep?ysclid=search", 1], ["/cars/keep", 2],
  ]);
  assert.equal(historic.summary.page_views, 3);
  assert.equal(historic.summary.vehicle_views, 0);
  const historicTrend = await getAnalyticsTrend("today", { db, now:Date.parse("2026-09-15T12:00:00Z") });
  assert.equal(historicTrend.daily[0].visits, 2);
  const nextDay = { db, now:Date.parse("2026-09-16T12:00:00Z") };
  assert.equal((await getAnalyticsDashboard("today", nextDay)).visits[0].returning, false);
  assert.equal((await getAnalyticsDashboard("today", { ...nextDay, activity:"actions" })).summary.visits, 0);
  assert.equal((await client.query("SELECT count(*)::int AS n FROM analytics_events WHERE excluded_single_car_visit")).rows[0].n, 3);
  await add("a", "2026-10-02T06:00:00Z", "/blog/ev-quota-2027?ysclid=1", "page_view", "mobile");
  await add("a", "2026-10-02T06:05:00Z", "/catalog");
  await add("a", "2026-10-02T06:10:00Z", "/cars/1", "vehicle_view");
  await add("a", "2026-10-02T06:50:00Z", "/catalog", "page_view", "desktop", false);
  await add("a", "2026-10-02T06:55:00Z", "/cars/2", "vehicle_view", "desktop", false);
  await add("a", "2026-10-02T06:56:00Z", "/cars/2", "availability_click");
  await add("a", "2026-10-02T06:57:00Z", "/cars/2", "availability_click");
  await add("b", "2026-10-02T06:03:00Z", "/blog/ev-quota-end");
  await add("b", "2026-10-02T06:20:00Z", "/contacts", "contact_phone_reveal");
  await add("c", "2026-10-02T07:00:00Z", "/catalog", "page_view", "mobile");
  await add("c", "2026-10-02T07:04:00Z", "/blog/ev-quota-extra-2026", "page_view", "mobile");
  await add("c", "2026-10-02T07:05:00Z", "/cars/3", "page_view", "mobile");
  await add("c", "2026-10-02T07:05:01Z", "/cars/3", "vehicle_view", "mobile");
  await add("c", "2026-10-02T07:06:00Z", "/", "search_query", "mobile", true, { query:"target", found:10 });
  await add("c", "2026-10-02T07:07:00Z", "/contacts", "contact_phone_reveal", "mobile");
  await add("d", "2026-10-02T08:00:00Z", "/blog/ev-quota-extra-2026");
  await add("d", "2026-10-02T08:08:00Z", "/", "search_query", "desktop", true, { query:"quota", found:10 });
  // Minsk midnight starts a new visit even when less than half an hour passed.
  await add("g", "2026-10-01T20:55:00Z", "/EV-QUOTA/?foo=1");
  await add("g", "2026-10-01T21:05:00Z", "/catalog");
  await add("g", "2026-10-01T21:06:00Z", "/cars/4", "vehicle_view");
  // A human signal in an excluded visit still confirms this visitor globally.
  await add("live", "2026-10-01T06:00:00Z", "/ev-quota");
  await add("live", "2026-10-02T08:30:00Z", "/catalog", "page_view", "desktop", false);
  await add("live", "2026-10-02T08:31:00Z", "/cars/5", "vehicle_view", "desktop", false);
  await add("robot", "2026-10-02T09:00:00Z", "/catalog", "page_view", "desktop", false);
  // Landing before the rolling period must classify its continuation after it.
  await add("boundary", "2026-09-25T11:50:00Z", "/blog/ev-quota-2027");
  await add("boundary", "2026-09-25T12:05:00Z", "/cars/6", "vehicle_view");
  await add("benchmark", "2026-10-01T06:00:00Z", "/catalog");

  const options = { db, now, activity:"actions", traffic:"without-quota" };
  const filtered = await getAnalyticsDashboard("today", options);
  const all = await getAnalyticsDashboard("today", { db, now, activity:"actions" });
  assert.equal(filtered.summary.visits, 4);
  assert.equal(filtered.summary.vehicle_views, 4);
  assert.equal(filtered.summary.page_views, 6, "включены каталог, статья и страница авто без двойного счёта vehicle_view");
  assert.equal(filtered.summary.contact_phone_views, 1);
  assert.equal(filtered.summary.availability_modal_opens, 1);
  assert.equal(filtered.summary.availability_modal_open_events, 2);
  assert.deepEqual(filtered.searches.map((row) => row.query), ["target"]);
  assert.equal(filtered.visits.length, 4);
  assert.ok(filtered.visits.every((row) => row.landingPath === "/catalog"));
  assert.equal(all.summary.visits, 7);
  assert.equal(all.summary.vehicle_views, 5);
  assert.equal(filtered.summary.lead_submissions, all.summary.lead_submissions);

  const trend = await getAnalyticsTrend("7", options);
  const today = trend.daily.find((row) => row.day === "2026-10-02");
  assert.equal(today.visits, filtered.summary.visits);
  assert.equal(today.views, filtered.summary.page_views);
  assert.equal(today.visitors, filtered.summary.visitors);
  assert.ok(!trend.daily.some((row) => row.day === "2026-09-25"), "продолжение квотного захода до начала периода не становится целевым");
  const desktop = await getAnalyticsDashboard("today", { ...options, device:"desktop" });
  assert.equal(desktop.summary.vehicle_views, 3, "фильтр устройства не меняет страницу входа");
  const benchmark = await getVisitsBenchmark("today", options);
  assert.equal(benchmark.visits_previous, 1);

  // Независимый рекламный срез: метки остаются только у первого шага.
  const rsya = "/catalog?utm_source=yandex&utm_medium=cpc&utm_source_type=context";
  await add("rsya-1", "2026-10-02T06:00:00Z", rsya, "page_view", "mobile");
  await add("rsya-1", "2026-10-02T06:05:00Z", "/cars/rsya", "vehicle_view");
  await add("rsya-1", "2026-10-02T06:06:00Z", "/cars/rsya", "availability_click");
  // Новый заход через 30 минут уже органический.
  await add("rsya-1", "2026-10-02T06:50:00Z", "/catalog");
  await add("rsya-quota", "2026-10-02T07:00:00Z", "/ev-quota?utm_source=rsya", "page_view", "mobile", false);
  await add("rsya-quota", "2026-10-02T07:05:00Z", "/cars/quota", "vehicle_view");
  await add("rsya-long", "2026-10-02T08:00:00Z", "/catalog?utm_campaign=" + "x".repeat(370), "page_view", "desktop", true, { acquisition:"rsya" });
  await add("organic-yandex", "2026-10-02T08:30:00Z", "/catalog?ysclid=123");
  await add("paid-search", "2026-10-02T09:00:00Z", "/catalog?yclid=123&utm_source_type=search");
  await add("paid-unmarked-network", "2026-10-02T09:10:00Z", "/?yclid=456");
  await add("paid-google", "2026-10-02T09:20:00Z", "/catalog?gclid=789");
  await add("rsya-midnight", "2026-10-01T20:55:00Z", rsya);
  await add("rsya-midnight", "2026-10-01T21:05:00Z", "/catalog");
  await add("rsya-benchmark", "2026-10-01T06:00:00Z", rsya);
  await add("rsya-boundary", "2026-09-25T11:50:00Z", rsya);
  await add("rsya-boundary", "2026-09-25T12:04:59Z", "/cars/rsya-boundary");
  await add("rsya-boundary", "2026-09-25T12:05:00Z", "/cars/rsya-boundary", "vehicle_view");
  const adOptions = { db, now, activity:"actions", acquisition:"paid" };
  const ads = await getAnalyticsDashboard("today", adOptions);
  assert.equal(ads.summary.visits, 6);
  assert.equal(ads.summary.vehicle_views, 2);
  assert.equal(ads.summary.availability_modal_opens, 1);
  assert.equal(ads.visits.length, 6);
  const adsWithoutQuota = await getAnalyticsDashboard("today", { ...adOptions, traffic:"without-quota" });
  assert.equal(adsWithoutQuota.summary.visits, 5);
  assert.equal(adsWithoutQuota.summary.vehicle_views, 1);
  const desktopAds = await getAnalyticsDashboard("today", { ...adOptions, device:"desktop" });
  assert.equal(desktopAds.summary.vehicle_views, 2, "мобильная страница входа не теряет категорию у действий с компьютера");
  assert.ok(ads.visits.every(visit => visit.acquisition === "paid"));
  assert.ok(desktopAds.visits.every(visit => visit.acquisition === "paid"));
  assert.ok(ads.visits.some(visit => visit.landingPath.includes("x".repeat(370)) && visit.acquisition === "paid"), "сохранённая рекламная категория переживает обрезанную метку");
  const allDesktop = await getAnalyticsDashboard("today", { db, now, activity:"actions", device:"desktop" });
  assert.equal(allDesktop.visits.filter(visit => visit.acquisition === "paid").length, desktopAds.visits.length, "рекламный сегмент полного списка совпадает с платным срезом после фильтра устройства");
  const allRolling = await getAnalyticsDashboard("7", { db, now, activity:"actions" });
  assert.ok(allRolling.visits.some(visit => visit.landingPath === "/cars/rsya-boundary" && visit.acquisition === "paid"), "начало рекламного захода найдено до границы периода");
  const organic = await getAnalyticsDashboard("today", { db, now, activity:"actions", acquisition:"organic" });
  assert.ok(organic.visits.some((row) => row.landingPath.includes("ysclid")));
  assert.ok(organic.visits.every((row) => !/yclid|utm_source=rsya|utm_source_type=context/.test(row.landingPath)));
  const allWithAds = await getAnalyticsDashboard("today", { db, now, activity:"actions" });
  assert.ok(ads.visits.some((row) => row.landingPath.includes('yclid=123&utm_source_type=search')), "поисковая реклама входит в платные переходы");
  assert.ok(ads.visits.some((row) => row.landingPath === '/?yclid=456'), "Директ без метки сети входит в платные переходы");
  assert.ok(ads.visits.some((row) => row.landingPath.includes('gclid=789')), "другая распознанная реклама входит в платные переходы");
  assert.equal(allWithAds.summary.visits, organic.summary.visits + ads.summary.visits, "все заходы разделены на бесплатные и платные");
  const legacy = await getAnalyticsDashboard('today', { db, now, activity:"actions", acquisition:'rsya' });
  assert.equal(legacy.acquisition, 'paid');
  assert.equal(legacy.summary.visits, ads.summary.visits);
  assert.equal(ads.summary.lead_submissions, allWithAds.summary.lead_submissions);
  const adTrend = await getAnalyticsTrend("7", adOptions);
  assert.equal(adTrend.daily.find((row) => row.day === "2026-10-02").visits, ads.summary.visits);
  assert.equal(adTrend.daily.find((row) => row.day === "2026-10-02").views, ads.summary.page_views);
  assert.equal(adTrend.daily.find((row) => row.day === "2026-09-25").views, 1, "источник входа найден до границы скользящего периода");
  const adBenchmark = await getVisitsBenchmark("today", adOptions);
  assert.equal(adBenchmark.visits_previous, 1);
  // Два платных посетителя без действий: один только читал, другой
  // открыл авто. Признак dwell/human не заменяет подтверждённое действие.
  await add("paid-reader", "2026-10-02T10:00:00Z", "/catalog?yclid=reader", "page_view", "mobile", false);
  await client.query("UPDATE analytics_events SET human=true WHERE visitor_id='paid-reader'");
  await add("paid-reader", "2026-10-02T10:05:00Z", "/cars/reader", "vehicle_view", "mobile", false);
  await add("paid-no-action-quota", "2026-10-02T10:10:00Z", "/ev-quota?yclid=quota-reader", "page_view", "desktop", false);
  await add("paid-no-action-quota", "2026-10-01T10:10:00Z", "/catalog?yclid=yesterday-reader", "page_view", "desktop", false);
  // Служебный просмотр не подтверждает активность публичного посетителя.
  await add("paid-reader", "2026-10-02T10:06:00Z", "/analytics", "page_view", "mobile", true);
  const recordedAds = await getAnalyticsDashboard("today", { db, now, acquisition:"paid" });
  const actionAds = await getAnalyticsDashboard("today", adOptions);
  assert.equal(recordedAds.activity, "all");
  assert.equal(actionAds.activity, "actions");
  assert.equal(recordedAds.summary.visits, ads.summary.visits + 2);
  assert.equal(actionAds.summary.visits, ads.summary.visits);
  assert.equal(recordedAds.summary.vehicle_views, ads.summary.vehicle_views + 1);
  assert.equal(recordedAds.summary.lead_submissions, actionAds.summary.lead_submissions);
  const recordedFiltered = await getAnalyticsDashboard("today", { db, now, acquisition:"paid", traffic:"without-quota" });
  assert.equal(recordedFiltered.summary.visits, adsWithoutQuota.summary.visits + 1);
  const mobileRecorded = await getAnalyticsDashboard("today", { db, now, acquisition:"paid", device:"mobile" });
  const mobileAction = await getAnalyticsDashboard("today", { ...adOptions, device:"mobile" });
  assert.equal(mobileRecorded.summary.visits, mobileAction.summary.visits + 1);
  const recordedAll = await getAnalyticsDashboard("today", { db, now });
  const recordedFree = await getAnalyticsDashboard("today", { db, now, acquisition:"organic" });
  assert.equal(recordedAll.summary.visits, recordedAds.summary.visits + recordedFree.summary.visits);
  const recordedTrend = await getAnalyticsTrend("7", { db, now, acquisition:"paid" });
  assert.equal(recordedTrend.activity, "all");
  assert.equal(recordedTrend.daily.find((row) => row.day === "2026-10-02").visits, recordedAds.summary.visits);
  assert.equal(recordedTrend.daily.find((row) => row.day === "2026-10-02").views, recordedAds.summary.page_views);
  const recordedBenchmark = await getVisitsBenchmark("today", { db, now, acquisition:"paid" });
  assert.equal(recordedBenchmark.visits_previous, adBenchmark.visits_previous + 1);
  assert.equal(recordedAds.summary.visits_previous, recordedBenchmark.visits_previous);
  const actionTrend = await getAnalyticsTrend("7", adOptions);
  assert.equal(actionTrend.daily.find((row) => row.day === "2026-10-02").visits, actionAds.summary.visits);

  // Подсказки поисковиков: считаем начала заходов, а не повторные события;
  // текущий час — строгая граница, одна для обоих источников и всех фильтров.
  await add("source-time-ysclid", "2026-09-30T06:00:00Z", "/catalog?ysclid=test");
  await add("source-time-ysclid", "2026-09-30T06:05:00Z", "/cars/test", "page_view", "desktop", true, { entrySource:"www.google.com" });
  await add("source-time-yandex", "2026-09-30T11:59:59Z", "/catalog", "page_view", "desktop", true, { entrySource:"www.yandex.by" });
  await add("source-time-yandex", "2026-09-30T12:05:00Z", "/catalog?ysclid=repeat");
  await add("source-time-yandex-boundary", "2026-09-30T12:00:00Z", "/catalog?ysclid=boundary");
  await add("source-time-yandex-late", "2026-09-30T13:00:00Z", "/catalog?ysclid=late");
  await add("source-time-yandex-quota", "2026-09-30T10:00:00Z", "/ev-quota?ysclid=quota");
  await add("source-time-google", "2026-09-30T06:00:00Z", "/catalog", "page_view", "desktop", true, { entrySource:"www.google.com" });
  await add("source-time-google", "2026-09-30T06:05:00Z", "/catalog", "page_view", "desktop", true, { entrySource:"www.google.com" });
  await add("source-time-google-boundary", "2026-09-30T12:00:00Z", "/catalog", "page_view", "desktop", true, { entrySource:"www.google.com" });
  await add("source-time-google-late", "2026-09-30T13:00:00Z", "/catalog", "page_view", "desktop", true, { entrySource:"www.google.com" });
  await add("source-time-google-mobile", "2026-09-30T07:00:00Z", "/catalog", "page_view", "mobile", false, { entrySource:"www.google.com" });
  const sourceTime = (await getAnalyticsTrend("7", { db, now })).daily.find((row) => row.day === "2026-09-30");
  assert.deepEqual([sourceTime.yandex, sourceTime.yandex_to_now, sourceTime.google, sourceTime.google_to_now], [5, 3, 4, 2]);
  const filteredSourceTime = (await getAnalyticsTrend("7", { ...options, device:"desktop", acquisition:"organic" })).daily.find((row) => row.day === "2026-09-30");
  assert.deepEqual([filteredSourceTime.yandex, filteredSourceTime.yandex_to_now, filteredSourceTime.google, filteredSourceTime.google_to_now], [4, 2, 3, 1]);
  const desktopHeaders = { "sec-ch-ua-mobile":"?0" };
  const record = (visitorId, eventId, path, { country = "US", eventName = "page_view", entrySource = "direct", mobile = false } = {}) =>
    recordAnalyticsEvent({ visitorId, sessionId:visitorId, eventId, path, eventName, properties:{ entrySource } },
      { db, country, headers:mobile ? { "sec-ch-ua-mobile":"?1" } : desktopHeaders });
  const eventsFor = async (visitorId) => (await client.query(
    "SELECT event_id, excluded_single_car_visit, human_action FROM analytics_events WHERE visitor_id=$1 ORDER BY created_at,id",
    [visitorId],
  )).rows;

  assert.equal((await record("historic-open", "historic-second", "/contacts")).recorded, true);
  assert.deepEqual((await eventsFor("historic-open")).map((row) => [row.event_id, row.excluded_single_car_visit]), [
    ["historic-open", false], ["historic-second", false],
  ]);

  assert.equal((await record("single", "single-page", "/cars/one")).recorded, false);
  assert.equal((await record("single", "single-double", "/cars/one")).recorded, false);
  assert.equal((await record("single", "single-car", "/cars/one", { eventName:"vehicle_view" })).recorded, false);
  assert.equal((await confirmHumanVisit({ visitorId:"single", sessionId:"single", action:true }, { db })).confirmed, 2);
  assert.deepEqual(await eventsFor("single"), []);

  assert.equal((await record("continues", "continues-car", "/cars/two", { eventName:"vehicle_view" })).recorded, false);
  assert.equal((await record("continues", "continues-first", "/cars/two")).recorded, false);
  await confirmHumanVisit({ visitorId:"continues", sessionId:"continues", action:true }, { db });
  assert.equal((await record("continues", "continues-second", "/catalog", { entrySource:"internal" })).recorded, true);
  assert.deepEqual((await eventsFor("continues")).map((row) => [row.event_id, row.human_action]), [
    ["continues-car", true], ["continues-first", true], ["continues-second", false],
  ]);
  assert.equal((await record("continues", "continues-first", "/cars/two")).recorded, false);

  for (const [visitor, path, settings] of [
    ["cis", "/cars/a", { country:"BY" }],
    ["unknown", "/cars/b", { country:"" }],
    ["other", "/cars/c", { country:"other" }],
    ["mobile", "/cars/d", { mobile:true }],
    ["search", "/cars/e", { entrySource:"google.com" }],
    ["paid", "/cars/f?yclid=ad", {}],
    ["catalog", "/catalog/toyota", {}],
  ]) {
    assert.equal((await record(visitor, visitor, path, settings)).recorded, true, visitor);
  }
  assert.equal((await record("catalog", "in-visit-car", "/cars/catalog-landing")).recorded, true);

  assert.equal((await record("orphan", "orphan-car", "/cars/late", { eventName:"vehicle_view" })).recorded, false);
  assert.equal((await record("break", "break-first", "/cars/break")).recorded, false);
  await client.query("UPDATE analytics_pending_events SET created_at = clock_timestamp() - interval '31 minutes'");
  assert.equal((await record("break", "break-new", "/catalog")).recorded, true);
  assert.deepEqual((await eventsFor("break")).map((row) => row.event_id), ["break-new"]);
  await client.query("SELECT analytics_expire_pending_visits()");
  assert.deepEqual(await eventsFor("single"), []);
  assert.deepEqual((await eventsFor("orphan")).map((row) => row.event_id), ["orphan-car"]);
  assert.equal((await client.query("SELECT count(*)::int AS n FROM analytics_pending_events")).rows[0].n, 0);
  assert.equal((await client.query(`SELECT analytics_visit_cutoff('2026-10-02 00:05:00+03') =
    '2026-10-02 00:00:00+03'::timestamptz AS midnight`)).rows[0].midnight, true);
  // A process still running the previous release uses INSERT ... SELECT.
  await client.query(`INSERT INTO analytics_events (event_id, visitor_id, session_id, event_name, path, properties)
    SELECT 'previous-release', 'previous-release', 'previous-release', 'page_view', '/cars/legacy',
      '{"entrySource":"direct","device":"desktop","country":"US"}'::jsonb
    ON CONFLICT (event_id) DO NOTHING`);
  assert.deepEqual(await eventsFor("previous-release"), []);
  assert.equal((await client.query("SELECT count(*)::int AS n FROM analytics_pending_events")).rows[0].n, 1);
  await client.query("SELECT analytics_reset_events()");
  assert.equal((await client.query("SELECT count(*)::int AS n FROM analytics_pending_events")).rows[0].n, 0);
  assert.equal((await client.query("SELECT count(*)::int AS n FROM analytics_events")).rows[0].n, 0);
  // Только одинокие входы из массовой серии. События с действием и без
  // него проверяем вместе до фильтрации, даже на границе суток и среза.
  const waveNow = Date.parse("2026-12-13T11:54:00Z");
  const waveOptions = { db, now:waveNow };
  const waveOrganic = { ...waveOptions, traffic:"without-quota", acquisition:"organic", activity:"actions" };
  const wavePath = (i) => `/catalog/brand-${i}?body=suv&body=sedan&body=coupe`;
  const arrival = (i, overrides = {}) => {
    const { at = "2026-12-13T09:00:00Z", path = wavePath(i), device = "desktop", action = true,
      visitor = "wave-" + i, ...props } = overrides;
    return add(visitor, at, path, "page_view", device, action, { entrySource:"direct", platform:"windows", country:"US", ...props });
  };
  await arrival("yesterday", { at:"2026-12-12T20:59:59Z", country:"FR" });
  for (let i=0; i<9; i++) await arrival(i, { country:i % 2 ? "CA" : "US", action:i !== 0 });
  assert.equal((await getAnalyticsDashboard("today", waveOptions)).summary.visits, 9);
  await arrival(9);
  assert.equal((await getAnalyticsDashboard("today", waveOptions)).summary.visits, 10, "двух стран недостаточно");
  await arrival(10, { country:"FR", at:"2026-12-12T21:00:01Z" });
  for (const opts of [waveOptions, waveOrganic]) {
    const dashboard = await getAnalyticsDashboard("today", opts);
    assert.equal(dashboard.summary.visits, 0);
    assert.equal(dashboard.summary.page_views, 0);
    assert.deepEqual(dashboard.visits, []);
    assert.deepEqual(dashboard.catalogPages, []);
    assert.equal((await getVisitsBenchmark("today", opts)).visits_previous, 0);
  }
  assert.equal((await getAnalyticsDashboard("yesterday", waveOrganic)).summary.visits, 1);
  // Сохранённые отметки только в изолированной схеме теста.
  await client.query("CREATE TABLE analytics_seen(section text primary key, seen_at timestamptz)");
  await client.query("INSERT INTO analytics_seen VALUES ('overview','2026-12-13 08:00Z'),('vehicles','2026-12-13 08:00Z')");
  const savedQuery = pool.query;
  try {
    pool.query = db.query;
    for (const filters of [{}, { traffic:"without-quota", acquisition:"organic", activity:"actions" }]) {
      const unread = await getAnalyticsUpdates(filters, { now:waveNow });
      assert.deepEqual([unread.overview, unread.page_views, unread.vehicles], [0,0,0]);
    }
  } finally { pool.query = savedQuery; }
  const ordinary = [
    { device:"mobile" }, { platform:"macos" }, { country:"other" }, { acquisition:"paid" },
    { entrySource:"google.com" }, { entrySource:"internal" },
    { path:wavePath("ad") + "&yclid=123" }, { path:wavePath("search") + "&ysclid=1" },
    { path:wavePath("shared") }, { path:wavePath("shared") },
    { path:"/catalog/brand?body=suv&body=sedan" }, { path:"/catalog/brand?body=suv&body=suv&page=2" },
    { path:"/catalog/brand/model?body=suv&body=sedan&type=hybrid" },
  ];
  for (const [i, props] of ordinary.entries()) await arrival("ordinary-" + i, props);
  assert.equal((await getAnalyticsDashboard("today", waveOptions)).summary.visits, ordinary.length);
  assert.equal((await getAnalyticsDashboard("today", { ...waveOrganic, acquisition:"paid" })).summary.visits, 2);
  await add("wave-1", "2026-12-13T09:01:00Z", "/contacts", "page_view", "mobile", false);
  const resumed = await getAnalyticsDashboard("today", waveOrganic);
  assert.equal(resumed.visits.find(row => row.landingPath === wavePath(1)).pageViews, 2);
  assert.equal(resumed.summary.visits, ordinary.length - 2 + 1);
  const waveTrend = await getAnalyticsTrend("today", waveOrganic);
  assert.equal(waveTrend.daily[0].visits, resumed.summary.visits);
  assert.equal(waveTrend.daily[0].views, resumed.summary.page_views);
  assert.equal((await client.query("SELECT count(*)::int AS n FROM analytics_events")).rows[0].n, 13 + ordinary.length);
  console.log("Catalog automation verified: day and wave boundaries, actions, attribution, shared links, continuation, trends, unread counts and intact raw events.");
  console.log("Single-card filter verified: historical visits, pending storage, second view, deduplication, confirmation, expiry, and unaffected traffic.");
  console.log("Source same-time comparison verified: visit starts, Yandex click IDs/referrers, Google referrers, exact Minsk time boundary and traffic/device/activity/acquisition filters.");
  console.log("Activity filter verified: all recorded visits, strict action mode, dwell-only readers, public action scope, complete visits, source/quota/device combinations, graph, benchmark and independent saved leads.");
  console.log("Landing filter verified: all quota articles, complete visits, return visits, midnight, rolling-period boundary, devices, graph, benchmark, search and contacts.");
  console.log("Paid/free filter verified: RSYA and search advertising, yclid alone, Google ads, all = paid + free, legacy saved filter, untagged continuation, quota/device combination, long landing URL, midnight, rolling boundary, graph and benchmark.");
} finally {
  await client.query("ROLLBACK");
  client.release();
  await pool.end();
}
