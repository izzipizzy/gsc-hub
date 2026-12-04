// DataForSEO keyword data: Google Ads search volume, Labs keyword difficulty and
// the Labs country/language list. Requests carry the API login in a Basic header;
// neither errors nor provider bodies are ever echoed back to the page.
import { dataForSeoAuthorization, dfsError, httpStatusError, IndexProviderError, readResponse,
  type IndexCheckCredentials } from './index-check-providers';
import type { KeywordCountry } from '$lib/utils/keywords';

export const DATAFORSEO_API = 'https://api.dataforseo.com';
export const SEARCH_VOLUME_PATH = '/v3/keywords_data/google_ads/search_volume/live';
export const KEYWORD_DIFFICULTY_PATH = '/v3/dataforseo_labs/google/bulk_keyword_difficulty/live';
export const LOCATIONS_PATH = '/v3/dataforseo_labs/locations_and_languages';
/** A thousand keywords with monthly history is under 1 MB; leave headroom. */
const RESPONSE_LIMIT = 8 * 1024 * 1024;

export type Fetch = typeof fetch;
export interface CallOptions { signal?: AbortSignal; fetch?: Fetch; timeoutMs?: number }
export interface KeywordTarget { keywords: string[]; locationCode: number; languageCode: string }

export interface VolumeItem {
  keyword: string;
  searchVolume: number | null;
  competition: string | null;
  competitionIndex: number | null;
  cpc: number | null;
  lowBid: number | null;
  highBid: number | null;
  monthly: [string, number | null][];
}
export interface DifficultyItem { keyword: string; keywordDifficulty: number | null }
export interface Priced<T> { costUsd: number; items: T[] }

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
function whole(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number | null {
  const n = finite(value);
  return n === null || n < min || n > max ? null : Math.round(n);
}
function levelFromIndex(index: number): string {
  return index < 34 ? 'LOW' : index < 67 ? 'MEDIUM' : 'HIGH';
}
function cost(data: any): number {
  const top = finite(data?.cost);
  if (top !== null && top >= 0) return top;
  return (Array.isArray(data?.tasks) ? data.tasks : []).reduce((sum: number, task: any) => sum + Math.max(0, finite(task?.cost) ?? 0), 0);
}

/** The single task of a live call, after both envelope checks. */
function liveTask(data: any): any {
  if (!data || typeof data !== 'object') throw new IndexProviderError('provider', 'DataForSEO: неизвестный формат ответа');
  if (data.status_code !== 20000) throw dfsError(Number(data.status_code));
  const task = Array.isArray(data.tasks) && data.tasks.length === 1 ? data.tasks[0] : null;
  if (!task || typeof task !== 'object') throw new IndexProviderError('provider', 'DataForSEO: отсутствует результат задачи');
  if (task.status_code === 40102) return { ...task, result: [] }; // "No search results": nothing to store, not a failure.
  if (task.status_code !== 20000) throw dfsError(Number(task.status_code));
  return task;
}

function monthly(raw: unknown): [string, number | null][] {
  if (!Array.isArray(raw)) return [];
  const byMonth = new Map<string, number | null>();
  for (const entry of raw) {
    const year = whole(entry?.year, 2000, 2100), month = whole(entry?.month, 1, 12);
    if (year === null || month === null) continue;
    byMonth.set(`${year}-${String(month).padStart(2, '0')}`, whole(entry?.search_volume));
  }
  return [...byMonth].sort(([a], [b]) => a.localeCompare(b)).slice(-48);
}

/** Google Ads search volume items. Volume is null when Google has no data for a keyword. */
export function parseSearchVolume(data: unknown): Priced<VolumeItem> {
  const task = liveTask(data);
  const result = task.result ?? [];
  if (!Array.isArray(result)) throw new IndexProviderError('provider', 'DataForSEO: неполный ответ задачи');
  const items: VolumeItem[] = [];
  for (const raw of result) {
    if (!raw || typeof raw.keyword !== 'string') continue;
    let competitionIndex = whole(raw.competition_index, 0, 100);
    let competition: string | null = null;
    if (typeof raw.competition === 'string') {
      const level = raw.competition.toUpperCase();
      competition = ['LOW', 'MEDIUM', 'HIGH'].includes(level) ? level : null;
    } else {
      // Older responses carry competition as a 0..1 share instead of a level.
      const share = finite(raw.competition);
      if (share !== null && share >= 0 && share <= 1) {
        competitionIndex ??= Math.round(share * 100);
        competition = levelFromIndex(Math.round(share * 100));
      }
    }
    if (competition === null && competitionIndex !== null) competition = levelFromIndex(competitionIndex);
    items.push({
      keyword: raw.keyword,
      searchVolume: whole(raw.search_volume),
      competition,
      competitionIndex,
      cpc: finite(raw.cpc),
      lowBid: finite(raw.low_top_of_page_bid),
      highBid: finite(raw.high_top_of_page_bid),
      monthly: monthly(raw.monthly_searches)
    });
  }
  return { costUsd: cost(data), items };
}

/** Labs keyword difficulty items (0..100, null when Labs has no estimate). */
export function parseKeywordDifficulty(data: unknown): Priced<DifficultyItem> {
  const task = liveTask(data);
  const result = Array.isArray(task.result) ? task.result[0] : null;
  if (task.result !== null && !Array.isArray(task.result)) throw new IndexProviderError('provider', 'DataForSEO: неполный ответ задачи');
  const raw = result?.items ?? [];
  if (!Array.isArray(raw)) throw new IndexProviderError('provider', 'DataForSEO: неполный ответ задачи');
  const items = raw.filter((item: any) => item && typeof item.keyword === 'string')
    .map((item: any) => ({ keyword: item.keyword, keywordDifficulty: whole(item.keyword_difficulty, 0, 100) }));
  return { costUsd: cost(data), items };
}

/** Countries with their Google languages, sorted by name. */
export function parseLocations(data: unknown): KeywordCountry[] {
  const task = liveTask(data);
  if (!Array.isArray(task.result)) throw new IndexProviderError('provider', 'DataForSEO: неполный ответ задачи');
  const countries: KeywordCountry[] = [];
  for (const raw of task.result) {
    if (raw?.location_type !== 'Country') continue;
    const code = whole(raw.location_code, 1, 99_999_999);
    if (code === null || typeof raw.location_name !== 'string') continue;
    const languages = (Array.isArray(raw.available_languages) ? raw.available_languages : [])
      .filter((l: any) => typeof l?.language_code === 'string' && typeof l?.language_name === 'string' &&
        (!Array.isArray(l.available_sources) || l.available_sources.includes('google')))
      .map((l: any) => ({ code: l.language_code as string, name: l.language_name as string }))
      .sort((a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name));
    if (!languages.length) continue;
    countries.push({ code, name: raw.location_name, iso: typeof raw.country_iso_code === 'string' ? raw.country_iso_code : '', languages });
  }
  return countries.sort((a, b) => a.name.localeCompare(b.name));
}

/** One DataForSEO call with a timeout; resolves with the parsed JSON envelope. */
export async function dataForSeoCall(credentials: Pick<IndexCheckCredentials, 'login' | 'secret'>, path: string,
  body: unknown, options: CallOptions = {}): Promise<unknown> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  try {
    const response = await (options.fetch ?? fetch)(`${DATAFORSEO_API}${path}`, {
      method: body === undefined ? 'GET' : 'POST', signal, redirect: 'error',
      headers: { Authorization: dataForSeoAuthorization(credentials), 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw httpStatusError(response);
    }
    const text = await readResponse(response, RESPONSE_LIMIT);
    try { return JSON.parse(text); } catch { throw new IndexProviderError('provider', 'DataForSEO: ответ не является JSON'); }
  } catch (e) {
    if (e instanceof IndexProviderError) throw e;
    if (options.signal?.aborted) throw new IndexProviderError('cancelled', 'Запрос прерван; результат и списание неизвестны');
    if (timeout.aborted) throw new IndexProviderError('timeout', `DataForSEO не ответил за ${Math.round(timeoutMs / 1000)} с; результат и списание неизвестны`);
    // Never echo fetch errors: they can carry request details.
    throw new IndexProviderError('network', 'Не удалось получить ответ DataForSEO');
  }
}

function taskBody(target: KeywordTarget) {
  return [{ keywords: target.keywords, location_code: target.locationCode, language_code: target.languageCode }];
}

export async function requestSearchVolume(credentials: IndexCheckCredentials, target: KeywordTarget, options?: CallOptions) {
  return parseSearchVolume(await dataForSeoCall(credentials, SEARCH_VOLUME_PATH, taskBody(target), options));
}

export async function requestKeywordDifficulty(credentials: IndexCheckCredentials, target: KeywordTarget, options?: CallOptions) {
  return parseKeywordDifficulty(await dataForSeoCall(credentials, KEYWORD_DIFFICULTY_PATH, taskBody(target), options));
}

export async function requestCountries(credentials: IndexCheckCredentials, options?: CallOptions) {
  return parseLocations(await dataForSeoCall(credentials, LOCATIONS_PATH, undefined, { timeoutMs: 30_000, ...options }));
}

const loose = (keyword: string) => keyword.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * Provider items keyed by the keyword that was asked. Google lowercases keywords
 * and may tidy symbols, so an exact match wins and a letters-and-digits match is
 * the fallback. Items for keywords nobody asked about are ignored.
 */
export function matchToRequested<T extends { keyword: string }>(requested: string[], items: T[]): Map<string, T> {
  const matched = new Map<string, T>();
  const asked = new Set(requested);
  for (const item of items) {
    const exact = item.keyword.toLowerCase();
    if (asked.has(exact) && !matched.has(exact)) matched.set(exact, item);
  }
  // Google merges near-duplicates ("big-bass" and "big bass") into one item: every
  // requested keyword still without an answer takes the item that matches it loosely.
  const byLooseItem = new Map<string, T>();
  for (const item of items) { const key = loose(item.keyword); if (key && !byLooseItem.has(key)) byLooseItem.set(key, item); }
  for (const keyword of requested) {
    if (matched.has(keyword)) continue;
    const key = loose(keyword), item = key ? byLooseItem.get(key) : undefined;
    if (item) matched.set(keyword, item);
  }
  return matched;
}
