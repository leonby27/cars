import {cachedGuaziImage} from './guazi-image-cache.mjs';
import {originBusyHeaders, originCapacity} from './origin-capacity.mjs';
import {imageUrl} from '../scripts/lib/guazi-pilot-data.mjs';
import {allowedGuaziPhotoQuery} from '../src/photo-source.js';
import {catalogSources,setCatalogSource,sameOriginSettingRequest} from './catalog-sources.mjs';
import {clearCatalogCaches} from './repository.mjs';
import {clearPriceRatingCache} from './price-rating.mjs';
import {clearMarketComparisonCache} from './market-compare-data.mjs';
import { getSearchTraffic } from './search-traffic.mjs';
import { Readable } from "node:stream";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { isDatabaseUnavailable, pool } from "./db.mjs";
import { authenticateAccount, clearSessionCookie, createAccount, createSession, deleteAccount, deleteSession, getSessionAccount, getSessionUser, listAccountFavorites, normalizePhone, normalizeProfile, sessionCookie, setAccountFavorite, updateAccountProfile } from "./auth.mjs";
import { brandCatalogGuide, brandStock, createOrderDraft, getCar, getCatalogMeta, getModelFacts, listCars, modelPriceStats, modelPriceStatsForQuota, modelSummary, soldListingVisible } from "./repository.mjs";
import { marketComparison } from "./market-compare-data.mjs";
import { selectMarketComparison } from "../src/market-compare.js";
import { priceRating } from "./price-rating.mjs";
import { publicCarWithoutReport, reportGroupsForCar } from "./report-access.mjs";
import { claimGuestAvailabilityLeads, createCustomerOrder, deleteCustomerOrder, listCustomerOrders, updateCustomerOrder } from "./orders.mjs";
import { createCustomerSearch, deleteCustomerSearch, listCustomerSearches, normalizeSearchFilters } from "./searches.mjs";
import { analyticsCookie, clearAnalyticsCookie, confirmHumanVisit, createAnalyticsToken, deleteAnalyticsLead, deviceKindFromHeaders, devicePlatformFromHeaders, fromAnalyticsPage, fromOwnPage, getAnalyticsDashboard, getAnalyticsLeads, getAnalyticsTrend, getAnalyticsUpdates, hasAnalyticsSession, hasRecentSiteRequest, isBotAgent, isDatacenterAddress, noteSiteRequest, recordAnalyticsEvent, resetAnalyticsData, verifyAnalyticsPassword, visitorCountry } from "./analytics.mjs";
import { getAnalyticsPlan } from "./analytics-plan.mjs";
import { getAnalyticsLeadSources } from "./analytics.mjs";
import { normalizeLeadAttribution } from "../src/lead-attribution.js";
import { assignPartnerLead, authenticatePartner, createPartnerRegistrationRequest, createPartnerSession, deletePartnerSession, markPartnerRegistrationsSeen, normalizePartnerLogin, partnerAccountSettings, partnerCookie, partnerDashboard, partnerDirectory, provisionPartner, sessionPartner, updatePartnerRequest } from "./partners.mjs";
import { checkRateLimit, clientAddress } from "./rate-limit.mjs";
import { normalizeNewsletterEmail, subscribeToNewsletter, validNewsletterEmail } from "./newsletter.mjs";

// Ограничение размера: через прокси идёт фотография объявления, а не файл в сотни
// мегабайт. Без предела чужой сервер мог бы гнать поток через нашу функцию.
const maxImageBytes = 12 * 1024 * 1024;
const allowedImageSource = (source) => { try { imageUrl(source.href); return true; } catch { return false; } };

// Перенаправления проходим сами, проверяя каждый следующий адрес по тому же списку.
// С автоматическим `redirect: "follow"` разрешённый сервер источника мог перебросить
// наш запрос куда угодно — включая внутренние адреса, недоступные снаружи.
async function fetchAllowedImage(source) {
  let current = source;
  for (let hop = 0; hop < 3; hop += 1) {
    const response = await fetch(current, {
      redirect:"manual",
      headers:{ accept:"image/avif,image/webp,image/apng,image/*,*/*;q=0.8", "user-agent":"abcars.by-image-proxy/1.0" },
    });
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      let next;
      try { next = new URL(location, current); } catch { return { error:"image_unavailable", status:502 }; }
      if (!allowedImageSource(next)) return { error:"image_host_not_allowed", status:403 };
      current = next;
      continue;
    }
    const contentType = response.headers.get("content-type") || "";
    if (!response.ok || !contentType.startsWith("image/") || !response.body) return { error:"image_unavailable", status:502 };
    return { response, contentType };
  }
  return { error:"image_unavailable", status:502 };
}
const gzipAsync = promisify(gzip);
// Catalog payloads are a few hundred KB of highly repetitive JSON, so gzip cuts them ~7x.
// Below this size the header overhead outweighs the saving.
const compressFromBytes = 1024;
// Vercel's edge compresses on its own and may not expose the request here; skipping
// compression in that case only costs the local API server, never correctness.
const acceptsGzip = (response) => /\bgzip\b/.test(String(response.req?.headers?.["accept-encoding"] || ""));

// Каталог меняется только когда запускают импорт, поэтому одинаковые ответы незачем
// собирать заново для каждого посетителя. `s-maxage` разрешает хранить ответ сети
// Vercel (не браузеру: `max-age=0` оставляет за посетителем свежую проверку), а
// `stale-while-revalidate` отдаёт последний ответ, пока в фоне готовится новый —
// именно на этом окне пропадают полуторасекундные ответы «просыпающейся» функции.
// Помечаем так только чтение каталога: у него нет ничего личного и он не зависит от
// сессии, поэтому общий на всех кэш безопасен.
// 28.08.2026 окно продлено с 300/600 до 900/86400. Замер на боевом сервере: на прогретом
// кэше все запросы главной укладываются в 0,24 с, мимо кэша те же — около 4 с. Прежнее
// окно жило пятнадцать минут, и на молодом сайте с редкими заходами запись успевала
// пропасть между посетителями: холодный ответ доставался не одному из тысячи, а многим.
// Сутки `stale-while-revalidate` значат не «показываем вчерашнее», а «не заставляем
// человека ждать»: посетитель мгновенно получает прошлый ответ, а свежий готовится
// в фоне и достаётся уже следующему. Плюс прогрев после выкладки — scripts/warm-api.mjs.
const catalogCache = { "cache-control":"public, max-age=0, s-maxage=900, stale-while-revalidate=86400" };
// У проданной карточки есть точная граница жизни в 60 дней. Не разрешаем сети
// держать её вчерашней ещё сутки после этой границы; пять минут сглаживают повторные
// открытия и оставляют удаление практически точным.
const soldListingCache = { "cache-control":"public, max-age=0, s-maxage=300" };
// Остальные справочные ответы меняются редко и выдерживают часовой кэш.
const metaCache = { "cache-control":"public, max-age=0, s-maxage=3600, stale-while-revalidate=86400" };
// Справочник фильтров считают по всему каталогу, но во время импорта он меняется
// постоянно: часовой кэш оставлял старые марки и модели при свежей выдаче.
const catalogMetaCache = { "cache-control":"public, max-age=0, s-maxage=30" };
// Каталожная HTML-страница содержит встроенные счётчики и список моделей. Если
// оставить ей суточный stale-кэш SEO-страниц, первый экран снова покажет снимок
// начала импорта, даже когда /api/catalog/meta уже обновился.
const catalogPageCache = { "cache-control":"public, max-age=0, s-maxage=30" };
// Страницу машины собирает робот десятками тысяч раз. Без общего кэша каждый его заход —
// это запрос к базе; с ним сеть Vercel десять минут отдаёт готовый ответ, а сутки после
// этого показывает прежний, пока в фоне готовится новый.
const seoPageCache = { "cache-control":"public, max-age=0, s-maxage=600, stale-while-revalidate=86400" };

// Каталог нужен только собственным страницам, поэтому разрешения на сторонние
// запросы больше нет: с `access-control-allow-origin: *` любой чужой сайт мог
// выкачивать каталог из браузера своих посетителей. В дев-режиме vite проксирует
// `/api` на этот же адрес, так что запросы приложения остаются свойственными.
// Понадобится отдать каталог партнёру или мобильному приложению — разрешение
// возвращают точечно, конкретному адресу, а не всем.
const json = async (response, status, payload, headers = {}) => {
  const responseHeaders = { "content-type":"application/json; charset=utf-8", "cache-control":"no-store", ...headers };
  if (status === 204) {
    response.writeHead(status, responseHeaders);
    return response.end();
  }
  let body = Buffer.from(JSON.stringify(payload), "utf8");
  if (body.length >= compressFromBytes && acceptsGzip(response)) {
    body = await gzipAsync(body);
    responseHeaders["content-encoding"] = "gzip";
    responseHeaders.vary = responseHeaders.vary ? `${responseHeaders.vary}, accept-encoding` : "accept-encoding";
  }
  response.writeHead(status, { ...responseHeaders, "content-length":String(body.length) });
  return response.end(body);
};
// Страницы для поисковика отдаются HTML, а не JSON: то же сжатие, но свой тип и свой кэш.
const html = async (response, status, markup, headers = {}) => {
  const responseHeaders = { "content-type":"text/html; charset=utf-8", "cache-control":"no-store", ...headers };
  let body = Buffer.from(markup, "utf8");
  if (body.length >= compressFromBytes && acceptsGzip(response)) {
    body = await gzipAsync(body);
    responseHeaders["content-encoding"] = "gzip";
    responseHeaders.vary = responseHeaders.vary ? `${responseHeaders.vary}, accept-encoding` : "accept-encoding";
  }
  response.writeHead(status, { ...responseHeaders, "content-length":String(body.length) });
  return response.end(body);
};

const readJson = async (request) => {
  if (request.body !== undefined) {
    if (request.body === null || request.body === "") return {};
    if (Buffer.isBuffer(request.body)) return JSON.parse(request.body.toString("utf8") || "{}");
    if (typeof request.body === "string") return JSON.parse(request.body || "{}");
    if (typeof request.body === "object") return request.body;
  }
  const chunks=[]; let size=0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 65_536) throw new Error("request_too_large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
};

// Один ответ на все превышения: сколько именно попыток осталось, снаружи знать незачем.
// Перенос гостевых заявок в кабинет — удобство, а не условие входа: если он сорвётся,
// человек всё равно входит, а заявка остаётся в «Заявках» как была.
const claimGuestLeads = async (user) => {
  try {
    await claimGuestAvailabilityLeads(user.id, user.phone);
  } catch (error) {
    console.error("guest lead claim failed", error);
  }
};

const tooManyRequests = (response, retryAfter) =>
  json(response, 429, { error:"too_many_requests" }, { "retry-after":String(retryAfter) });

// Свои заходы в статистику не идут. Служебный аккаунт узнаём по входу в кабинет:
// сбой запроса к базе считаем «не свой» — потерять чужое событие хуже, чем записать своё.
const isStaffVisit = async (request) => {
  try { return Boolean((await getSessionAccount(request))?.staff); } catch { return false; }
};

const catalogCapacity = originCapacity(3, 12, 2200);
const collectionCapacity = originCapacity(2, 8, 250);
const editorialCapacity = originCapacity(2, 8, 350);
const catalogReadPath = /^\/api\/(?:cars(?:\/[^/]+)?|pages\/(?:catalog|car|model)|model-catalog|model-facts|catalog\/meta|brand-guide|market\/compare)$/;

function readCapacity(method, url) {
  if (method !== "GET" && method !== "HEAD") return null;
  // Large lists and deep pages have their own queue. Bulk reads cannot take
  // the slots used for opening cards, initial catalog pages and light metadata.
  const params = url.searchParams;
  if (url.pathname === "/api/cars" && (Number(params.get("offset")) >= 144 || Number(params.get("limit")) > 48)) return collectionCapacity;
  if (url.pathname === "/api/pages/catalog" && Number(params.get("page")) > 3) return collectionCapacity;
  if (url.pathname === "/api/model-catalog" && params.get("light") !== "1") return collectionCapacity;
  if (catalogReadPath.test(url.pathname)) return catalogCapacity;
  // Homepage renders its saved snapshot. Other static-app pages can replay
  // live catalog queries and have their own capacity for articles and tools.
  if (url.pathname === "/api/pages/static" && (url.searchParams.get("path") || "").replace(/\//g, "").length) return editorialCapacity;
  return null;
}

function readBusy(response, pathname) {
  if (!pathname.startsWith("/api/pages/")) return json(response, 503, { error:"origin_busy" }, originBusyHeaders);
  return html(response, 503, '<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Попробуйте ещё раз</title><h1>Сайт временно занят</h1><p>Обновите страницу через несколько секунд.</p></html>', originBusyHeaders);
}

export async function handleApiRequest(request, response) {
  if (request.method === "OPTIONS") return json(response, 204, null);
  const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
  const capacity = readCapacity(request.method, url);
  const release = capacity && await capacity.acquire();
  if (response.destroyed) {
    release?.();
    return;
  }
  if (capacity && !release) return readBusy(response, url.pathname);
  try {
    // Отмечаем, что с этого адреса к нам обратились. Сами сообщения счётчика не в счёт:
    // иначе бот, который только их и шлёт, подтверждал бы сам себя (см. noteSiteRequest).
    if (!url.pathname.startsWith("/api/analytics/")) noteSiteRequest(clientAddress(request));
    if (request.method === "POST" && url.pathname === "/api/analytics/events") {
      const limit = await checkRateLimit("analyticsEvents", [clientAddress(request)]);
      if (!limit.allowed) return tooManyRequests(response, limit.retryAfter);
      const body = await readJson(request);
      // Отвечаем как обычно и молчим о причине: незачем подсказывать, как
      // подделать событие. Для страницы сайта разницы нет — она ответ не читает.
      if (!fromOwnPage(request.headers) || fromAnalyticsPage(request.headers) || isBotAgent(request.headers["user-agent"], request.headers["sec-ch-ua"])) return json(response, 202, { ok:true, recorded:false });
      if (await isDatacenterAddress(clientAddress(request))) return json(response, 202, { ok:true, recorded:false });
      // Сообщение от того, кто сайт не открывал, — подделка: страница, которая его
      // шлёт, сама приходит с нашего сервера.
      if (!hasRecentSiteRequest(clientAddress(request))) return json(response, 202, { ok:true, recorded:false });
      // Свой человек, вошедший в кабинет служебным аккаунтом, статистику не наполняет:
      // метку «не считать» браузер помнит не везде, а вход — надёжный признак своего.
      if (await isStaffVisit(request)) return json(response, 202, { ok:true, recorded:false });
      const result = await recordAnalyticsEvent(body, { headers:request.headers, country:await visitorCountry(clientAddress(request)) });
      return result.error ? json(response, 400, result) : json(response, 202, result);
    }
    // Страница сообщает, что за заходом стоит живой человек: он подвигал мышью,
    // коснулся экрана, прокрутил, нажал клавишу или просто пробыл на странице.
    if (request.method === "POST" && url.pathname === "/api/analytics/human") {
      const limit = await checkRateLimit("analyticsEvents", [clientAddress(request)]);
      if (!limit.allowed) return tooManyRequests(response, limit.retryAfter);
      const body = await readJson(request);
      if (!fromOwnPage(request.headers) || fromAnalyticsPage(request.headers) || isBotAgent(request.headers["user-agent"], request.headers["sec-ch-ua"])) return json(response, 202, { ok:true, confirmed:0, retry:false });
      if (await isDatacenterAddress(clientAddress(request))) return json(response, 202, { ok:true, confirmed:0, retry:false });
      // The first catalog request may still be in flight; this exclusion can change.
      if (!hasRecentSiteRequest(clientAddress(request))) return json(response, 202, { ok:true, confirmed:0 });
      if (await isStaffVisit(request)) return json(response, 202, { ok:true, confirmed:0, retry:false });
      const result = await confirmHumanVisit(body);
      return result.error ? json(response, 400, result) : json(response, 202, result);
    }
    if (request.method === "POST" && url.pathname === "/api/analytics/login") {
      const limit = await checkRateLimit("analyticsLogin", [clientAddress(request)]);
      if (!limit.allowed) return tooManyRequests(response, limit.retryAfter);
      const body = await readJson(request);
      const verification = verifyAnalyticsPassword(String(body.password || ""));
      if (verification.error) return json(response, 503, { error:verification.error });
      if (!verification.ok) return json(response, 401, { error:"invalid_password" });
      return json(response, 200, { ok:true }, { "set-cookie":analyticsCookie(createAnalyticsToken(), request) });
    }
    if (request.method === "POST" && url.pathname === "/api/analytics/logout") {
      return json(response, 200, { ok:true }, { "set-cookie":clearAnalyticsCookie(request) });
    }
    if (url.pathname === "/api/analytics/catalog-sources") {
      if (!hasAnalyticsSession(request)) return json(response,401,{error:"unauthorized"});
      if (request.method === "GET") return json(response,200,await catalogSources());
      if (request.method === "PATCH") {
        if (!sameOriginSettingRequest(request.headers)) return json(response,403,{error:"origin_required"});
        const body=await readJson(request);
        if(!["Guazi","Encar"].includes(body.source) || typeof body.enabled!=="boolean")return json(response,400,{error:"invalid_setting"});
        const result=await setCatalogSource(body.source,body.enabled);
        clearCatalogCaches();clearPriceRatingCache();clearMarketComparisonCache();
        return json(response,200,result);
      }
      return json(response,405,{error:"method_not_allowed"});
    }
    if (request.method === "GET" && url.pathname === "/api/analytics/search-traffic") {
      if (!hasAnalyticsSession(request)) return json(response, 401, { error:"unauthorized" });
      return json(response, 200, await getSearchTraffic(url.searchParams.get("period")));
    }
    if (request.method === "GET" && url.pathname === "/api/analytics/dashboard") {
      if (!hasAnalyticsSession(request)) return json(response, 401, { error:"unauthorized" });
      return json(response, 200, await getAnalyticsDashboard(url.searchParams.get("period") || url.searchParams.get("days"), { device:url.searchParams.get("device"), traffic:url.searchParams.get("traffic"), acquisition:url.searchParams.get("acquisition"), activity:url.searchParams.get("activity") }));
    }
    if (request.method === "GET" && url.pathname === "/api/analytics/trend") {
      if (!hasAnalyticsSession(request)) return json(response, 401, { error:"unauthorized" });
      return json(response, 200, await getAnalyticsTrend(url.searchParams.get("period"), { device:url.searchParams.get("device"), traffic:url.searchParams.get("traffic"), acquisition:url.searchParams.get("acquisition"), activity:url.searchParams.get("activity") }));
    }
    if (request.method === "GET" && url.pathname === "/api/analytics/plan") {
      if (!hasAnalyticsSession(request)) return json(response, 401, { error:"unauthorized" });
      return json(response, 200, await getAnalyticsPlan());
    }
    if (request.method === "GET" && url.pathname === "/api/analytics/lead-sources") {
      if (!hasAnalyticsSession(request)) return json(response, 401, { error:"unauthorized" });
      return json(response, 200, await getAnalyticsLeadSources(url.searchParams.get("period"), url.searchParams.get("mode")));
    }
    if (request.method === "GET" && url.pathname === "/api/analytics/leads") {
      if (!hasAnalyticsSession(request)) return json(response, 401, { error:"unauthorized" });
      return json(response, 200, await getAnalyticsLeads());
    }
    const analyticsLeadDelete = request.method === "DELETE" && url.pathname.match(/^\/api\/analytics\/leads\/([^/]+)$/);
    if (analyticsLeadDelete) {
      if (!hasAnalyticsSession(request)) return json(response, 401, { error:"unauthorized" });
      const result = await deleteAnalyticsLead(analyticsLeadDelete[1]);
      const status = result.error === "lead_not_found" ? 404 : result.error ? 400 : 200;
      return json(response, status, result);
    }
    if (request.method === "GET" && url.pathname === "/api/analytics/updates") {
      if (!hasAnalyticsSession(request)) return json(response, 401, { error:"unauthorized" });
      return json(response, 200, await getAnalyticsUpdates({ viewing:url.searchParams.get("viewing") || "", traffic:url.searchParams.get("traffic"), acquisition:url.searchParams.get("acquisition"), activity:url.searchParams.get("activity") }));
    }
    if (request.method === "DELETE" && url.pathname === "/api/analytics/events") {
      if (!hasAnalyticsSession(request)) return json(response, 401, { error:"unauthorized" });
      return json(response, 200, await resetAnalyticsData());
    }
    if (request.method === "GET" && url.pathname === "/api/image") {
      let source;
      try { source = new URL(url.searchParams.get("src") || ""); } catch { return json(response, 400, { error:"invalid_image_url" }); }
      if (!allowedImageSource(source)) return json(response, 403, { error:"image_host_not_allowed" });
      if (!allowedGuaziPhotoQuery(source)) return json(response, 403, { error:"image_variant_not_allowed" });
      const cached = await cachedGuaziImage(source.href,{limitOrigin:true});
      if (!cached) return readBusy(response, url.pathname);
      response.writeHead(200, {"content-type":cached.contentType,"content-length":String(cached.bytes.length),"cache-control":"public, max-age=604800, stale-while-revalidate=86400","x-content-type-options":"nosniff"});
      return response.end(cached.bytes);
    }
    if (url.pathname.startsWith("/api/partner/") && request.method !== "GET" && !sameOriginSettingRequest(request.headers)) return json(response, 403, { error:"invalid_source" });
    if (request.method === "GET" && url.pathname === "/api/partner/me") {
      return json(response, 200, { partner:await sessionPartner(request) });
    }
    if (request.method === "POST" && url.pathname === "/api/partner/registration-requests") {
      const limit = await checkRateLimit("partnerRegistration", [clientAddress(request)]);
      if (!limit.allowed) return tooManyRequests(response, limit.retryAfter);
      const result = await createPartnerRegistrationRequest(await readJson(request));
      return json(response, result.error ? 400 : 201, result);
    }
    if (request.method === "POST" && url.pathname === "/api/partner/login") {
      const body = await readJson(request);
      const login = normalizePartnerLogin(body.login);
      if (login.length > 64 || typeof body.password !== "string" || body.password.length > 200) return json(response, 400, { error:"invalid_credentials" });
      const limit = await checkRateLimit("partnerLogin", [clientAddress(request), login]);
      if (!limit.allowed) return tooManyRequests(response, limit.retryAfter);
      const partner = await authenticatePartner({ login, password:body.password });
      if (!partner) return json(response, 401, { error:"invalid_credentials" });
      const token = await createPartnerSession(partner.id);
      return json(response, 200, { partner }, { "set-cookie":partnerCookie(token, request) });
    }
    if (request.method === "POST" && url.pathname === "/api/partner/logout") {
      await deletePartnerSession(request);
      return json(response, 200, { ok:true }, { "set-cookie":partnerCookie("", request) });
    }
    if (request.method === "GET" && url.pathname === "/api/partner/dashboard") {
      const result = await partnerDashboard(request);
      return json(response, result.error ? 401 : 200, result);
    }
    if (url.pathname === "/api/partner/settings" && (request.method === "GET" || request.method === "PATCH")) {
      const result = await partnerAccountSettings(request, request.method === "PATCH" ? await readJson(request) : undefined);
      return json(response, result.error === "unauthorized" ? 401 : result.error ? 400 : 200, result);
    }
    const partnerRequestMatch = url.pathname.match(/^\/api\/partner\/requests\/([0-9a-f-]{36})$/i);
    if (request.method === "PATCH" && partnerRequestMatch) {
      const result = await updatePartnerRequest(request, partnerRequestMatch[1], await readJson(request));
      return json(response, result.error === "unauthorized" ? 401 : result.error === "request_not_found" ? 404 : result.error ? 400 : 200, result);
    }
    if (request.method === "GET" && url.pathname === "/api/analytics/partners") {
      if (!hasAnalyticsSession(request)) return json(response, 401, { error:"unauthorized" });
      return json(response, 200, await partnerDirectory());
    }
    if (request.method === "POST" && url.pathname === "/api/analytics/partner-registration-requests/seen") {
      if (!hasAnalyticsSession(request)) return json(response, 401, { error:"unauthorized" });
      if (!sameOriginSettingRequest(request.headers)) return json(response, 403, { error:"invalid_source" });
      const result = await markPartnerRegistrationsSeen(await readJson(request));
      return json(response, result.error ? 400 : 200, result);
    }
    if (request.method === "POST" && url.pathname === "/api/analytics/partners") {
      if (!hasAnalyticsSession(request)) return json(response, 401, { error:"unauthorized" });
      if (!sameOriginSettingRequest(request.headers)) return json(response, 403, { error:"invalid_source" });
      const body = await readJson(request);
      try { return json(response, 201, { partner:await provisionPartner({ login:body.login, name:body.name, password:body.password }) }); }
      catch (error) {
        if (error.code === "23505") return json(response, 409, { error:"login_exists" });
        if (error.message === "invalid_partner_credentials") return json(response, 400, { error:error.message });
        throw error;
      }
    }
    if (url.pathname === "/api/analytics/partner-assignments" && ["POST","DELETE"].includes(request.method)) {
      if (!hasAnalyticsSession(request)) return json(response, 401, { error:"unauthorized" });
      if (!sameOriginSettingRequest(request.headers)) return json(response, 403, { error:"invalid_source" });
      const body = await readJson(request);
      if (!/^(draft|order)-[0-9a-z-]+$/i.test(String(body.leadId || ""))) return json(response, 400, { error:"invalid_lead" });
      if (request.method === "DELETE") {
        await pool.query("DELETE FROM partner_requests WHERE lead_key=$1 AND NOT demo", [body.leadId]);
        return json(response, 200, { ok:true });
      }
      if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(String(body.partnerId || ""))) return json(response, 400, { error:"invalid_partner" });
      const { leads } = await getAnalyticsLeads();
      const lead = leads.find((item) => item.id === body.leadId);
      if (!lead) return json(response, 404, { error:"lead_not_found" });
      const result = await assignPartnerLead(lead, body.partnerId, body.note || "");
      return json(response, result.error === "partner_not_found" ? 404 : result.error ? 400 : 200, result);
    }
    if (request.method === "GET" && url.pathname === "/api/health") {
      // Без пароля — только «сайт жив» и размер каталога. Очередь задач, состояние
      // источников и тексты ошибок наружу не отдаём: это внутренняя кухня импорта,
      // а в текст ошибки однажды может попасть адрес прокси. Всё это остаётся
      // доступным по той же куке, что и раздел аналитики.
      const cars = await pool.query("SELECT count(*)::int AS cars FROM catalog_listings WHERE status='active'");
      const publicHealth = { ok:true, cars:cars.rows[0].cars };
      if (!hasAnalyticsSession(request)) return json(response, 200, publicHealth);
      const [jobs,sources] = await Promise.all([
        pool.query("SELECT count(*) FILTER (WHERE status='queued')::int queued, count(*) FILTER (WHERE status='running')::int running, count(*) FILTER (WHERE status='failed')::int failed FROM crawl_jobs"),
        pool.query("SELECT source,status,blocked_until,last_success_at,last_failure_at,consecutive_failures,last_error FROM source_health ORDER BY source"),
      ]);
      return json(response, 200, { ...publicHealth, database:"postgresql", jobs:jobs.rows[0], sources:sources.rows });
    }
    if (request.method === "POST" && url.pathname === "/api/newsletter") {
      const ownPage = fromOwnPage(request.headers);
      const localOrigin = /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(String(request.headers.origin || ""));
      if ((!ownPage && !localOrigin) || isBotAgent(request.headers["user-agent"])) return json(response, 403, { error:"invalid_source" });
      const limit = await checkRateLimit("newsletterSubscribe", [clientAddress(request)]);
      if (!limit.allowed) return tooManyRequests(response, limit.retryAfter);
      const body = await readJson(request);
      const email = normalizeNewsletterEmail(body.email);
      if (!validNewsletterEmail(email)) return json(response, 400, { error:"invalid_email" });
      if (body.consent !== true) return json(response, 400, { error:"consent_required" });
      await subscribeToNewsletter(email);
      return json(response, 200, { ok:true });
    }
    if (request.method === "POST" && url.pathname === "/api/auth/register") {
      // Ограничение здесь закрывает сразу две вещи: набивание базы пустыми аккаунтами
      // и перебор номеров, по ответу которого видно, зарегистрирован телефон или нет.
      const limit = await checkRateLimit("register", [clientAddress(request)]);
      if (!limit.allowed) return tooManyRequests(response, limit.retryAfter);
      const body = await readJson(request);
      const name = String(body.name || "").trim();
      const phone = normalizePhone(body.phone);
      const password = String(body.password || "");
      if (name.length < 2 || name.length > 80) return json(response, 400, { error:"invalid_name" });
      if (phone.length < 11 || phone.length > 15) return json(response, 400, { error:"invalid_phone" });
      if (password.length < 8 || password.length > 128) return json(response, 400, { error:"invalid_password" });
      const result = await createAccount({ name, phone, password });
      if (result.error) return json(response, 409, result);
      const token = await createSession(result.user.id);
      await claimGuestLeads(result.user);
      return json(response, 201, { user:result.user }, { "set-cookie":sessionCookie(token, request) });
    }
    if (request.method === "POST" && url.pathname === "/api/auth/login") {
      const body = await readJson(request);
      // Считаем и по адресу, и по номеру: иначе один аккаунт перебирали бы с разных адресов.
      const limit = await checkRateLimit("login", [clientAddress(request), `phone:${normalizePhone(body.phone)}`]);
      if (!limit.allowed) return tooManyRequests(response, limit.retryAfter);
      const user = await authenticateAccount({ phone:body.phone, password:String(body.password || "") });
      if (!user) return json(response, 401, { error:"invalid_credentials" });
      const token = await createSession(user.id);
      await claimGuestLeads(user);
      return json(response, 200, { user }, { "set-cookie":sessionCookie(token, request) });
    }
    if (request.method === "GET" && url.pathname === "/api/auth/me") {
      const user = await getSessionUser(request);
      // Session discovery is public; protected account routes still require auth.
      return json(response, 200, { user: user || null });
    }
    if (request.method === "POST" && url.pathname === "/api/auth/logout") {
      await deleteSession(request);
      return json(response, 200, { ok:true }, { "set-cookie":clearSessionCookie(request) });
    }
    if (request.method === "PATCH" && url.pathname === "/api/account") {
      const body = normalizeProfile(await readJson(request));
      if (body.name.length < 2 || body.name.length > 80) return json(response, 400, { error:"invalid_name" });
      if (body.email && (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email) || body.email.length > 160)) return json(response, 400, { error:"invalid_email" });
      if (body.telegram.length > 80) return json(response, 400, { error:"invalid_telegram" });
      if (body.city.length > 120) return json(response, 400, { error:"invalid_city" });
      if (body.passportNumber.length > 20 || body.personalNumber.length > 20 || body.passportIssuedBy.length > 200 || body.registrationAddress.length > 240) return json(response, 400, { error:"invalid_passport_data" });
      const parsedPassportIssueDate = body.passportIssueDate ? new Date(`${body.passportIssueDate}T00:00:00Z`) : null;
      if (body.passportIssueDate && (!/^\d{4}-\d{2}-\d{2}$/.test(body.passportIssueDate) || Number.isNaN(parsedPassportIssueDate.getTime()) || parsedPassportIssueDate.toISOString().slice(0,10) !== body.passportIssueDate)) return json(response, 400, { error:"invalid_passport_data" });
      if (body.preferredContact === "email" && !body.email) return json(response, 400, { error:"email_required" });
      if (body.preferredContact === "telegram" && !body.telegram) return json(response, 400, { error:"telegram_required" });
      const result = await updateAccountProfile(request, body);
      return result.error ? json(response, 401, result) : json(response, 200, result);
    }
    if (request.method === "DELETE" && url.pathname === "/api/account") {
      // Здесь тоже проверяется пароль, значит и здесь его можно было бы подбирать.
      const limit = await checkRateLimit("accountDelete", [clientAddress(request)]);
      if (!limit.allowed) return tooManyRequests(response, limit.retryAfter);
      const body = await readJson(request);
      const result = await deleteAccount(request, String(body.password || ""));
      if (result.error === "unauthorized") return json(response, 401, result);
      if (result.error) return json(response, 400, result);
      return json(response, 200, result, { "set-cookie":clearSessionCookie(request) });
    }
    if (request.method === "GET" && url.pathname === "/api/account/favorites") {
      const result = await listAccountFavorites(request);
      return result.error ? json(response, 401, result) : json(response, 200, result);
    }
    if (request.method === "GET" && url.pathname === "/api/account/searches") {
      const result = await listCustomerSearches(request);
      return result.error ? json(response, 401, result) : json(response, 200, result);
    }
    if (request.method === "POST" && url.pathname === "/api/account/searches") {
      const body = await readJson(request);
      const title = String(body.title || "").trim();
      if (!title || title.length > 160) return json(response, 400, { error:"invalid_title" });
      const filters = normalizeSearchFilters(body.filters);
      if (!filters) return json(response, 400, { error:"invalid_filters" });
      const result = await createCustomerSearch(request, title, filters);
      if (result.error === "unauthorized") return json(response, 401, result);
      if (result.error) return json(response, 409, result);
      return json(response, 201, result);
    }
    const searchDeleteMatch = request.method === "DELETE" && url.pathname.match(/^\/api\/account\/searches\/(\d+)$/);
    if (searchDeleteMatch) {
      const result = await deleteCustomerSearch(request, Number(searchDeleteMatch[1]));
      return result.error ? json(response, 401, result) : json(response, 200, result);
    }
    if (request.method === "GET" && url.pathname === "/api/account/orders") {
      const result = await listCustomerOrders(request);
      return result.error ? json(response, 401, result) : json(response, 200, result);
    }
    if (request.method === "POST" && url.pathname === "/api/account/orders") {
      const body = await readJson(request);
      const listingId = String(body.listingId || "").trim();
      if (!listingId || listingId.length > 200) return json(response, 400, { error:"invalid_listing_id" });
      const result = await createCustomerOrder(request, listingId, normalizeLeadAttribution(body.attribution));
      if (result.error === "unauthorized") return json(response, 401, result);
      if (result.error) return json(response, 404, result);
      return json(response, 201, result);
    }
    const orderMatch = request.method === "PATCH" && url.pathname.match(/^\/api\/account\/orders\/(\d+)$/);
    if (orderMatch) {
      const body = await readJson(request);
      const result = await updateCustomerOrder(request, Number(orderMatch[1]), String(body.action || ""), {
        comment:String(body.comment || ""),
        contactName:String(body.contactName || ""),
        contactPhone:String(body.contactPhone || ""),
        contactMethods:Array.isArray(body.contactMethods) ? body.contactMethods : [],
        consent:body.consent === true,
        attribution:normalizeLeadAttribution(body.attribution),
      });
      if (result.error === "unauthorized") return json(response, 401, result);
      if (result.error === "order_not_found") return json(response, 404, result);
      if (result.error) return json(response, 409, result);
      return json(response, 200, result);
    }
    const orderDeleteMatch = request.method === "DELETE" && url.pathname.match(/^\/api\/account\/orders\/(\d+)$/);
    if (orderDeleteMatch) {
      const result = await deleteCustomerOrder(request, Number(orderDeleteMatch[1]));
      if (result.error === "unauthorized") return json(response, 401, result);
      if (result.error === "order_not_found") return json(response, 404, result);
      if (result.error) return json(response, 409, result);
      return json(response, 200, result);
    }
    const favoriteMatch = ["PUT", "DELETE"].includes(request.method) && url.pathname.match(/^\/api\/account\/favorites\/([^/]+)$/);
    if (favoriteMatch) {
      const listingId = decodeURIComponent(favoriteMatch[1]);
      if (!listingId || listingId.length > 200) return json(response, 400, { error:"invalid_listing_id" });
      const result = await setAccountFavorite(request, listingId, request.method === "PUT");
      return result.error ? json(response, 401, result) : json(response, 200, result);
    }
    // Готовая страница машины. Адрес `/cars/<номер>` переводит сюда правило в `vercel.json`:
    // поисковик и человек получают страницу с настоящим заголовком, ценой и разметкой, а не
    // общую заготовку, которую заполняет скрипт уже в браузере.
    // HEAD обрабатываем наравне с GET: проверялки ссылок и часть роботов спрашивают
    // страницу именно так, а без этого адрес карточки отвечал им «страницы нет».
    if (["GET", "HEAD"].includes(request.method) && url.pathname === "/api/pages/car") {
      const { renderCarPage } = await import("./car-page.mjs");
      const { carShell } = await import("./dist-files.mjs");
      try {
        const page = await renderCarPage(url.searchParams.get("id"));
        // Старый адрес с приставкой источника: отправляем на короткий.
        if (page.location) {
          response.writeHead(301, { location: page.location, ...seoPageCache });
          return response.end();
        }
        return html(response, page.status, page.html, page.status === 200 ? (page.sold ? soldListingCache : seoPageCache) : { "cache-control":"no-store" });
      } catch (error) {
        console.error(error);
        // База или заготовка недоступны: отдаём обычную заготовку страницы, чтобы
        // приложение всё же загрузилось и показало свою ошибку, но с честным кодом —
        // по нему поисковик придёт позже, а не запомнит пустую карточку.
        const fallback = await carShell().catch(() => null);
        const status = isDatabaseUnavailable(error) ? 503 : 500;
        if (!fallback) return json(response, status, { error:isDatabaseUnavailable(error) ? "service_unavailable" : "internal_error" });
        return html(response, status, fallback, { "cache-control":"no-store" });
      }
    }
    // Данные каталожной страницы модели для приложения: тот же ответ, из которого
    // сервер собирает готовую страницу. Нужен переходам внутри сайта и смене
    // сортировки, страницы и фильтров на самой странице.
    if (request.method === "GET" && url.pathname === "/api/model-catalog") {
      const { modelCatalogData } = await import("./model-page.mjs");
      // `light=1` — без списка машин: каталог в приложении запрашивает список сам.
      const data = await modelCatalogData({ brandSlug:String(url.searchParams.get("brand") || ""), modelSlug:String(url.searchParams.get("model") || ""), params:url.searchParams, light:url.searchParams.get("light") === "1" });
      if (!data || data.invalid) return json(response, 404, { error:"model_not_found" });
      return json(response, 200, data, catalogCache);
    }
    // Прежний адрес обзора модели `/models/byd-han`: с 25.09.2026 уводит на
    // каталожную страницу модели `/catalog/byd/han`.
    if (["GET", "HEAD"].includes(request.method) && url.pathname === "/api/pages/model") {
      try {
        const { renderModelPage } = await import("./model-page.mjs");
        const page = await renderModelPage(url.searchParams.get("slug"));
        if (page.location) {
          response.writeHead(301, { location: page.location, ...seoPageCache });
          return response.end();
        }
        return html(response, page.status, page.html, page.status === 200 ? seoPageCache : { "cache-control":"no-store" });
      } catch (error) {
        console.error(error);
        const { appShell } = await import("./dist-files.mjs");
        const fallback = await appShell().catch(() => null);
        const status = isDatabaseUnavailable(error) ? 503 : 500;
        if (!fallback) return json(response, status, { error:isDatabaseUnavailable(error) ? "service_unavailable" : "internal_error" });
        return html(response, status, fallback, { "cache-control":"no-store" });
      }
    }
    // Журнал, инструменты и справочные страницы — готовой разметкой приложения
    // (server/static-page.mjs). Адрес переводит сюда правило nginx; неизвестный адрес
    // или отсутствие файла сборки — 404, дальше отвечает обычное правило сайта.
    if (["GET", "HEAD"].includes(request.method) && url.pathname === "/api/pages/static") {
      try {
        const { renderStaticPage } = await import("./static-page.mjs");
        // Остальные параметры адреса — строкой запроса для отрисовки: калькуляторы
        // держат в ней введённое, главная — поисковую фразу, и первый кадр браузера
        // рисуется по ним же.
        const rest = new URLSearchParams(url.searchParams);
        rest.delete("path");
        const page = await renderStaticPage(url.searchParams.get("path"), rest.toString());
        if (!page) return json(response, 404, { error:"page_not_found" });
        return html(response, page.status, page.html, seoPageCache);
      } catch (error) {
        console.error(error);
        return json(response, 500, { error:"internal_error" });
      }
    }
    // Готовая страница раздела каталога: `/catalog/byd`, `/catalog/electric`, `/catalog/suv`.
    // Адрес переводит сюда правило в `vercel.json`.
    if (["GET", "HEAD"].includes(request.method) && url.pathname === "/api/pages/catalog") {
      try {
        const { renderCatalogIndex, renderCatalogPage } = await import("./catalog-page.mjs");
        const slug = url.searchParams.get("slug");
        // Без раздела в адресе это общий каталог `/catalog`, возможно с фильтрами.
        // Фильтры, повторяющие готовый раздел, уводят на него постоянным перебросом:
        // иначе у поисковика оставались бы два адреса с одной и той же выдачей.
        if (!slug) {
          const params = new URLSearchParams(url.searchParams);
          params.delete("path");
          params.delete("slug");
          const index = await renderCatalogIndex(params);
          if (index.location) {
            response.writeHead(301, { location: index.location, ...seoPageCache });
            return response.end();
          }
          return html(response, index.status, index.html, index.status === 200 ? catalogPageCache : { "cache-control":"no-store" });
        }
        // Параметры адреса нужны разделу так же, как каталогу: по ним выбирается
        // страница списка («?page=2»), а «?page=1» уводит на адрес без параметра.
        const sectionParams = new URLSearchParams(url.searchParams);
        sectionParams.delete("path");
        sectionParams.delete("slug");
        // Два звена в адресе — каталожная страница модели: `/catalog/byd/seal`.
        const modelMatch = String(slug).match(/^([a-z0-9-]+)\/([a-z0-9-]+)\/?$/);
        if (modelMatch) {
          const { renderModelCatalogPage } = await import("./model-page.mjs");
          const modelPage = await renderModelCatalogPage(modelMatch[1], modelMatch[2], sectionParams);
          if (modelPage.location) {
            response.writeHead(301, { location: modelPage.location, ...seoPageCache });
            return response.end();
          }
          return html(response, modelPage.status, modelPage.html, modelPage.status === 200 ? catalogPageCache : { "cache-control":"no-store" });
        }
        const page = await renderCatalogPage(slug, sectionParams);
        if (page.location) {
          response.writeHead(301, { location: page.location, ...seoPageCache });
          return response.end();
        }
        return html(response, page.status, page.html, page.status === 200 ? catalogPageCache : { "cache-control":"no-store" });
      } catch (error) {
        console.error(error);
        // Раздел каталога без данных показывать нечем: отдаём обычную страницу каталога,
        // чтобы приложение загрузилось и показало выдачу само.
        const { appShell } = await import("./dist-files.mjs");
        const fallback = await appShell().catch(() => null);
        const status = isDatabaseUnavailable(error) ? 503 : 500;
        if (!fallback) return json(response, status, { error:isDatabaseUnavailable(error) ? "service_unavailable" : "internal_error" });
        return html(response, status, fallback, { "cache-control":"no-store" });
      }
    }
    if (request.method === "GET" && url.pathname === "/api/cars") return json(response, 200, await listCars(url.searchParams), url.searchParams.has("summary") ? catalogMetaCache : catalogCache);
    if (request.method === "GET" && url.pathname === "/api/model-facts") return json(response, 200, await getModelFacts(), metaCache);
    if (request.method === "GET" && url.pathname === "/api/brand-guide") {
      const guide = await brandCatalogGuide(url.searchParams.get("brand"));
      return guide ? json(response, 200, guide, metaCache) : json(response, 404, { error:"brand_not_found" });
    }
    // Сравнение цен с белорусским рынком: свод чужих объявлений лежит файлом в
    // репозитории (его собирают руками, см. scripts/market-belarus.mjs), а наши цены
    // берутся из базы в момент запроса — чтобы страница не показывала цифры вчерашней
    // сборки, когда курс уже другой.
    if (request.method === "GET" && url.pathname === "/api/market/compare") {
      const quotaMode = url.searchParams.get("quota");
      const refund50 = url.searchParams.get("refund50") === "1";
      const stats = quotaMode === "on"
        ? () => modelPriceStatsForQuota(true, refund50)
        : quotaMode === "off"
        ? () => modelPriceStatsForQuota(false, refund50)
        : () => modelPriceStats({ refund50 });
      const comparison = await marketComparison(stats, brandStock, `${quotaMode || "full"}${refund50 ? "-refund50" : ""}`);
      return json(response, 200, selectMarketComparison(comparison, Object.fromEntries(url.searchParams)), metaCache);
    }
    if (request.method === "GET" && url.pathname === "/api/catalog/meta") return json(response, 200, await getCatalogMeta(url.searchParams.get("type"), url.searchParams.get("brand"), url.searchParams.getAll("bodyType"), url.searchParams.get("country")), catalogMetaCache);
    // Сводка по набору машин: сколько их, годы, лучший запас хода, батарея, мощность.
    // Стоит до разбора адреса машины — иначе «summary» приняли бы за номер объявления.
    if (request.method === "GET" && url.pathname === "/api/cars/summary") return json(response, 200, await modelSummary(url.searchParams), catalogCache);
    const reportMatch = request.method === "GET" && url.pathname.match(/^\/api\/cars\/([^/]+)\/report$/);
    if (reportMatch) {
      const user = await getSessionUser(request);
      if (!user) return json(response, 401, { error:"unauthorized" }, { "cache-control":"private, no-store" });
      const car = await getCar(decodeURIComponent(reportMatch[1]));
      if (!car || !soldListingVisible(car)) return json(response, 404, { error:"car_not_found" }, { "cache-control":"private, no-store" });
      return json(response, 200, { groups:reportGroupsForCar(car) }, { "cache-control":"private, no-store" });
    }
    const carMatch = request.method === "GET" && url.pathname.match(/^\/api\/cars\/([^/]+)$/);
    if (carMatch) {
      const car = await getCar(decodeURIComponent(carMatch[1]));
      // Проданное объявление ещё 60 дней отвечает своей карточкой: оно остаётся
      // доступно из избранного и по прямой ссылке. После этого снова приходит 404,
      // и страница «Избранное» убирает окончательно устаревшую запись.
      // Ненайденную карточку не кэшируем: объявление может появиться следующим импортом.
      if (car && !soldListingVisible(car)) return json(response, 404, { error:"listing_unavailable" });
      // Положение цены среди таких же машин считаем здесь же: карточке нужен готовый
      // ответ, а не ещё один запрос с её стороны.
      return car
        ? json(response, 200, publicCarWithoutReport({ ...car, priceRating:await priceRating(car) }), car.available === false ? soldListingCache : catalogCache)
        : json(response, 404, { error:"car_not_found" });
    }
    if (request.method === "POST" && url.pathname === "/api/order-drafts") {
      // Каждая заявка ставит краулеру задачу с высоким приоритетом, поэтому поток
      // поддельных заявок — это ещё и способ загнать наш краулер в блокировку источника.
      const limit = await checkRateLimit("orderDraft", [clientAddress(request)]);
      if (!limit.allowed) return tooManyRequests(response, limit.retryAfter);
      const body = await readJson(request);
      let name = String(body.name || "").trim();
      let contact = String(body.contact || "").trim();
      const requestType = String(body.calculation?.requestType || "");
      const preferences = String(body.calculation?.preferences || "").trim();
      const isCatalogSearch = requestType === "catalog_search";
      const isAvailabilityCheck = requestType === "availability_check";
      let calculation = body.calculation && typeof body.calculation === "object" && !Array.isArray(body.calculation) ? body.calculation : {};
      if ((!body.listingId && !isCatalogSearch) || !contact) return json(response, 400, { error:"listing_and_contact_required" });
      if (isCatalogSearch && (preferences.length < 10 || preferences.length > 2000)) return json(response, 400, { error:"invalid_preferences" });
      if (isAvailabilityCheck) {
        const phoneDigits = contact.replace(/\D/g, "");
        const requestedMethods = Array.isArray(calculation.contactMethods) ? calculation.contactMethods : [];
        const contactMethods = [...new Set(requestedMethods)];
        if (name.length < 2 || name.length > 80) return json(response, 400, { error:"invalid_name" });
        if (phoneDigits.length < 11 || phoneDigits.length > 15) return json(response, 400, { error:"invalid_phone" });
        if (!contactMethods.length || contactMethods.length !== requestedMethods.length || contactMethods.some((value) => !["phone","viber","telegram"].includes(value))) return json(response, 400, { error:"invalid_contact_methods" });
        if (body.consent !== true) return json(response, 400, { error:"contact_consent_required" });
        contact = `+${phoneDigits}`;
        calculation = { ...calculation, contactMethods, consentAccepted:true };
      }
      if (name.length > 120) return json(response, 400, { error:"name_too_long" });
      if (contact.length > 200) return json(response, 400, { error:"contact_too_long" });
      // С какого устройства оставили заявку — для раздела «Заявки». Определяет сервер по
      // заголовкам, присланное браузером в теле перезаписывается.
      calculation = { ...calculation, device:deviceKindFromHeaders(request.headers) || null, platform:devicePlatformFromHeaders(request.headers) || null, attribution:normalizeLeadAttribution(body.attribution) };
      const draft = await createOrderDraft({ listingId:body.listingId || null, name:name || null, contact, calculation });
      return json(response, 201, draft);
    }
    return json(response, 404, { error:"not_found" });
  } catch (error) {
    console.error(error);
    if (error.code === 'LISTING_UNAVAILABLE') return json(response, 409, { error: 'listing_unavailable' });
    if (isDatabaseUnavailable(error)) return json(response, 503, { error:"service_unavailable" });
    return json(response, 500, { error:"internal_error" });
  } finally {
    release?.();
  }
}
