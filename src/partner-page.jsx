import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { PasswordField } from "./password-field.jsx";
import { PartnerRegistrationModal } from "./partner-registration-modal.jsx";
import { analyticsNoCountHref } from "./analytics-links.js";
import { appHref } from "./app-href.js";
import { ArrowLeft, ArrowRight, CaretDown, CarProfile, CheckCircle, Clock, ClipboardText, CurrencyDollar, Gear, List, ListChecks, UserCircle, Warning, X } from "./icons.jsx";
import { SearchField } from "./search-field.jsx";
import { EmptyState } from "./empty-state.jsx";
import { PARTNER_STATUSES, comparePartnerRequests, partnerCustomerMatch, partnerPhoneLabel, partnerSourceUrl, partnerStatusMatches } from "./partner-model.js";
import { listingNumber } from "./listing-id.js";
import { vehiclePhotoHref } from "./photo-source.js";
const dateAndTime = new Intl.DateTimeFormat("ru-RU", { day:"numeric", month:"short", hour:"2-digit", minute:"2-digit" });
const calendarDate = new Intl.DateTimeFormat("ru-RU", { day:"numeric", month:"long", year:"numeric" });
const relativeDate = new Intl.RelativeTimeFormat("ru-RU");
const calendarDay = (date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
const statusOptions = Object.keys(PARTNER_STATUSES);
const filterOptions = ["all", "active", ...statusOptions];
const statusGroupOrder = ["new", "waiting", "in_progress", "paid", "contact_unavailable", "declined", "completed"];
const defaultCollapsedStatuses = new Set(["contact_unavailable", "declined", "completed"]);
const compareGroupedRequests = (a, b) =>
  statusGroupOrder.indexOf(a.status) - statusGroupOrder.indexOf(b.status) || comparePartnerRequests(a, b);
const visibleRequestRows = (list) => Array.from(list.querySelectorAll(".partner-request-group-panel:not([inert]) [data-request-id]"));
const statusIcons = {
  all:List, active:ListChecks, new:ClipboardText, contact_unavailable:Warning,
  in_progress:Gear, waiting:Clock, declined:X, paid:CurrencyDollar, completed:CheckCircle,
};
const statusIcon = (status) => {
  const Icon = statusIcons[status];
  return <Icon size={18} weight="duotone" aria-hidden="true" />;
};
const activeFilterLabel = "В работе или думают";
const draftsKey = "abcars-partner-note-drafts";
const carPath = (id) => `/cars/${encodeURIComponent(listingNumber(id))}`;
const formatStatus = (status) => PARTNER_STATUSES[status];
const PartnerClockContext = createContext(null);
const statusDurationFormats = {
  minute:new Intl.NumberFormat("ru-RU", { style:"unit", unit:"minute", unitDisplay:"long" }),
  hour:new Intl.NumberFormat("ru-RU", { style:"unit", unit:"hour", unitDisplay:"long" }),
  day:new Intl.NumberFormat("ru-RU", { style:"unit", unit:"day", unitDisplay:"long" }),
};
const statusesWithoutAge = new Set(["contact_unavailable", "completed", "declined"]);

function PartnerClock({ children }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const update = () => setNow(Date.now());
    const interval = setInterval(update, 15_000);
    document.addEventListener("visibilitychange", update);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  return <PartnerClockContext.Provider value={now}>{children}</PartnerClockContext.Provider>;
}

function PartnerAssignedDate({ assignedAt }) {
  const now = useContext(PartnerClockContext) ?? Date.now();
  const assigned = new Date(assignedAt);
  if (!assignedAt || !Number.isFinite(assigned.getTime())) return null;
  const days = (calendarDay(new Date(now)) - calendarDay(assigned)) / 86_400_000;
  const label = days === 0 ? "Сегодня"
    : days === 1 ? "Вчера"
    : days > 1 && days < 7 ? relativeDate.format(-days, "day")
    : calendarDate.format(assigned);
  return <time dateTime={assignedAt} title={dateAndTime.format(assigned)}>{label}</time>;
}

function PartnerStatusAge({ changedAt }) {
  const now = useContext(PartnerClockContext) ?? Date.now();
  const timestamp = Date.parse(changedAt);
  if (!Number.isFinite(timestamp)) return null;
  const minutes = Math.max(0, Math.floor((now - timestamp) / 60_000));
  const [unit, count] = minutes < 60 ? ["minute", minutes]
    : minutes < 1440 ? ["hour", Math.floor(minutes / 60)] : ["day", Math.floor(minutes / 1440)];
  const duration = minutes === 0 ? "меньше минуты" : statusDurationFormats[unit].format(count);
  return <time className="partner-status-age" dateTime={changedAt} title={`Статус изменён ${dateAndTime.format(timestamp)}`}>
    <Clock size={16} aria-hidden="true" /><span>В этом статусе {duration}</span>
  </time>;
}

function isStatusOptionDisabled(current, next) {
  if (current === "completed") return next !== "completed";
  if (current === "new") return next === "paid" || next === "completed";
  if (current === "contact_unavailable") return false;
  return next === "new" || next === "contact_unavailable";
}
async function api(url, options = {}) {
  const response = await fetch(url, { credentials:"same-origin", cache:"no-store", ...options });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = response.status === 429 ? "Слишком много попыток. Попробуйте позже." : response.status === 401 ? "Неверный логин или пароль." : "Не удалось выполнить запрос. Попробуйте ещё раз.";
    const error = new Error(message); error.status = response.status; throw error;
  }
  return body;
}
function PartnerLink({ href, navigate, children, ...props }) {
  const onClick = (event) => {
    if (!navigate || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(href);
  };
  return <a href={appHref(href)} onClick={onClick} {...props}>{children}</a>;
}

function PartnerAccountMenu({ navigate, onLogout, loggingOut }) {
  const [open, setOpen] = useState(false);
  const root = useRef(null);
  const trigger = useRef(null);
  const menuId = useId();
  const openPage = (href) => {
    setOpen(false);
    navigate(href);
  };
  useEffect(() => {
    if (!open) return;
    const closeOutside = (event) => {
      if (!root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [open]);
  return <div ref={root} className="partner-account" onKeyDown={(event) => {
    if (event.key !== "Escape" || !open) return;
    event.preventDefault();
    setOpen(false);
    trigger.current?.focus();
  }} onBlur={(event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }}>
    <button ref={trigger} className="partner-account-trigger" type="button" aria-expanded={open} aria-controls={menuId} onClick={() => setOpen((current) => !current)}>
      <UserCircle size={20} aria-hidden="true" />
      Аккаунт <CaretDown size={14} weight="bold" aria-hidden="true" />
    </button>
    <div id={menuId} className={`select-menu partner-account-menu${open ? " open" : ""}`} inert={!open}>
      <div className="select-options">
        <PartnerLink href="/partner/settings" navigate={openPage}>Настройки аккаунта</PartnerLink>
        <PartnerLink href="/partner/notifications" navigate={openPage}>Уведомления</PartnerLink>
        <button type="button" disabled={loggingOut} onClick={onLogout}>Выйти</button>
      </div>
    </div>
  </div>;
}

export function PartnerPage({ navigate, requestId, section, SelectField, CountrySelect, signedOutFooter }) {
  const previewEmpty = import.meta.env.DEV && new URLSearchParams(window.location.search).has("preview-empty");
  const [partner, setPartner] = useState(null);
  const [requests, setRequests] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [loggingOut, setLoggingOut] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [drafts, setDrafts] = useState({});
  const [statusNotice, setStatusNotice] = useState(null);
  const [pendingUpdates, setPendingUpdates] = useState({});
  const updating = useRef(new Set());
  const controller = useRef(null);
  const sessionVersion = useRef(0);
  const mainRef = useRef(null);
  const previousPage = useRef(null);
  const clearSession = useCallback(() => {
    sessionVersion.current += 1;
    setPartner(null); setRequests([]); setQuery(""); setFilter("all");
    setDrafts({}); setStatusNotice(null);
    previousPage.current = null;
    try { sessionStorage.removeItem(draftsKey); } catch {}
  }, []);
  const refresh = useCallback(async () => {
    controller.current?.abort();
    const next = new AbortController(); controller.current = next;
    setLoading(true); setError("");
    try {
      const data = await api("/api/partner/dashboard", { signal:next.signal });
      if (next.signal.aborted) return;
      let savedDrafts = {};
      try {
        const saved = JSON.parse(sessionStorage.getItem(draftsKey));
        if (saved?.partnerId === data.partner.id && saved.drafts) {
          savedDrafts = Object.fromEntries(data.requests
            .filter(({ id }) => typeof saved.drafts[id] === "string")
            .map(({ id }) => [id, saved.drafts[id]]));
        }
      } catch {}
      setDrafts(savedDrafts); setPartner(data.partner); setRequests(data.requests);
    } catch (error) {
      if (next.signal.aborted) return;
      if (error.status === 401) clearSession();
      else setError("Не удалось загрузить кабинет. Проверьте соединение и попробуйте ещё раз.");
    } finally { if (!next.signal.aborted) setLoading(false); }
  }, [clearSession]);
  useEffect(() => { refresh(); return () => controller.current?.abort(); }, [refresh]);
  useEffect(() => {
    if (!partner) return;
    try { sessionStorage.setItem(draftsKey, JSON.stringify({ partnerId:partner.id, drafts })); } catch {}
  }, [partner, drafts]);
  useEffect(() => {
    if (!partner || loading) return;
    const previous = previousPage.current;
    previousPage.current = { requestId, section };
    if (!mainRef.current || (!requestId && !section && !previous?.requestId && !previous?.section)) return;
    const heading = mainRef.current.querySelector("h1");
    const cardLink = !requestId && !section && previous?.requestId && mainRef.current.querySelector(`[data-request-link="${CSS.escape(previous.requestId)}"]`);
    (cardLink || heading)?.focus({ preventScroll:true });
  }, [requestId, section, partner, loading]);
  const logout = async () => {
    setLoggingOut(true); setError("");
    try { await api("/api/partner/logout", { method:"POST" }); clearSession(); }
    catch (error) { setError(error.message); }
    finally { setLoggingOut(false); }
  };
  const saveRequest = async (id, values, beforeStatusUpdate) => {
    const version = sessionVersion.current;
    const field = Object.hasOwn(values, "status") ? "status" : "privateNote";
    const key = `${id}:${field}`;
    if (updating.current.has(key)) return;
    updating.current.add(key);
    setPendingUpdates((pending) => ({ ...pending, [key]:true }));
    if (field === "status") setStatusNotice(null);
    try {
      const data = await api(`/api/partner/requests/${id}`, { method:"PATCH", headers:{ "content-type":"application/json" }, body:JSON.stringify(values) });
      if (version !== sessionVersion.current) return;
      if (field === "status" && beforeStatusUpdate) {
        // The status is already saved even if the browser cannot animate it.
        await beforeStatusUpdate(data.request).catch(() => {});
        if (version !== sessionVersion.current) return;
      }
      setRequests((items) => items.map((item) => {
        if (item.id !== id) return item;
        const updatedAt = Date.parse(data.request.updatedAt) >= (Date.parse(item.updatedAt) || 0)
          ? data.request.updatedAt : item.updatedAt;
        return {
          ...item,
          [field]:data.request[field],
          updatedAt,
          statusChangedAt:field === "status" ? data.request.statusChangedAt : item.statusChangedAt,
        };
      }));
      if (field === "status") {
        setStatusNotice({ id, status:data.request.status });
      } else {
        setDrafts((current) => {
          if (current[id] !== values.privateNote) return current;
          const next = { ...current };
          delete next[id];
          return next;
        });
      }
    } catch (error) {
      if (error.status === 401 && version === sessionVersion.current) clearSession();
      throw error;
    } finally {
      updating.current.delete(key);
      setPendingUpdates((pending) => {
        const next = { ...pending };
        delete next[key];
        return next;
      });
    }
  };
  const updateQuery = (value) => { setQuery(value); setStatusNotice(null); };
  const updateFilter = (value) => { setFilter(value); setStatusNotice(null); };
  return <>
    <header className="site-header partner-header">
      <div className="header-inner">
        <span className="partner-header-title">Кабинет партнёра</span>
        {partner && <PartnerAccountMenu navigate={navigate} onLogout={logout} loggingOut={loggingOut} />}
      </div>
    </header>
    {partner ? <PartnerClock>{section ? (
      <PartnerSettingsPage key={section} section={section} mainRef={mainRef} navigate={navigate} onUnauthorized={clearSession} />
    ) : requestId ? (
      <PartnerRequestPage mainRef={mainRef} item={requests.find((item) => item.id === requestId)} loading={loading} error={error} navigate={navigate} SelectField={SelectField} onSave={saveRequest} pendingUpdates={pendingUpdates} statusNotice={statusNotice} draft={drafts[requestId]} onDraftChange={(note) => setDrafts((current) => ({ ...current, [requestId]:note }))} />
    ) : (
      <PartnerDashboard mainRef={mainRef} requests={previewEmpty ? [] : requests} loading={loading} error={error} navigate={navigate} SelectField={SelectField} query={query} setQuery={updateQuery} filter={filter} setFilter={updateFilter} onSave={saveRequest} pendingUpdates={pendingUpdates} statusNotice={statusNotice} />
    )}</PartnerClock>
      : loading ? <main className="partner-loading" role="status" aria-label="Загрузка кабинета"><span className="app-loader-spinner" aria-hidden="true" /></main>
      : <><PartnerLogin onLogin={refresh} error={error} onRetry={refresh} CountrySelect={CountrySelect} />{signedOutFooter}</>}
  </>;
}

const profileFields = [["companyName", "Название компании"], ["contactName", "Контактное лицо"]];
const notificationChannels = [["notifyTelegram", "Уведомления в Telegram"], ["notifyEmail", "Уведомления на email"]];

async function readPartnerLogo(file) {
  if (!["image/png", "image/jpeg", "image/webp"].includes(file.type) || file.size > 5_000_000) {
    throw new Error("Выберите PNG, JPEG или WebP размером до 5 МБ.");
  }
  const image = await createImageBitmap(file);
  try {
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 192 / Math.max(image.width, image.height));
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
    const logo = canvas.toDataURL("image/webp", .8);
    if (logo.length > 60_030) throw new Error("Не удалось уменьшить логотип. Выберите изображение меньшего размера.");
    return logo;
  } finally {
    image.close();
  }
}

function PartnerSettingsPage({ section, mainRef, navigate, onUnauthorized }) {
  const notifications = section === "notifications";
  const [saved, setSaved] = useState(null);
  const [draft, setDraft] = useState(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState(false);
  const [readingLogo, setReadingLogo] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    api("/api/partner/settings", { signal:controller.signal }).then(({ settings }) => {
      if (controller.signal.aborted) return;
      setSaved(settings);
      setDraft(settings);
    }).catch((failure) => {
      if (controller.signal.aborted) return;
      if (failure.status === 401) onUnauthorized();
      else setError("Не удалось загрузить настройки.");
    });
    return () => controller.abort();
  }, [loadAttempt, onUnauthorized]);
  const edit = (key, value) => {
    setDraft((current) => ({ ...current, [key]:value }));
    setNotice("");
  };
  const save = async (values) => {
    setPending(true);
    setError("");
    setNotice("");
    try {
      const { settings } = await api("/api/partner/settings", {
        method:"PATCH",
        headers:{ "content-type":"application/json" },
        body:JSON.stringify(values),
      });
      setSaved(settings);
      setDraft(settings);
      setNotice("Настройки сохранены");
    } catch (failure) {
      if (failure.status === 401) onUnauthorized();
      else setError(failure.message);
    } finally {
      setPending(false);
    }
  };
  const chooseLogo = async (event) => {
    const file = event.target.files[0];
    event.target.value = "";
    if (!file) return;
    setReadingLogo(true);
    setError("");
    try {
      edit("logo", await readPartnerLogo(file));
    } catch (failure) {
      setError(failure instanceof DOMException ? "Не удалось открыть изображение." : failure.message);
    } finally {
      setReadingLogo(false);
    }
  };
  const profilePatch = draft && Object.fromEntries(["companyName", "contactName", "logo"]
    .filter((field) => (draft[field] ?? "") !== (saved[field] ?? ""))
    .map((field) => [field, draft[field]]));

  return <main ref={mainRef} className="partner-page page-width" aria-busy={!draft && !error}>
    <PartnerLink className="partner-back-link" href="/partner" navigate={navigate}><ArrowLeft size={16} aria-hidden="true" />К заявкам</PartnerLink>
    <h1 className="partner-page-title" tabIndex={-1}>{notifications ? "Уведомления" : "Настройки аккаунта"}</h1>
    {error && <p className="partner-error" role="alert">{error}</p>}
    {!draft && (error
      ? <button type="button" className="secondary" onClick={() => { setError(""); setLoadAttempt((attempt) => attempt + 1); }}>Повторить</button>
      : <span className="app-loader-spinner" role="status" aria-label="Загрузка настроек" />)}
    {draft && (notifications ? (
      <div className="partner-settings-panel partner-notifications">
        {notificationChannels.map(([key, label]) => (
          <label className="quick-view-toggle partner-notification-toggle" key={key}>
            <span>{label}</span>
            <input type="checkbox" role="switch" checked={Boolean(draft[key])} disabled={pending} onChange={(event) => save({ [key]:event.target.checked })} />
            <span className="quick-view-toggle-track" aria-hidden="true"><i /></span>
          </label>
        ))}
      </div>
    ) : (
      <form className="partner-settings-panel" onSubmit={(event) => { event.preventDefault(); if (Object.keys(profilePatch).length) save(profilePatch); }}>
        <fieldset disabled={pending || readingLogo}>
          <div className="partner-logo-field">
            {draft.logo && <img src={draft.logo} width={64} height={64} alt="Логотип компании" />}
            <label>Логотип<input type="file" accept="image/png,image/jpeg,image/webp" onChange={chooseLogo} /></label>
            {draft.logo && <button type="button" className="secondary" onClick={() => edit("logo", "")}>Удалить</button>}
          </div>
          {profileFields.map(([key, label]) => <label key={key}>{label}
            <input type="text" maxLength={120} value={draft[key] ?? ""} onChange={(event) => edit(key, event.target.value)} />
          </label>)}
          <button type="submit" className="primary" disabled={!Object.keys(profilePatch).length}>{pending ? "Сохраняем…" : "Сохранить"}</button>
        </fieldset>
      </form>
    ))}
    <span role="status" className="visually-hidden">{notice}</span>
  </main>;
}

function PartnerRequestPage({ mainRef, item, loading, error, navigate, SelectField, onSave, pendingUpdates, statusNotice, draft, onDraftChange }) {
  const returnToRequests = (href) => navigate(window.history.state?.fromPath === href ? -1 : href);
  return <main ref={mainRef} className="partner-page page-width" aria-busy={loading}>
    <PartnerLink className="partner-back-link" href="/partner" navigate={returnToRequests}><ArrowLeft size={16} aria-hidden="true" />К заявкам</PartnerLink>
    {error && <p className="partner-error" role="alert">{error}</p>}
    {item ? <PartnerRequestCard key={item.id} item={item} navigate={navigate} SelectField={SelectField} onSave={onSave} pendingUpdates={pendingUpdates} statusNotice={statusNotice?.id === item.id ? statusNotice : null} draft={draft} onDraftChange={onDraftChange} showDetails /> : (
      <div className="partner-empty"><h1 tabIndex={-1}>Заявка недоступна</h1><p>Проверьте адрес или вернитесь к списку заявок.</p></div>
    )}
  </main>;
}

function PartnerDashboard({ mainRef, requests, loading, error, navigate, SelectField, query, setQuery, filter, setFilter, onSave, pendingUpdates, statusNotice }) {
  const listRef = useRef(null);
  const previousPositions = useRef(null);
  const groupId = useId();
  const [groupExpansion, setGroupExpansion] = useState({});
  const isGroupExpanded = (status, hasCards) =>
    groupExpansion[status] ?? (status === "new" || (hasCards && !defaultCollapsedStatuses.has(status)));
  const needle = query.trim().toLowerCase();
  const filtered = requests.flatMap((item) => {
    if (!partnerStatusMatches(item.status, filter)) return [];
    const customerMatch = partnerCustomerMatch(item.customer, needle);
    const matchesText = [item.car?.title, item.customer.name, item.customer.phone, item.comment, item.privateNote]
      .filter(Boolean).join(" ").toLowerCase().includes(needle);
    return customerMatch || matchesText ? [{ item, customerMatch }] : [];
  }).sort((a, b) => compareGroupedRequests(a.item, b.item));
  const grouped = new Map(needle ? [] : statusGroupOrder
    .filter((status) => partnerStatusMatches(status, filter))
    .map((status) => [status, []]));
  for (const entry of filtered) {
    const { status } = entry.item;
    if (!grouped.has(status)) grouped.set(status, []);
    grouped.get(status).push(entry);
  }
  const hiddenByStatus = statusNotice && !partnerStatusMatches(statusNotice.status, filter);
  useLayoutEffect(() => {
    const previous = previousPositions.current;
    previousPositions.current = null;
    if (!previous || !listRef.current) return;

    const rows = visibleRequestRows(listRef.current);
    for (const row of rows) {
      for (const animation of row.getAnimations()) {
        if (animation.id === "partner-request-move" || (animation.id === "partner-request-collapse" && animation.playState === "finished")) animation.cancel();
      }
    }
    const moves = rows.map((row) => {
      const before = previous.positions.get(row.dataset.requestId);
      const after = row.getBoundingClientRect();
      return { row, after, offset:before ? before.top - after.top : 0,
        wasVisible:before && before.bottom > 0 && before.top < window.innerHeight };
    });
    for (const { row, after, offset, wasVisible } of moves) {
      const entering = row.dataset.requestId === previous.enteringId;
      const visible = after.bottom > 0 && after.top < window.innerHeight;
      if (entering ? !visible : Math.abs(offset) < 1 || (!wasVisible && !visible)) continue;
      const nearby = !entering && Math.abs(offset) < 280;
      const animation = row.animate(
        [
          { transform:`translateY(${nearby ? offset : Math.sign(offset) * 12}px)`, opacity:nearby ? 1 : 0 },
          { transform:"translateY(0)", opacity:1 },
        ],
        { duration:240, easing:"cubic-bezier(.2,.75,.25,1)" },
      );
      animation.id = "partner-request-move";
    }
  }, [requests]);

  const animateStatusUpdate = async (request) => {
    const list = listRef.current;
    if (!list?.animate || !list.getAnimations || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const rows = visibleRequestRows(list);
    const row = rows.find((element) => element.dataset.requestId === request.id);
    if (!row) return;
    const currentFilter = list.dataset.filter;
    const leaving = !partnerStatusMatches(request.status, currentFilter) || !isGroupExpanded(request.status, true);
    const futureIndex = rows.filter((other) => other !== row &&
      compareGroupedRequests({ ...other.dataset, id:other.dataset.requestId }, request) < 0).length;
    const distance = Math.abs(rows.indexOf(row) - futureIndex);
    const changedGroup = row.dataset.status !== request.status;
    if (!leaving && distance === 0 && !changedGroup) return;
    const longMove = !leaving && distance > 2;
    if (leaving || longMove) {
      const height = row.getBoundingClientRect().height;
      const collapse = row.animate(
        [{ height:`${height}px`, opacity:1, overflow:"hidden" }, { height:"0px", opacity:0, overflow:"hidden" }],
        { duration:180, easing:"ease-in-out", fill:"forwards" },
      );
      collapse.id = "partner-request-collapse";
      await collapse.finished.catch(() => {});
      if (!row.isConnected || listRef.current !== list || list.dataset.filter !== currentFilter) {
        collapse.cancel();
        return;
      }
    }
    previousPositions.current = {
      positions:new Map(visibleRequestRows(list).map((element) => [
        element.dataset.requestId, element.getBoundingClientRect(),
      ])),
      enteringId:longMove || (changedGroup && distance === 0) ? request.id : null,
    };
  };
  useEffect(() => {
    if (hiddenByStatus && document.activeElement === document.body) {
      mainRef.current?.querySelector("h1")?.focus({ preventScroll:true });
    }
  }, [hiddenByStatus, mainRef]);
  const resetFilters = () => {
    setQuery(""); setFilter("all");
    mainRef.current?.querySelector('input[type="search"]')?.focus({ preventScroll:true });
  };
  return <main ref={mainRef} className="partner-page page-width" aria-busy={loading}>
    {error && <p className="partner-error" role="alert">{error}</p>}
    <h1 className="partner-page-title" tabIndex={-1}>Заявки</h1>
    <div className="partner-inbox">
      <div className="partner-request-filters">
        <SearchField value={query} onValueChange={setQuery} placeholder="Поиск" ariaLabel="Поиск по заявкам" />
        <SelectField className={`partner-select status-${filter}`} label="Статус заявки" value={filter} options={filterOptions} icon={statusIcons[filter]} optionIcon={statusIcon} formatOption={(value) => value === "all" ? "Все статусы" : value === "active" ? activeFilterLabel : formatStatus(value)} onChange={setFilter} />
      </div>
      <div role="status" className="visually-hidden">
        {statusNotice && <>Статус «{formatStatus(statusNotice.status)}» сохранён.{hiddenByStatus && " Заявка больше не подходит под фильтр."}</>}
      </div>
      {(!loading && !error || requests.length > 0) && (grouped.size ? <div className="partner-request-list" ref={listRef} data-filter={filter}>
        {Array.from(grouped, ([status, cards]) => {
          const title = status === "new" ? "Новые" : formatStatus(status);
          const expanded = isGroupExpanded(status, cards.length > 0);
          const panelId = `${groupId}-${status}`;
          return <section className="partner-request-group" key={status}>
            <h2 className="partner-request-group-title">
              <button type="button" aria-expanded={expanded} aria-controls={panelId} onClick={() => setGroupExpansion((current) => ({ ...current, [status]:!expanded }))}>
                {title} <span aria-hidden="true">·</span> {cards.length}
                <CaretDown size={14} weight="bold" aria-hidden="true" />
              </button>
            </h2>
            <div className="partner-request-group-panel" id={panelId} aria-hidden={!expanded} inert={!expanded}>
              <div className="partner-request-group-cards">
                {cards.length ? cards.map(({ item, customerMatch }) => (
                  <div key={item.id} data-request-id={item.id} data-status={item.status} data-assigned-at={item.assignedAt} data-updated-at={item.updatedAt}>
                    <PartnerRequestCard item={item} customerMatch={customerMatch} navigate={navigate} SelectField={SelectField} onSave={(id, values) => onSave(id, values, animateStatusUpdate)} pendingUpdates={pendingUpdates} />
                  </div>
                )) : <EmptyState className="partner-group-empty" icon={ClipboardText} iconSize={20} title={status === "new" ? "Новых заявок пока нет" : "В этом статусе пока нет заявок"} />}
              </div>
            </div>
          </section>;
        })}
      </div> : <div className="partner-empty">
        <ClipboardText size={36} weight="duotone" aria-hidden="true" />
        <h2>Ничего не найдено</h2>
        <button type="button" className="partner-reset-filters" onClick={resetFilters}>Сбросить фильтры</button>
      </div>)}
    </div>
  </main>;
}
function PartnerLogin({ onLogin, error, onRetry, CountrySelect }) {
  const [login, setLogin] = useState(""); const [password, setPassword] = useState("");
  const [pending, setPending] = useState(false); const [loginError, setLoginError] = useState("");
  const [registrationOpen, setRegistrationOpen] = useState(false);
  const registrationTrigger = useRef(null);
  const closeRegistration = useCallback(() => setRegistrationOpen(false), []);
  const submit = async (event) => {
    event.preventDefault(); setPending(true); setLoginError("");
    try { await api("/api/partner/login", { method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify({login,password}) }); setPassword(""); await onLogin(); }
    catch (error) { setLoginError(error.message); }
    finally { setPending(false); }
  };
  return <><main className="partner-login page-width" aria-hidden={registrationOpen ? true : undefined} inert={registrationOpen ? true : undefined}><section className="partner-login-intro"><h1>Работа с заявками.<br /><span>В одном месте.</span></h1><p>Автомобили, контакты клиентов и статусы — в вашем личном кабинете.</p></section>
    <section className="partner-login-card"><h2>Вход для партнёров</h2><form onSubmit={submit}><label className="auth-field"><span>Логин</span><input name="username" autoComplete="username" value={login} onChange={(event) => setLogin(event.target.value)} maxLength={64} required disabled={pending} autoCapitalize="none" spellCheck={false} autoFocus /></label><PasswordField label="Пароль" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="current-password" required disabled={pending} />{loginError && <p className="partner-error" role="alert">{loginError}</p>}<button className="primary" type="submit" disabled={pending}>{pending ? "Входим…" : "Войти в кабинет"}</button></form><button ref={registrationTrigger} className="partner-register-link" type="button" onClick={() => setRegistrationOpen(true)}>Зарегистрироваться</button>{error && <div className="partner-error" role="alert">{error}<button type="button" onClick={onRetry}>Повторить</button></div>}</section>
  </main>{registrationOpen && <PartnerRegistrationModal onClose={closeRegistration} restoreFocusRef={registrationTrigger} CountrySelect={CountrySelect} />}</>;
}
export function PartnerRequestCard({ item, navigate, SelectField, onSave, showDetails = false, customerMatch, pendingUpdates = {}, statusNotice, draft, onDraftChange }) {
  const [failedImage, setFailedImage] = useState("");
  const [statusError, setStatusError] = useState("");
  const [statusToConfirm, setStatusToConfirm] = useState(null);
  const cardRef = useRef(null);
  const photo = vehiclePhotoHref(item.car?.image || "", 240);
  const sourceUrl = partnerSourceUrl(item.car?.sourceUrl);
  const carHref = item.car?.id ? analyticsNoCountHref(carPath(item.car.id)) : "";
  const Heading = showDetails ? "h1" : "h3";
  const confirmStatus = async () => {
    const status = statusToConfirm;
    setStatusToConfirm(null);
    if (!status || status === item.status) return;
    setStatusError("");
    try {
      await onSave(item.id, { status });
    } catch (error) {
      setStatusError(error.message);
    }
  };
  const statusField = <div className="partner-status-control">
    {showDetails && !statusesWithoutAge.has(item.status) && <PartnerStatusAge changedAt={item.statusChangedAt} />}
    <SelectField className={`partner-select partner-status-select status-${item.status}`}
      label={showDetails ? "Статус работы" : "Изменить статус заявки"} value={item.status} options={statusOptions} widthSample={formatStatus("contact_unavailable")}
      isOptionDisabled={(status) => isStatusOptionDisabled(item.status, status)}
      formatOption={formatStatus} icon={statusIcons[item.status]} optionIcon={statusIcon} onChange={(status) => { if (status !== item.status) setStatusToConfirm(status); }} disabled={Boolean(pendingUpdates[`${item.id}:status`])} />
  </div>;
  return <article ref={cardRef} className={`partner-request-card ${showDetails ? "partner-request-full" : "partner-request-row"} status-${item.status}`}>
    <div className="partner-request-title">
      <span className="partner-request-icon">
        {photo && failedImage !== photo ? <img src={photo} alt={item.car?.title || "Автомобиль из заявки"} width={120} height={90} loading="lazy" onError={() => setFailedImage(photo)} /> : <CarProfile size={27} weight="duotone" aria-hidden="true" />}
      </span>
      <div>
        <div className="partner-request-heading">
          <Heading tabIndex={showDetails ? -1 : undefined}>{item.car?.title || "Индивидуальный подбор"}</Heading>
          {item.status === "new" && <span className="partner-new-badge">Новая заявка</span>}
        </div>
        <div className="partner-request-meta">
          <PartnerAssignedDate assignedAt={item.assignedAt} />
          {!showDetails && item.privateNote && <>
            <span aria-hidden="true">·</span>
            <span className="partner-note-preview">{item.privateNote}</span>
          </>}
        </div>
        {customerMatch && <p className="partner-customer-match">{customerMatch}</p>}
        {showDetails && (carHref || sourceUrl) && <div className="partner-request-links">
          {carHref && <PartnerLink className="partner-source-link" href={carHref} navigate={navigate}>Открыть в каталоге</PartnerLink>}
          {sourceUrl && <a className="partner-source-link" href={sourceUrl} target="_blank" rel="nofollow noopener noreferrer">Объявление на {new URL(sourceUrl).hostname.replace(/^www\./,"")}</a>}
        </div>}
      </div>
    </div>
    {showDetails ? <PartnerRequestDetails item={item} onSave={onSave} draft={draft} onDraftChange={onDraftChange}
      saving={Boolean(pendingUpdates[`${item.id}:privateNote`])} statusField={statusField} statusError={statusError} statusNotice={statusNotice} /> : (
      <div className="partner-request-actions">
        {statusField}
        <PartnerLink className="partner-details-link" href={`/partner/requests/${encodeURIComponent(item.id)}`} navigate={navigate} aria-label={`Открыть заявку: ${item.car?.title || "Индивидуальный подбор"}`} data-request-link={item.id}><ArrowRight size={18} aria-hidden="true" /></PartnerLink>
      </div>
    )}
    {!showDetails && statusError && <p className="partner-error" role="alert">{statusError}</p>}
    {statusToConfirm && <PartnerStatusConfirmation status={statusToConfirm} cardRef={cardRef} onClose={() => setStatusToConfirm(null)} onConfirm={confirmStatus} />}
  </article>;
}

function PartnerStatusConfirmation({ status, cardRef, onClose, onConfirm }) {
  const dialogRef = useRef(null);
  const cancelRef = useRef(null);
  const titleId = useId();
  const descriptionId = useId();
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    dialog.showModal();
    cancelRef.current.focus();
    return () => {
      dialog.close();
      cardRef.current?.querySelector(".partner-status-select .select-trigger")?.focus({ preventScroll:true });
    };
  }, [cardRef]);

  return createPortal(<dialog ref={dialogRef} className="lead-modal order-removal-modal confirm-modal partner-status-dialog"
    aria-labelledby={titleId} aria-describedby={descriptionId}
    onCancel={(event) => { event.preventDefault(); onClose(); }}
    onClick={(event) => {
      if (event.target !== event.currentTarget) return;
      const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
      if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) onClose();
    }}>
    <button className="modal-close" type="button" onClick={onClose} aria-label="Закрыть"><X size={19} aria-hidden="true" /></button>
    <h2 id={titleId}>Изменить статус?</h2>
    <p id={descriptionId}>Новый статус — <b>«{formatStatus(status)}»</b>.</p>
    <div className="order-removal-actions">
      <button ref={cancelRef} className="secondary" type="button" onClick={onClose}>Отмена</button>
      <button className="primary" type="button" onClick={onConfirm}>Подтвердить</button>
    </div>
  </dialog>, document.body);
}

function PartnerRequestDetails({ item, onSave, draft, onDraftChange, saving, statusField, statusError, statusNotice }) {
  const note = draft ?? item.privateNote ?? "";
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const save = async (event) => {
    event.preventDefault();
    setError(""); setMessage("");
    try {
      await onSave(item.id, { privateNote:note });
      setMessage("Комментарий сохранён");
    } catch (error) {
      setError(error.message);
    }
  };
  const phone = /^\+?[\d\s().-]{7,30}$/.test(item.customer.phone || "") ? `tel:${item.customer.phone.replace(/[^+\d]/g,"")}` : "";
  return <div className="partner-request-detail">
    <dl>
      <div><dt>Клиент</dt><dd>{item.customer.name || "Имя не указано"}</dd></div>
      {item.customer.city && <div><dt>Город</dt><dd>{item.customer.city}</dd></div>}
      {item.customer.phone && <div><dt>Контакт</dt><dd>{phone ? <a className="partner-customer-contact" href={phone}>{partnerPhoneLabel(item.customer.phone)}</a> : item.customer.phone}</dd></div>}
      {item.customer.email && <div><dt>Email</dt><dd><a href={`mailto:${item.customer.email}`}>{item.customer.email}</a></dd></div>}
      {item.customer.telegram && <div><dt>Telegram</dt><dd>@{item.customer.telegram.replace(/^@/,"")}</dd></div>}
      {item.comment && <div><dt>Пожелания клиента</dt><dd>{item.comment}</dd></div>}
      {item.filters && <div><dt>Параметры подбора</dt><dd>{Object.values(item.filters).filter((v) => typeof v === "string" && !["any","all",""].includes(v)).join(" · ") || "Уточните у клиента"}</dd></div>}
    </dl>
    <form onSubmit={save}>
      <div>
        <span className="partner-field-caption">Статус работы</span>
        {statusField}
        <span role="status" className="visually-hidden">{statusNotice && `Статус «${formatStatus(statusNotice.status)}» сохранён.`}</span>
        {statusError && <p className="partner-error" role="alert">{statusError}</p>}
      </div>
      <label className="partner-note-field">
        <span>Внутренний комментарий</span>
        <textarea value={note} onChange={(event) => { onDraftChange(event.target.value); setMessage(""); }} maxLength={2000} rows={3} disabled={saving} />
      </label>
      {error && <p className="partner-error" role="alert">{error}</p>}
      <div className="partner-save-row">
        <button className="primary" type="submit" disabled={saving || note.trim() === (item.privateNote || "")}>{saving ? "Сохраняем…" : "Сохранить"}</button>
        <span role="status" className="visually-hidden">{message}</span>
      </div>
    </form>
  </div>;
}
