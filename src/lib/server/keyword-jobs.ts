// Keyword runs: one in-memory worker with a durable SQLite journal. A run is a
// list of up to 20,000 keywords split into batches of 1,000; each batch costs one
// Google Ads search volume request and one Labs keyword difficulty request.
import { randomUUID } from 'node:crypto';
import type { Db } from './db';
import { indexCheckCredentials, IndexProviderError, type IndexCheckCredentials } from './index-check-providers';
import { requestCountries, requestKeywordDifficulty, requestSearchVolume, type Fetch } from './keyword-providers';
import { batchKeywords, COUNTRIES_TTL_MS, createKeywordRun, getCachedCountries, getKeywordRun, listKeywordRuns,
  recentKeywords, recoverKeywordRuns, saveCachedCountries, saveDifficultyBatch, saveVolumeBatch, setBatchStatus,
  updateKeywordRun } from './keyword-store';
import { isNormalizedKeyword, KEYWORD_BATCH, KEYWORD_RUN_CAP, type KeywordCountry, type KeywordRunState,
  type KeywordRunSummary } from '$lib/utils/keywords';

export const NOT_CONFIGURED = 'DataForSEO не настроен: добавь API Login и Password в настройках проверки индексации';
/** A problem with the request itself; its text is safe to show. Anything else is an internal failure. */
export class KeywordInputError extends Error {}
/** Client-made id of one start attempt: repeating the same start returns the run it created. */
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BUSY = 'Уже идёт проверка ключей. Дождись завершения или останови её';
const DAY = 24 * 60 * 60_000;

function abortableSleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

export interface KeywordJobOptions {
  fetch?: Fetch;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Gap between Google Ads calls: the account allows 12 per minute. */
  paceMs?: number;
  /** Extra attempts for a transient failure (network, timeout, 5xx, rate limit). */
  retries?: number;
  retryDelayMs?: number;
  timeoutMs?: number;
  batchSize?: number;
}

export interface KeywordRunInput {
  keywords: unknown;
  locationCode: unknown;
  languageCode: unknown;
  skipRecentDays: unknown;
}

export interface KeywordPlan {
  keywords: string[];
  country: KeywordCountry;
  language: { code: string; name: string };
  skipRecentDays: number | null;
  recent: Set<string>;
  toCheck: number;
  batches: number;
  requests: number;
}

interface ActiveRun {
  id: string;
  controller: AbortController;
  cancelled: boolean;
  nextRequestAt: number | null;
  retrying: string | null;
  done?: Promise<void>;
}

/** The configured DataForSEO pair, or null; shared with index checks. */
export function dataForSeoCredentials(database: Db): IndexCheckCredentials | null {
  try { return indexCheckCredentials(database, 'dataforseo'); } catch { return null; }
}

class NotSent extends Error {}
/** Failures after which DataForSEO may or may not have charged the request. */
const UNKNOWN_OUTCOME = new Set<string>(['timeout', 'network']);

export class KeywordJobs {
  private active: ActiveRun | null = null;
  private lastAdsCallAt = Number.NEGATIVE_INFINITY;
  private refreshing: Promise<KeywordCountry[]> | null = null;
  private fetch: Fetch | undefined;
  private now: () => number;
  private sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private paceMs: number;
  private retries: number;
  private retryDelayMs: number;
  private timeoutMs: number;
  private batchSize: number;

  constructor(options: KeywordJobOptions = {}) {
    this.fetch = options.fetch;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? abortableSleep;
    this.paceMs = options.paceMs ?? 5500;
    this.retries = options.retries ?? 2;
    this.retryDelayMs = options.retryDelayMs ?? 15_000;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.batchSize = options.batchSize ?? KEYWORD_BATCH;
  }

  /** Cached Labs countries; refreshed from DataForSEO when missing or older than 30 days. */
  async countries(database: Db): Promise<{ countries: KeywordCountry[]; fetchedAt: number | null; error?: string }> {
    const cached = getCachedCountries(database);
    if (cached && this.now() - cached.fetchedAt < COUNTRIES_TTL_MS) return cached;
    const credentials = dataForSeoCredentials(database);
    if (!credentials) return cached ?? { countries: [], fetchedAt: null, error: NOT_CONFIGURED };
    this.refreshing ??= requestCountries(credentials, { fetch: this.fetch }).finally(() => { this.refreshing = null; });
    try {
      const countries = await this.refreshing;
      if (!countries.length) throw new IndexProviderError('provider', 'DataForSEO не вернул список стран');
      const fetchedAt = this.now();
      saveCachedCountries(database, countries, fetchedAt);
      return { countries, fetchedAt };
    } catch (e) {
      const message = e instanceof IndexProviderError ? e.message : 'Не удалось получить список стран DataForSEO';
      return cached ? { ...cached, error: message } : { countries: [], fetchedAt: null, error: message };
    }
  }

  /** Validates a list exactly as it would be started; no provider calls. */
  plan(database: Db, input: KeywordRunInput): KeywordPlan {
    const { keywords } = input;
    if (!Array.isArray(keywords) || keywords.length === 0) throw new KeywordInputError('Список ключей пуст');
    if (keywords.length > KEYWORD_RUN_CAP) throw new KeywordInputError('Больше 20 000 ключей в одном запуске: раздели список');
    if (!keywords.every(isNormalizedKeyword) || new Set(keywords).size !== keywords.length) {
      throw new KeywordInputError('Список не прошёл проверку: подготовь его заново');
    }
    const countries = getCachedCountries(database)?.countries ?? [];
    const country = countries.find((c) => c.code === input.locationCode);
    const language = country?.languages.find((l) => l.code === input.languageCode);
    if (!country || !language) throw new KeywordInputError('Выбери страну и язык из списка');
    const days = input.skipRecentDays;
    if (days !== null && (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 365)) {
      throw new KeywordInputError('Срок для недавно проверенных ключей: от 1 до 365 дней');
    }
    const recent = days === null ? new Set<string>()
      : recentKeywords(database, keywords, { locationCode: country.code, languageCode: language.code }, this.now() - days * DAY);
    const toCheck = keywords.length - recent.size;
    const batches = Math.ceil(toCheck / this.batchSize);
    return { keywords, country, language, skipRecentDays: days, recent, toCheck, batches, requests: batches * 2 };
  }

  start(database: Db, input: KeywordRunInput & { confirmed?: unknown; expectedToCheck?: unknown; requestId?: unknown }): KeywordRunSummary {
    this.recover(database);
    if (input.confirmed !== true) throw new KeywordInputError('Подтверди запуск платной проверки');
    const requestId = typeof input.requestId === 'string' && REQUEST_ID.test(input.requestId) ? input.requestId : null;
    if (input.requestId !== undefined && !requestId) throw new KeywordInputError('Некорректный запрос');
    // A retried start (timeout, lost response) must not pay for the same list twice.
    if (requestId) { const existing = this.get(database, requestId); if (existing) return existing; }
    if (this.active) throw new KeywordInputError(BUSY);
    const credentials = dataForSeoCredentials(database);
    if (!credentials) throw new KeywordInputError(NOT_CONFIGURED);
    const plan = this.plan(database, input);
    if (input.expectedToCheck !== plan.toCheck) throw new KeywordInputError('Данные изменились с момента подготовки. Подготовь список заново');
    const run = createKeywordRun(database, {
      id: requestId ?? randomUUID(), locationCode: plan.country.code, locationName: plan.country.name,
      languageCode: plan.language.code, languageName: plan.language.name, startedAt: this.now(),
      keywords: plan.keywords, recent: plan.recent, batchSize: this.batchSize, options: { skipRecentDays: plan.skipRecentDays }
    }); // Must succeed before any paid request is sent.
    const active: ActiveRun = { id: run.id, controller: new AbortController(), cancelled: false, nextRequestAt: null, retrying: null };
    this.active = active;
    active.done = this.execute(database, run, credentials, active);
    return this.get(database, run.id)!;
  }

  get(database: Db, id: string): KeywordRunSummary | null {
    this.recover(database);
    const run = getKeywordRun(database, id);
    if (!run) return null;
    if (this.active?.id === id) { run.nextRequestAt = this.active.nextRequestAt; run.retrying = this.active.retrying; }
    return run;
  }

  /** The run in progress, if any. */
  current(database: Db): KeywordRunSummary | null {
    return this.active ? this.get(database, this.active.id) : null;
  }

  cancel(database: Db, id: string): KeywordRunSummary | null {
    if (this.active?.id === id) { this.active.cancelled = true; this.active.controller.abort(); }
    return this.get(database, id);
  }

  history(database: Db): KeywordRunSummary[] {
    this.recover(database);
    return listKeywordRuns(database);
  }

  async whenSettled(): Promise<void> { await this.active?.done; }

  private recover(database: Db) {
    recoverKeywordRuns(database, new Set(this.active ? [this.active.id] : []), this.now());
  }

  /** Settles on stop or after a hard deadline even if the transport ignores the abort signal. */
  private async bounded<T>(call: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
    const attempt = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined, onAbort = () => {};
    const guard = new Promise<never>((_resolve, reject) => {
      onAbort = () => { reject(new IndexProviderError('cancelled', 'Запрос прерван; результат и списание неизвестны')); attempt.abort(); };
      if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => {
        reject(new IndexProviderError('timeout', 'Истекло время ожидания сервиса; результат и списание неизвестны'));
        attempt.abort();
      }, this.timeoutMs + 10_000);
    });
    try { return await Promise.race([call(AbortSignal.any([signal, attempt.signal])), guard]); }
    finally { clearTimeout(timer); signal.removeEventListener('abort', onAbort); }
  }

  /** One paid call: pacing, a journal entry before sending, bounded retries of transient failures. */
  private async paid<T>(active: ActiveRun, googleAds: boolean, journal: (attempt: number) => void, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const { signal } = active.controller;
    for (let attempt = 0; ; attempt++) {
      try {
        if (googleAds) {
          const wait = this.lastAdsCallAt + this.paceMs - this.now();
          if (wait > 0) { active.nextRequestAt = this.now() + wait; await this.sleep(wait, signal); }
        }
      } catch { throw new NotSent(); }
      if (active.cancelled) throw new NotSent();
      journal(attempt);
      if (googleAds) this.lastAdsCallAt = this.now();
      active.nextRequestAt = null;
      try {
        const result = await this.bounded(call, signal);
        active.retrying = null;
        return result;
      } catch (e) {
        const failure = e instanceof IndexProviderError ? e : new IndexProviderError('provider', 'Не удалось обработать ответ DataForSEO');
        active.retrying = null;
        if (active.cancelled) throw new IndexProviderError('cancelled', 'Запрос прерван; результат и списание неизвестны');
        // A timeout or a dropped connection may still be billed: sending the batch again could pay twice.
        if (!failure.retryable || UNKNOWN_OUTCOME.has(failure.code) || attempt >= this.retries) throw failure;
        active.retrying = failure.message;
        const delay = Math.max(this.retryDelayMs, failure.retryAfterMs);
        active.nextRequestAt = this.now() + delay;
        try { await this.sleep(delay, signal); } catch { throw new NotSent(); }
        if (active.cancelled) throw new NotSent();
      }
    }
  }

  private async execute(database: Db, run: KeywordRunSummary, credentials: IndexCheckCredentials, active: ActiveRun) {
    const scope = { locationCode: run.locationCode, languageCode: run.languageCode };
    let requests = 0, costUsd = 0, batchesDone = 0, failures = 0, halt = '', lastError = '';
    const save = () => updateKeywordRun(database, run.id, { requests, costUsd: Math.round(costUsd * 1e6) / 1e6, batchesDone });
    const options = { fetch: this.fetch, timeoutMs: this.timeoutMs };
    const failed = (e: unknown) => {
      if (e instanceof NotSent) return true;
      const failure = e instanceof IndexProviderError ? e : new IndexProviderError('provider', 'Не удалось обработать ответ DataForSEO');
      if (active.cancelled || failure.code === 'cancelled') return true;
      if (failure.code === 'auth' || failure.code === 'quota') { halt = failure.message; return true; }
      if (failure.code === 'rate_limit') { halt = 'DataForSEO: лимит запросов не снят после повторов. Подожди несколько минут и запусти оставшиеся ключи заново'; return true; }
      lastError = failure.message;
      if (++failures >= 3) { halt = 'Три пакета подряд завершились ошибкой. Проверь доступность DataForSEO'; return true; }
      return false;
    };
    try {
      for (let batch = 0; batch < run.batchesTotal && !active.cancelled && !halt; batch++) {
        const keywords = batchKeywords(database, run.id, batch);
        const target = { keywords, ...scope };
        let volume;
        try {
          volume = await this.paid(active, true, () => {
            requests++; setBatchStatus(database, run.id, batch, 'checking', ['pending']); save(); // Journal before the paid call.
          }, (signal) => requestSearchVolume(credentials, target, { ...options, signal }));
        } catch (e) {
          if (!(e instanceof NotSent)) setBatchStatus(database, run.id, batch, 'error', ['checking']);
          if (failed(e)) break;
          save(); continue;
        }
        costUsd += volume.costUsd;
        saveVolumeBatch(database, run.id, batch, scope, keywords, volume.items, this.now());
        save();
        let difficulty;
        try {
          difficulty = await this.paid(active, false, () => { requests++; save(); },
            (signal) => requestKeywordDifficulty(credentials, target, { ...options, signal }));
        } catch (e) {
          setBatchStatus(database, run.id, batch, 'partial', ['volume']);
          if (failed(e)) break;
          save(); continue;
        }
        costUsd += difficulty.costUsd;
        saveDifficultyBatch(database, run.id, batch, scope, keywords, difficulty.items, this.now());
        batchesDone++; failures = 0;
        save();
      }
    } catch {
      halt = 'Не удалось сохранить результаты в базе; проверка остановлена';
    } finally {
      try {
        database.transaction(() => {
          database.prepare("UPDATE keyword_run_items SET status = CASE status WHEN 'pending' THEN 'skipped' WHEN 'checking' THEN 'error' ELSE 'partial' END WHERE run_id = ? AND status IN ('pending', 'checking', 'volume')").run(run.id);
          const counts = Object.fromEntries((database.prepare('SELECT status, COUNT(*) AS n FROM keyword_run_items WHERE run_id = ? GROUP BY status')
            .all(run.id) as { status: string; n: number }[]).map((r) => [r.status, r.n]));
          const unfinished = (counts.error ?? 0) + (counts.partial ?? 0) + (counts.skipped ?? 0);
          const state: KeywordRunState = active.cancelled ? 'cancelled' : unfinished === 0 ? 'completed'
            : (counts.done ?? 0) + (counts.partial ?? 0) > 0 ? 'partial' : 'failed';
          const stopReason = halt || (active.cancelled ? 'Проверка остановлена пользователем' : state !== 'completed' && lastError ? `Часть пакетов не обработана: ${lastError}` : null);
          updateKeywordRun(database, run.id, { state, requests, costUsd: Math.round(costUsd * 1e6) / 1e6, batchesDone, finishedAt: this.now(), stopReason });
        })();
      } catch { /* Recovery closes the run as interrupted on the next read. */ }
      if (this.active === active) this.active = null;
    }
  }
}

export const keywordJobs = new KeywordJobs();
