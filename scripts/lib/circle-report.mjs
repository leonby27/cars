import { encarCanRetry } from './encar-result.mjs';
import { encarImportReadFailures } from './circle-completion.mjs';
const labels = { che: 'Круг 1 · Che168', guazi: 'Круг 2 · Guazi', encar: 'Круг 3 · Encar' };
const count = (label, value) => Number.isFinite(value) ? `${label}: ${value.toLocaleString('ru-RU')}` : null;
const duration = ms => Number.isFinite(ms) ? `Длительность: ${Math.max(1, Math.round(ms / 60000))} мин` : null;
export function safeDiagnostic(value) {
  return String(value || '').replace(/(postgres(?:ql)?:\/\/[^:\s]+:)[^@\s]+@/gi, '$1[скрыто]@')
    .replace(/(\/bot)\d+:[A-Za-z0-9_-]+/g, '$1[скрыто]')
    .replace(/((?:token|password|authorization|cookie|secret|api[_-]?key)\s*[=:]\s*)[^\s,;]+/gi, '$1[скрыто]');
}
const errorExamples = report => {
  const errors = report?.errors || [];
  const firstByStage = ['read', 'parse', 'write'].map(stage => errors.find(item => item.stage === stage)).filter(Boolean);
  return [...firstByStage, ...errors.filter(item => !firstByStage.includes(item))].slice(0, 5);
};
export function circleSummary(source, { report, state, importReport, elapsedMs } = {}) {
  let checked, changed, added, sold, remaining, rejected, skipped, reactivated, hidden;
  if (source === 'che') {
    checked = report?.checkedThisRun; changed = report?.priceChanged ?? report?.rePriced; added = report?.added;
    sold = report?.sold; remaining = report?.remainingActive;
    reactivated = report?.reactivated;
    if (report?.mode === 'list-snapshot') hidden = report.hiddenMissing + report.hiddenPrice;
  } else if (source === 'guazi') {
    checked = state?.summary?.checked ?? state?.snapshotTotal;
    changed = state?.summary?.priceChanged; added = state?.counts?.added;
    sold = state?.counts?.unavailable; remaining = state?.summary?.remaining;
    rejected = state?.counts?.rejected;
    skipped = (state?.counts?.skipped || 0) + (state?.counts?.review || 0);
    reactivated = state?.summary?.reactivated;
    elapsedMs = state?.activeElapsedMs ?? elapsedMs;
  } else {
    checked = Number.isFinite(report?.active) ? report.active - (report.skippedProblemListings || 0) : undefined;
    changed = report?.priceChanged; sold = report?.sold;
    added = importReport?.imported ?? 0; rejected = importReport?.rejected;
    reactivated = report?.reactivated;
  }
  const skippedProblems = source === 'guazi' ? state?.summary?.skippedProblemListings
    : (report?.skippedProblemListings || 0) + (source === 'encar' ? encarImportReadFailures(importReport) : 0);
  return [
    `✅ ${labels[source]} завершён`,
    source === 'guazi' || (source === 'che' && report?.mode === 'list-snapshot') || (source === 'encar' && report?.resumedAt)
      ? 'Итоги всего круга:' : 'Итоги этого запуска:',
    count('Проверено объявлений', checked), count(source === 'guazi' && state?.summary?.priceChangeThresholdUsd === 100 ? 'Изменилось цен (от $100)' : 'Изменилось цен', changed),
    count('Добавлено', added), count('Снято с продажи', sold),
    hidden ? count('Скрыто с витрины', hidden) : null,
    source === 'encar' && report?.unverifiedUnavailable ? count('Из них недоступные карточки', report.unverifiedUnavailable) : null,
    reactivated ? count('Вернулось в продажу', reactivated) : null,
    count('Осталось в каталоге источника', remaining),
    source === 'encar' ? count('Скрыто до следующей проверки', report?.skipped) : skipped ? count('Пропущено автоматически', skipped) : null,
    source === 'encar' && report?.listShortfall ? count('Не попало в снимок выдачи', report.listShortfall) : null,
    source === 'encar' && report?.incompleteBrands?.length ? `Выдача с недобором: ${report.incompleteBrands.join(', ')}` : null,
    source === 'encar' && (report?.historyDeferred || importReport?.historyDeferred) ? count('Историю/осмотр обновить не удалось', (report?.historyDeferred || 0) + (importReport?.historyDeferred || 0)) : null,
    rejected ? count('Отклонено по правилам отбора', rejected) : null,
    skippedProblems ? count('Проблемных карточек пропущено до следующего круга', skippedProblems) : null,
    duration(elapsedMs),
  ].filter(Boolean).join('\n');
}

export function circleFailure(source, error, { report, state, importReport, cursor, elapsedMs, logTail, logPath } = {}) {
  const phases = { census: 'подсчёт марок', discovery: 'поиск машин', details: 'проверка карточек', partial: 'неполная проверка', recheck: 'автоматическая перепроверка', audit: 'проверка целостности каталога', dedupe: 'сверка дублей', complete: 'завершение' };
  const counts = state?.counts;
  const attempt = source === 'encar' ? report?.attempt : null;
  const failures = attempt || report;
  const stopped = error.code === 'ABCARS_STOPPED';
  const sourceReason = source === 'encar' ? importReport?.fatal || report?.fatal : source === 'che' ? report?.note : null;
  const reason = !stopped && sourceReason || error.message || error;
  const code = report?.failureCode || error.code;
  const restartChe = ['CHE168_BRAND_WALK_FAILED', 'CHE168_SKIPPED_BRANDS', 'CHE168_REPEATED_LIST_PRICE', 'CHE168_SNAPSHOT_WRITE_CONFLICT', 'CHE168_EMPTY_SNAPSHOT'].includes(code);
  const paused = !stopped && source === 'encar' && encarCanRetry(importReport?.fatal ? importReport : report);
  return safeDiagnostic([
    `${stopped ? '⏹' : paused ? '⏸' : '❌'} ${labels[source]} ${stopped ? 'остановлен по команде' : paused ? 'приостановлен: источник не дал подтвердить данные' : 'не завершён'}`,
    `Причина: ${String(reason).slice(0, 650)}`,
    code ? `Код ошибки: ${code}` : null,
    error.stage ? `Этап запуска: ${error.stage}` : null,
    state?.phase ? `Этап обхода: ${phases[state.phase] || state.phase}` : null,
    state?.brand ? `Последняя марка: ${state.brand}` : null,
    state?.error && !String(error.message).includes(state.error) ? `Ошибка источника: ${state.error}` : null,
    state?.accessFailure?.requestId ? `Guazi EO-LOG-UUID: ${state.accessFailure.requestId}` : null,
    report?.note !== reason && report?.note || (reason !== report?.fatal ? report?.fatal : null),
    state && (Array.isArray(state.brandsDone) || Number.isFinite(state.brandsTotal)) ? `Марок завершено: ${state.brandsDone?.length || 0} из ${state.brandsTotal ?? '?'}` : null,
    count('Сохранено проверок', counts?.checked ?? report?.checkedThisRun),
    count('Добавлено', counts?.added ?? importReport?.imported ?? report?.added),
    count(source === 'encar' && report?.resumedAt ? 'Снято с продажи за круг' : 'Снято с продажи', counts?.unavailable ?? report?.sold),
    source === 'encar' && report?.unverifiedUnavailable ? count('Из них недоступные карточки', report.unverifiedUnavailable) : null,
    count('Осталось проверить объявлений', report?.remainingListings),
    count('Завершено за этот запуск', attempt?.completed),
    source === 'encar' ? count('Скрыто до следующей проверки', report?.skipped) : null,
    source === 'encar' ? count('Историю/осмотр обновить не удалось', report?.historyDeferred) : null,
    count('Незавершённых марок', report?.remainingBrands),
    source === 'encar' && report?.listShortfall ? count('Не попало в снимок выдачи', report.listShortfall) : null,
    ['che', 'encar'].includes(source) && report?.skippedBrands?.length ? `Пропущены марки: ${report.skippedBrands.join(', ')}` : null,
    count(attempt ? 'Ошибок чтения за этот запуск' : source === 'encar' && Number.isFinite(report?.readFailed) ? 'Ошибок чтения карточек' : 'Карточек без ответа', failures?.readFailed ?? report?.unknown ?? report?.noAnswer),
    count('Ошибок разбора карточек', failures?.parseFailed),
    count('Ошибок записи в базу', failures?.writeFailed),
    failures?.responseStatuses && Object.keys(failures.responseStatuses).length ? `Ответы карточек: ${Object.entries(failures.responseStatuses).map(([status, total]) => `${status === '0' ? 'сеть/таймаут' : `HTTP ${status}`} — ${total}`).join('; ')}` : null,
    count('Оборванных разделов выдачи', report?.walk?.broken),
    source === 'encar' && report?.walk?.errors?.length ? `Ошибки выдачи: ${report.walk.errors.slice(0, 3).map(item => `${item.label}${item.status === undefined ? '' : ` (HTTP ${item.status})`}: ${item.error}`).join('; ')}` : null,
    failures?.errors?.length ? `Ошибки: ${errorExamples(failures).map(item => `${item.externalId || item.brand}: ${item.code ? `${item.code} · ` : ''}${item.error}`).join('; ')}` : null,
    duration(elapsedMs),
    source === 'guazi' && state?.status !== 'complete' ? 'Прогресс круга сохранён. Продолжение: «Продолжить 2».' : null,
    source === 'che' && cursor?.startedAt ? (restartChe
      ? 'После проверки причины запустите новый круг.'
      : 'Прогресс круга сохранён. Продолжение: «Продолжить».') : null,
    source === 'encar' && report?.remainingListings && report?.checkpointPath ? 'Очередь сохранена. Следующий запуск продолжит незавершённые карточки.' : null,
    logPath ? `Полный журнал: ${logPath}` : null,
    logTail ? `Последние записи текущего запуска:\n${safeDiagnostic(logTail).slice(-1500)}` : null,
  ].filter(Boolean).join('\n')).slice(0, 3900);
}
