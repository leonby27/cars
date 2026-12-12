import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { PasswordField } from "./password-field.jsx";
import { PhoneField } from "./phone-field.jsx";
import { completePhoneNumber, phoneCountry, readPhoneInput } from "./phone-mask.js";
import { PartnerHero, PartnerProgram } from "./partner-program.jsx";
import { PartnerRegistrationModal } from "./partner-registration-modal.jsx";
import { analyticsNoCountHref } from "./analytics-links.js";
import { appHref } from "./app-href.js";
import { COMPANY } from "./company-data.js";
import { ArrowLeft, ArrowRight, CaretDown, CarProfile, CheckCircle, Clock, ClipboardText, CurrencyDollar, DotsThreeVertical, Gear, Warning, X } from "./icons.jsx";
import { SearchField } from "./search-field.jsx";
import { EmptyState } from "./empty-state.jsx";
import { PARTNER_NOTIFICATION_CONTACTS, PARTNER_STATUSES, comparePartnerRequests, normalizePartnerSettingsContact, partnerCustomerMatch, partnerPhoneLabel, partnerSourceUrl, partnerWorkingHoursInvalid, readPartnerPhone, readPartnerWorkingTimes } from "./partner-model.js";
import { listingNumber } from "./listing-id.js";
import { vehiclePhotoHref } from "./photo-source.js";
const dateAndTime = new Intl.DateTimeFormat("ru-RU", { day:"numeric", month:"short", hour:"2-digit", minute:"2-digit" });
const calendarDate = new Intl.DateTimeFormat("ru-RU", { day:"numeric", month:"long", year:"numeric" });
const relativeDate = new Intl.RelativeTimeFormat("ru-RU");
const calendarDay = (date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
const statusOptions = Object.keys(PARTNER_STATUSES);
const statusGroupOrder = ["new", "waiting", "in_progress", "paid", "contact_unavailable", "declined", "completed"];
const defaultCollapsedStatuses = new Set(["contact_unavailable", "declined", "completed"]);
const compareGroupedRequests = (a, b) =>
  statusGroupOrder.indexOf(a.status) - statusGroupOrder.indexOf(b.status) || comparePartnerRequests(a, b);
const visibleRequestRows = (list) => Array.from(list.querySelectorAll(".partner-request-group-panel:not([inert]) [data-request-id]"));
const statusIcons = {
  new:ClipboardText, contact_unavailable:Warning,
  in_progress:Gear, waiting:Clock, declined:X, paid:CurrencyDollar, completed:CheckCircle,
};
const statusIcon = (status) => {
  const Icon = statusIcons[status];
  return <Icon size={18} weight="duotone" aria-hidden="true" />;
};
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

const partnerNavigation = [
  ["requests", "/partner", "Заявки"],
  ["settings", "/partner/settings", "Настройки"],
  ["help", "/partner/help", "Помощь"],
];

function PartnerHeaderMenu({ onLogout, loggingOut, logoutError }) {
  const menuRef = useRef(null);
  useEffect(() => {
    const closeOutside = (event) => {
      const menu = menuRef.current;
      if (menu?.open && !menu.contains(event.target)) menu.open = false;
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, []);
  return <details ref={menuRef} className="order-car-menu partner-header-menu" onKeyDown={(event) => {
    const menu = event.currentTarget;
    if (event.key !== "Escape" || !menu.open) return;
    event.preventDefault();
    menu.open = false;
    menu.querySelector("summary")?.focus();
  }}>
    <summary aria-label="Меню аккаунта"><DotsThreeVertical size={22} weight="bold" aria-hidden="true" /></summary>
    <div>
      <button type="button" onClick={onLogout} disabled={loggingOut}>{loggingOut ? "Выходим…" : "Выйти из аккаунта"}</button>
      {logoutError && <p className="partner-error" role="alert">{logoutError}</p>}
    </div>
  </details>;
}

export function PartnerPage({ navigate, requestId, section, SiteLogo, SelectField, CountrySelect, onLandingChange, FaqList }) {
  const previewEmpty = import.meta.env.DEV && new URLSearchParams(window.location.search).has("preview-empty");
  const [partner, setPartner] = useState(null);
  const [requests, setRequests] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState("");
  const [query, setQuery] = useState("");
  const [drafts, setDrafts] = useState({});
  const [statusNotice, setStatusNotice] = useState(null);
  const [pendingUpdates, setPendingUpdates] = useState({});
  const updating = useRef(new Set());
  const controller = useRef(null);
  const sessionVersion = useRef(0);
  const settingsWrites = useRef(Promise.resolve());
  const mainRef = useRef(null);
  const previousPage = useRef(null);
  const clearSession = useCallback(() => {
    sessionVersion.current += 1;
    setPartner(null); setRequests([]); setQuery("");
    setDrafts({}); setStatusNotice(null); setLogoutError("");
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
    setLoggingOut(true); setLogoutError("");
    try {
      await settingsWrites.current;
      await api("/api/partner/logout", { method:"POST" });
      clearSession();
    }
    catch (error) { setLogoutError(error.message); }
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
  const activeSection = section || "requests";
  const showLanding = !partner && !loading;
  useLayoutEffect(() => {
    if (!showLanding) return;
    onLandingChange(true);
    return () => onLandingChange(false);
  }, [showLanding, onLandingChange]);

  if (!partner) {
    return loading
      ? <main className="partner-loading" role="status" aria-label="Загрузка кабинета"><span className="app-loader-spinner" aria-hidden="true" /></main>
      : <PartnerLogin onLogin={refresh} error={error} onRetry={refresh} CountrySelect={CountrySelect} FaqList={FaqList} />;
  }

  return <>
    <header className="site-header partner-header">
      <div className="header-inner">
        <div className="partner-header-brand">
          <PartnerLink className="wordmark" href="/partner" navigate={navigate} aria-label="ABCars — к заявкам"><SiteLogo /></PartnerLink>
          <span className="partner-header-badge">Партнёр</span>
        </div>
        <nav className="partner-header-nav" aria-label="Кабинет партнёра">
          {partnerNavigation.map(([key, href, label]) => (
            <PartnerLink key={key} href={href} navigate={navigate} aria-current={activeSection === key ? (requestId ? "location" : "page") : undefined}>{label}</PartnerLink>
          ))}
        </nav>
        <PartnerHeaderMenu onLogout={logout} loggingOut={loggingOut} logoutError={logoutError} />
      </div>
    </header>
    <PartnerClock>{section === "settings" ? (
      <PartnerSettingsPage mainRef={mainRef} onUnauthorized={clearSession} settingsWrites={settingsWrites} sessionVersion={sessionVersion} SelectField={CountrySelect} />
    ) : section === "help" ? (
      <PartnerHelpPage mainRef={mainRef} />
    ) : requestId ? (
      <PartnerRequestPage mainRef={mainRef} item={requests.find((item) => item.id === requestId)} loading={loading} error={error} navigate={navigate} SelectField={SelectField} onSave={saveRequest} pendingUpdates={pendingUpdates} statusNotice={statusNotice} draft={drafts[requestId]} onDraftChange={(note) => setDrafts((current) => ({ ...current, [requestId]:note }))} />
    ) : (
      <PartnerDashboard mainRef={mainRef} requests={previewEmpty ? [] : requests} loading={loading} error={error} navigate={navigate} SelectField={SelectField} query={query} setQuery={updateQuery} onSave={saveRequest} pendingUpdates={pendingUpdates} statusNotice={statusNotice} />
    )}</PartnerClock>
  </>;
}

const profileFields = [
  ["companyName", "Название компании"],
  ["officeAddress", "Адрес офиса"],
  ["workingHours", "Время работы"],
  ["contactName", "Контактное лицо"],
];
const emptyTime = "unset";
const workingTimeOptions = [emptyTime, ...Array.from({ length:48 }, (_, index) =>
  `${String(Math.floor(index / 2)).padStart(2, "0")}:${index % 2 ? "30" : "00"}`), "24:00"];

function PartnerWorkingHours({ value, onChange, SelectField, disabled }) {
  const labelId = useId();
  const times = readPartnerWorkingTimes(value).map((time) => time || emptyTime);
  return <div className="partner-working-hours" role="group" aria-labelledby={labelId}>
    <span id={labelId}>Время работы</span>
    <div className="partner-working-hours-controls">
      {["С", "До"].map((label, index) => {
        const selected = times[index];
        const opposite = times[1 - index];
        const options = workingTimeOptions.includes(selected) ? workingTimeOptions : [emptyTime, ...[...workingTimeOptions.slice(1), selected].sort()];
        return <SelectField key={label} className="partner-settings-time-select" label={`Время работы ${label.toLowerCase()}`} value={selected}
            options={options} disabled={disabled}
            formatOption={(time) => time === emptyTime ? "Не указано" : time}
            triggerPrefix={selected === emptyTime ? undefined : label}
            isOptionDisabled={(time) => time !== emptyTime && (index === 0
              ? time >= (opposite === emptyTime ? "24:00" : opposite)
              : time <= (opposite === emptyTime ? "00:00" : opposite))}
            onChange={(time) => {
              const next = times.map((current, slot) => (slot === index ? time : current));
              onChange(next.every((current) => current === emptyTime) ? "" : next.map((current) => current === emptyTime ? "" : current).join("–"));
            }} />;
      })}
    </div>
    {value && times.every((time) => time === emptyTime) && <span className="partner-working-hours-legacy">{value}</span>}
  </div>;
}
const contactFields = ["contactPhone", "notificationEmail", "notificationTelegram"];
const contactFieldErrors = {
  contactPhone:"Проверьте номер телефона.",
  notificationEmail:"Проверьте адрес email.",
};
const settingsFieldKeys = [...profileFields.map(([key]) => key), ...contactFields];
const notificationChannels = [
  {
    key:"notifyTelegram",
    title:"Получать уведомления в Telegram",
    description:"Новые заявки будут приходить прямо в Telegram, чтобы вы могли быстрее ответить клиентам.",
    image:"/social/contact-telegram-256.png",
  },
  {
    key:"notifyEmail",
    title:"Получать уведомления на email",
    description:"Получайте новые заявки на почту и возвращайтесь к ним, когда удобно.",
    image:"/social/contact-mail-256.png",
  },
];

function PartnerSettingsPage({ mainRef, onUnauthorized, settingsWrites, sessionVersion, SelectField }) {
  const [saved, setSaved] = useState(null);
  const [draft, setDraft] = useState(null);
  const [maskedPhone, setMaskedPhone] = useState(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState(false);
  const [saveState, setSaveState] = useState("idle");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const settingsSession = useRef(sessionVersion.current);
  const notificationInputs = useRef({});
  const contactAnimations = useRef([]);
  const telegramCaret = useRef(null);
  const savingData = saveState === "saving";
  useLayoutEffect(() => {
    const caret = telegramCaret.current;
    telegramCaret.current = null;
    const input = notificationInputs.current.notificationTelegram;
    if (caret !== null && document.activeElement === input) input.setSelectionRange(caret, caret);
  }, [draft]);
  useEffect(() => {
    if (saveState !== "saved") return;
    const timeout = setTimeout(() => setSaveState("idle"), 1500);
    return () => clearTimeout(timeout);
  }, [saveState]);
  useEffect(() => {
    const controller = new AbortController();
    settingsWrites.current.then(() => api("/api/partner/settings", { signal:controller.signal })).then(({ settings }) => {
      if (controller.signal.aborted) return;
      setSaved(settings);
      setDraft(settings);
      setMaskedPhone(settings.contactPhone ? readPartnerPhone(settings.contactPhone) : readPhoneInput(""));
    }).catch((failure) => {
      if (controller.signal.aborted) return;
      if (failure.status === 401) onUnauthorized();
      else setError("Не удалось загрузить настройки.");
    });
    return () => controller.abort();
  }, [loadAttempt, onUnauthorized, settingsWrites]);
  const save = (values) => {
    const request = settingsWrites.current.then(() => {
      if (settingsSession.current !== sessionVersion.current) return null;
      return api("/api/partner/settings", {
        method:"PATCH",
        keepalive:true,
        headers:{ "content-type":"application/json" },
        body:JSON.stringify(values),
      });
    }).then((result) => {
      if (!result || settingsSession.current !== sessionVersion.current) return false;
      const updates = Object.fromEntries(Object.keys(values).map((key) => [key, result.settings[key]]));
      setSaved((current) => ({ ...current, ...updates }));
      setNotice("Настройки сохранены");
      return true;
    }).catch((failure) => {
      if (settingsSession.current === sessionVersion.current) {
        if (failure.status === 401) onUnauthorized();
        else setError(failure.message);
      }
      return false;
    });
    settingsWrites.current = request;
    return request;
  };
  const normalizeField = (key, value) => {
    if (key === "workingHours" && partnerWorkingHoursInvalid(value.trim())) return null;
    if (key === "contactPhone" && maskedPhone && value) {
      const parsed = readPhoneInput(value, maskedPhone.country);
      const complete = parsed && completePhoneNumber(parsed);
      return complete ? `+${complete}` : null;
    }
    return contactFields.includes(key) ? normalizePartnerSettingsContact(key, value) : value.trim();
  };
  const edit = (key, value) => {
    setDraft((current) => ({ ...current, [key]:value }));
    setSaveState((current) => current === "saved" ? "idle" : current);
    setNotice("");
    setError("");
  };
  const editTelegram = (event) => {
    const input = event.currentTarget;
    const value = input.value.trimStart();
    const link = /^@?(?:https?:\/\/)?t\.me\//i.test(value)
      ? normalizeField("notificationTelegram", value.replace(/^@/, "")) : null;
    const formatted = link || (!value || value.startsWith("@") ? value : `@${value}`);
    if (!link && formatted !== input.value && input.selectionStart !== null) {
      telegramCaret.current = Math.max(0, input.selectionStart + formatted.length - input.value.length);
    }
    edit("notificationTelegram", formatted);
  };
  const finishEdit = (key, value) => {
    const errorMessage = contactFieldErrors[key];
    if (errorMessage && normalizeField(key, value) === null) setError(errorMessage);
  };
  const fieldProps = (key) => ({
    value:draft[key] ?? "",
    onChange:(event) => edit(key, event.target.value),
    onBlur:(event) => finishEdit(key, event.target.value),
  });
  const toggleNotification = async (key, checked) => {
    const contactKey = PARTNER_NOTIFICATION_CONTACTS[key];
    const contact = normalizeField(contactKey, draft[contactKey] ?? "");
    if (checked && (!contact || contact !== normalizeField(contactKey, saved[contactKey] ?? ""))) {
      const input = notificationInputs.current[contactKey];
      setNotice(key === "notifyEmail" ? "Сначала укажите и сохраните email." : "Сначала укажите и сохраните Telegram.");
      if (!input) return;
      input.focus({ preventScroll:true });
      input.scrollIntoView({ block:"nearest", behavior:"instant" });
      contactAnimations.current.forEach((animation) => animation.cancel());
      const backgroundColor = getComputedStyle(input).backgroundColor;
      contactAnimations.current = [input.animate([
        { backgroundColor }, { backgroundColor:"color-mix(in srgb, var(--accent) 17%, var(--filter-field-bg))", offset:.2 },
        { backgroundColor },
      ], { duration:800, easing:"ease-out" })];
      if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        contactAnimations.current.push(input.animate(
          [0, -4, 4, -3, 2, 0].map((offset) => ({ transform:`translateX(${offset}px)` })),
          { duration:320, easing:"ease-out" },
        ));
      }
      return;
    }
    setPending(true);
    setError("");
    setNotice("");
    await save({ [key]:checked });
    setPending(false);
  };
  const fields = draft && settingsFieldKeys.map((key) => [key, normalizeField(key, draft[key] ?? "")]);
  const [workingFrom, workingUntil] = readPartnerWorkingTimes(draft?.workingHours ?? "");
  const changedFields = fields?.filter(([key, value]) => value !== normalizeField(key, saved[key] ?? ""));
  const canSaveData = workingFrom && workingUntil && fields.every(([, value]) => value !== null) && changedFields.length > 0;
  const saveLabel = savingData ? "Сохраняем…" : saveState === "saved" ? "Сохранено" : "Сохранить данные";
  const saveData = async () => {
    if (saveState !== "idle" || !canSaveData) return;
    setSaveState("saving");
    setError("");
    setNotice("");
    const success = await save(Object.fromEntries(changedFields));
    setSaveState(success ? "saved" : "idle");
  };

  return <main ref={mainRef} className="partner-page page-width" aria-busy={!draft && !error}>
    <h1 className="visually-hidden" tabIndex={-1}>Настройки аккаунта</h1>
    {error && <p className="partner-error" role="alert">{error}</p>}
    {!draft && (error
      ? <button type="button" className="secondary" onClick={() => { setError(""); setLoadAttempt((attempt) => attempt + 1); }}>Повторить</button>
      : <span className="app-loader-spinner" role="status" aria-label="Загрузка настроек" />)}
    {draft && <div className="partner-settings-sections">
      <form className="partner-settings-panel partner-settings-fields" onSubmit={(event) => { event.preventDefault(); void saveData(); }}>
        <fieldset disabled={savingData}>
          {profileFields.map(([key, label]) => key === "workingHours" ? (
            <PartnerWorkingHours key={key} value={draft[key] ?? ""} onChange={(value) => edit(key, value)} SelectField={SelectField} disabled={savingData} />
          ) : <label key={key}>{label}
            <input type="text" maxLength={120} {...fieldProps(key)} />
          </label>)}
          {maskedPhone ? <PhoneField label="Номер телефона" required={false} value={maskedPhone}
            onChange={(next) => {
              setMaskedPhone(next);
              edit("contactPhone", next.national ? `${phoneCountry(next.country).code}${next.national}` : "");
            }}
            onBlur={() => finishEdit("contactPhone", draft.contactPhone ?? "")} /> : <label>Номер телефона
            <input type="tel" autoComplete="tel" maxLength={40} {...fieldProps("contactPhone")} />
          </label>}
          <label>Email
            <input ref={(input) => { notificationInputs.current.notificationEmail = input; }} type="email" autoComplete="email" maxLength={254} {...fieldProps("notificationEmail")} />
          </label>
          <label>Telegram
            <input ref={(input) => { notificationInputs.current.notificationTelegram = input; }} type="text" autoCapitalize="none" spellCheck={false} maxLength={55} placeholder="@username" {...fieldProps("notificationTelegram")} onChange={editTelegram} />
          </label>
          <button className="primary partner-settings-save" type="submit" disabled={saveState !== "idle" || !canSaveData}>{saveLabel}</button>
        </fieldset>
      </form>
      {notificationChannels.map(({ key, title, description, image }) => (
        <section className="partner-settings-panel partner-notification-card" data-channel={key} aria-labelledby={`${key}-title`} key={key}>
          <label className="quick-view-toggle partner-notification-toggle">
            <img className="partner-notification-art" src={appHref(image)} width={256} height={256} alt="" decoding="async" />
            <span className="partner-notification-copy">
              <span className="partner-notification-title" role="heading" aria-level={2} id={`${key}-title`}>{title}</span>
              <span className="partner-notification-description" id={`${key}-description`}>{description}</span>
            </span>
            <input type="checkbox" role="switch" aria-labelledby={`${key}-title`} aria-describedby={`${key}-description`} checked={Boolean(saved[key])} disabled={pending} onChange={(event) => toggleNotification(key, event.target.checked)} />
            <span className="quick-view-toggle-track" aria-hidden="true"><i /></span>
          </label>
        </section>
      ))}
    </div>}
    <span role="status" className="visually-hidden">{notice}</span>
  </main>;
}

function PartnerHelpPage({ mainRef }) {
  return <main ref={mainRef} className="partner-page page-width">
    <h1 className="visually-hidden" tabIndex={-1}>Помощь</h1>
    <section className="partner-settings-panel partner-help">
      <h2>Как работать с заявками</h2>
      <ol>
        <li>Откройте заявку и свяжитесь с клиентом по указанным контактам.</li>
        <li>Обновляйте статус по ходу работы.</li>
        <li>Сохраняйте результат и следующий шаг во внутреннем комментарии.</li>
      </ol>
      <p>По вопросам доступа и работы с заявками обратитесь к команде ABCars.</p>
      {COMPANY.phoneHref && <a href={COMPANY.phoneHref}>{COMPANY.phone}</a>}
    </section>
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

function PartnerDashboard({ mainRef, requests, loading, error, navigate, SelectField, query, setQuery, onSave, pendingUpdates, statusNotice }) {
  const listRef = useRef(null);
  const previousPositions = useRef(null);
  const groupId = useId();
  const [groupExpansion, setGroupExpansion] = useState({});
  const isGroupExpanded = (status, hasCards) =>
    groupExpansion[status] ?? (status === "new" || (hasCards && !defaultCollapsedStatuses.has(status)));
  const needle = query.trim().toLowerCase();
  const filtered = requests.flatMap((item) => {
    const customerMatch = partnerCustomerMatch(item.customer, needle);
    const matchesText = [item.car?.title, item.customer.name, item.customer.phone, item.comment, item.privateNote]
      .filter(Boolean).join(" ").toLowerCase().includes(needle);
    return customerMatch || matchesText ? [{ item, customerMatch }] : [];
  }).sort((a, b) => compareGroupedRequests(a.item, b.item));
  const grouped = new Map(needle ? [] : statusGroupOrder.map((status) => [status, []]));
  for (const entry of filtered) {
    const { status } = entry.item;
    if (!grouped.has(status)) grouped.set(status, []);
    grouped.get(status).push(entry);
  }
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
    const leaving = !isGroupExpanded(request.status, true);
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
      if (!row.isConnected || listRef.current !== list) {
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
  const resetSearch = () => {
    setQuery("");
    mainRef.current?.querySelector('input[type="search"]')?.focus({ preventScroll:true });
  };
  return <main ref={mainRef} className="partner-page page-width" aria-busy={loading}>
    {error && <p className="partner-error" role="alert">{error}</p>}
    <h1 className="visually-hidden" tabIndex={-1}>Заявки</h1>
    <div className="partner-inbox">
      <div className="partner-request-search">
        <SearchField value={query} onValueChange={setQuery} placeholder="Поиск" ariaLabel="Поиск по заявкам" />
      </div>
      <div role="status" className="visually-hidden">
        {statusNotice && `Статус «${formatStatus(statusNotice.status)}» сохранён.`}
      </div>
      {(!loading && !error || requests.length > 0) && (grouped.size ? <div className="partner-request-list" ref={listRef}>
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
        <button type="button" className="partner-reset-search" onClick={resetSearch}>Очистить поиск</button>
      </div>)}
    </div>
  </main>;
}
function PartnerLogin({ onLogin, error, onRetry, CountrySelect, FaqList }) {
  const [login, setLogin] = useState(""); const [password, setPassword] = useState("");
  const [pending, setPending] = useState(false); const [loginError, setLoginError] = useState("");
  const [registrationOpen, setRegistrationOpen] = useState(false);
  const registrationTrigger = useRef(null);
  const openRegistration = (event) => {
    registrationTrigger.current = event.currentTarget;
    setRegistrationOpen(true);
  };
  const closeRegistration = useCallback(() => setRegistrationOpen(false), []);
  const submit = async (event) => {
    event.preventDefault();
    setPending(true);
    setLoginError("");
    try {
      await api("/api/partner/login", {
        method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify({login,password}),
      });
      setPassword("");
      await onLogin();
    } catch (error) {
      setLoginError(error.message);
    } finally {
      setPending(false);
    }
  };

  return <>
    <main className="partner-login" aria-hidden={registrationOpen || undefined} inert={registrationOpen || undefined}>
      <PartnerHero>
        <section className="partner-login-card" id="partner-login" aria-labelledby="partner-login-title">
          <h2 id="partner-login-title">Вход для партнёров</h2>
          <form onSubmit={submit}>
            <label className="auth-field">
              <span>Логин</span>
              <input name="username" autoComplete="username" value={login} onChange={(event) => setLogin(event.target.value)}
                maxLength={64} required disabled={pending} autoCapitalize="none" spellCheck={false} />
            </label>
            <PasswordField label="Пароль" value={password} onChange={(event) => setPassword(event.target.value)}
              autoComplete="current-password" required disabled={pending} />
            {loginError && <p className="partner-error" role="alert">{loginError}</p>}
            <button className="primary" type="submit" disabled={pending}>{pending ? "Входим…" : "Войти в кабинет"}</button>
          </form>
          <button className="partner-register-link" type="button" onClick={openRegistration}>Зарегистрироваться</button>
          {error && <div className="partner-error" role="alert">{error}<button type="button" onClick={onRetry}>Повторить</button></div>}
        </section>
      </PartnerHero>
      <PartnerProgram onRegister={openRegistration} FaqList={FaqList} />
    </main>
    {registrationOpen && <PartnerRegistrationModal onClose={closeRegistration} restoreFocusRef={registrationTrigger} CountrySelect={CountrySelect} />}
  </>;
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
