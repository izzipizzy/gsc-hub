import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { openDb, type Db } from '../src/lib/server/db';
import { setConfigValue } from '../src/lib/server/config';
import { KeywordJobs } from '../src/lib/server/keyword-jobs';
import { KEYWORD_DIFFICULTY_PATH, SEARCH_VOLUME_PATH } from '../src/lib/server/keyword-providers';
import { saveCachedCountries } from '../src/lib/server/keyword-store';

let db: Db;
let now: number;
const DAY = 24 * 60 * 60_000;
const scope = { locationCode: 2616, languageCode: 'pl' };
const keywords = (n: number, prefix = 'slot') => Array.from({ length: n }, (_, i) => `${prefix} ${i}`);
const ok = (result: unknown, cost: number) => new Response(JSON.stringify({ status_code: 20000, cost, tasks: [{ status_code: 20000, cost, result }] }));
const fail = (status_code: number) => new Response(JSON.stringify({ status_code, status_message: 'provider text', tasks: [] }));

interface Call { path: string; keywords: string[]; at: number }
/** A fake DataForSEO: volume = word count * 10, difficulty = 30; records every call. */
function fakeApi(overrides: { volume?: (call: Call, n: number) => Response | Promise<Response>; kd?: (call: Call, n: number) => Response | Promise<Response> } = {}) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))[0];
    const call = { path: new URL(url).pathname, keywords: body.keywords as string[], at: now };
    calls.push(call);
    const n = calls.filter((c) => c.path === call.path).length;
    if (call.path === SEARCH_VOLUME_PATH) {
      return overrides.volume?.(call, n) ?? ok(call.keywords.map((k) => ({ keyword: k, search_volume: k.split(' ').length * 10, competition: 'LOW', competition_index: 10, cpc: 0.5,
        monthly_searches: [{ year: 2026, month: 10, search_volume: 20 }, { year: 2026, month: 11, search_volume: 30 }] })), 0.075);
    }
    if (call.path === KEYWORD_DIFFICULTY_PATH) {
      return overrides.kd?.(call, n) ?? ok([{ items: call.keywords.map((k) => ({ keyword: k, keyword_difficulty: 30 })) }], 0.0101);
    }
    throw new Error('unexpected path ' + call.path);
  });
  return { calls, fetch: fetch as unknown as typeof globalThis.fetch };
}
/** Sleeping advances the fake clock instead of waiting. */
const fastSleep = vi.fn(async (ms: number) => { now += ms; });
const jobsWith = (fetch: typeof globalThis.fetch, extra: Partial<ConstructorParameters<typeof KeywordJobs>[0]> = {}) =>
  new KeywordJobs({ fetch, now: () => now, sleep: fastSleep, retryDelayMs: 1000, ...extra });
const input = (list: string[], skipRecentDays: number | null = 30) => ({ keywords: list, ...scope, skipRecentDays });
const items = (runId: string) => db.prepare('SELECT keyword, status FROM keyword_run_items WHERE run_id = ? ORDER BY position').all(runId) as { keyword: string; status: string }[];

beforeEach(() => {
  now = 1_800_000_000_000;
  fastSleep.mockClear();
  db = openDb(':memory:');
  vi.stubEnv('DATAFORSEO_LOGIN', ''); vi.stubEnv('DATAFORSEO_PASSWORD', '');
  setConfigValue(db, 'DATAFORSEO_LOGIN', 'private-login@example.com');
  setConfigValue(db, 'DATAFORSEO_PASSWORD', 'private-secret');
  saveCachedCountries(db, [{ code: 2616, name: 'Poland', iso: 'PL', languages: [{ code: 'pl', name: 'Polish' }] }], now);
});
afterEach(() => { db.close(); vi.unstubAllEnvs(); });

describe('KeywordJobs', () => {
  it('splits a list into batches of 1000, sends volume then difficulty per batch and stores every metric', async () => {
    const api = fakeApi(), jobs = jobsWith(api.fetch), list = keywords(2500);
    const plan = jobs.plan(db, input(list));
    expect(plan).toMatchObject({ toCheck: 2500, batches: 3, requests: 6 });
    const run = jobs.start(db, { ...input(list), confirmed: true, expectedToCheck: 2500 });
    await jobs.whenSettled();
    expect(api.calls.map((c) => [c.path === SEARCH_VOLUME_PATH ? 'volume' : 'kd', c.keywords.length])).toEqual([
      ['volume', 1000], ['kd', 1000], ['volume', 1000], ['kd', 1000], ['volume', 500], ['kd', 500]
    ]);
    expect(api.calls[4].keywords[0]).toBe('slot 2000');
    const result = jobs.get(db, run.id)!;
    expect(result).toMatchObject({ state: 'completed', total: 2500, toCheck: 2500, done: 2500, batchesDone: 3, batchesTotal: 3, requests: 6, stopReason: null });
    expect(result.costUsd).toBeCloseTo(3 * 0.075 + 3 * 0.0101, 6);
    const stored = db.prepare('SELECT * FROM keyword_metrics WHERE keyword = ?').get('slot 7') as Record<string, unknown>;
    expect(stored).toMatchObject({ location_code: 2616, language_code: 'pl', search_volume: 20, keyword_difficulty: 30, competition: 'LOW', competition_index: 10, cpc: 0.5,
      monthly_json: JSON.stringify([['2026-10', 20], ['2026-11', 30]]), volume_checked_at: expect.any(Number), kd_checked_at: expect.any(Number) });
    expect((db.prepare('SELECT COUNT(*) AS n FROM keyword_metrics').get() as { n: number }).n).toBe(2500);
  });

  it('paces Google Ads calls at least 5.5 s apart, but not the difficulty calls', async () => {
    const api = fakeApi(), jobs = jobsWith(api.fetch);
    jobs.start(db, { ...input(keywords(3000)), confirmed: true, expectedToCheck: 3000 });
    await jobs.whenSettled();
    const volumeAt = api.calls.filter((c) => c.path === SEARCH_VOLUME_PATH).map((c) => c.at);
    expect(volumeAt).toHaveLength(3);
    for (let i = 1; i < volumeAt.length; i++) expect(volumeAt[i] - volumeAt[i - 1]).toBeGreaterThanOrEqual(5500);
    const kdAt = api.calls.filter((c) => c.path === KEYWORD_DIFFICULTY_PATH).map((c) => c.at);
    expect(kdAt[0]).toBe(volumeAt[0]); // no wait before the Labs call
  });

  it('keeps the pace across runs, so back-to-back lists cannot exceed the account limit', async () => {
    const api = fakeApi(), jobs = jobsWith(api.fetch);
    jobs.start(db, { ...input(['big bass']), confirmed: true, expectedToCheck: 1 });
    await jobs.whenSettled();
    jobs.start(db, { ...input(['sweet bonanza']), confirmed: true, expectedToCheck: 1 });
    await jobs.whenSettled();
    const [first, second] = api.calls.filter((c) => c.path === SEARCH_VOLUME_PATH).map((c) => c.at);
    expect(second - first).toBeGreaterThanOrEqual(5500);
  });

  it('skips keywords checked within the window and never pays for them again', async () => {
    const api = fakeApi(), jobs = jobsWith(api.fetch);
    const seed = db.prepare('INSERT INTO keyword_metrics (keyword, location_code, language_code, search_volume, volume_checked_at, kd_checked_at) VALUES (?, 2616, ?, 100, ?, ?)');
    seed.run('fresh one', 'pl', now - 5 * DAY, now - 5 * DAY);
    seed.run('stale one', 'pl', now - 40 * DAY, now - 40 * DAY);
    seed.run('half fresh', 'pl', now - 5 * DAY, null); // no difficulty yet: still checked
    seed.run('other language', 'en', now - DAY, now - DAY);
    const list = ['fresh one', 'stale one', 'half fresh', 'other language', 'brand new'];
    expect(jobs.plan(db, input(list))).toMatchObject({ toCheck: 4, batches: 1, requests: 2 });
    expect(jobs.plan(db, input(list, null))).toMatchObject({ toCheck: 5 });
    const run = jobs.start(db, { ...input(list), confirmed: true, expectedToCheck: 4 });
    await jobs.whenSettled();
    expect(api.calls[0].keywords).toEqual(['stale one', 'half fresh', 'other language', 'brand new']);
    expect(items(run.id).find((i) => i.keyword === 'fresh one')?.status).toBe('recent');
    expect(jobs.get(db, run.id)).toMatchObject({ state: 'completed', skippedRecent: 1, toCheck: 4, done: 4 });
  });

  it('finishes a run with nothing to send without a single paid request', async () => {
    const api = fakeApi(), jobs = jobsWith(api.fetch);
    db.prepare('INSERT INTO keyword_metrics (keyword, location_code, language_code, volume_checked_at, kd_checked_at) VALUES (?, 2616, ?, ?, ?)').run('big bass', 'pl', now, now);
    const run = jobs.start(db, { ...input(['big bass']), confirmed: true, expectedToCheck: 0 });
    await jobs.whenSettled();
    expect(api.fetch).not.toHaveBeenCalled();
    expect(jobs.get(db, run.id)).toMatchObject({ state: 'completed', requests: 0, costUsd: 0 });
  });

  it('stores keywords Google left out as checked with no volume', async () => {
    const api = fakeApi({ volume: (call) => ok(call.keywords.slice(1).map((k) => ({ keyword: k, search_volume: null })), 0.075) });
    const jobs = jobsWith(api.fetch);
    jobs.start(db, { ...input(['big bass', 'rare slot']), confirmed: true, expectedToCheck: 2 });
    await jobs.whenSettled();
    const rows = db.prepare('SELECT keyword, search_volume, volume_checked_at FROM keyword_metrics ORDER BY keyword').all() as { search_volume: number | null; volume_checked_at: number | null }[];
    expect(rows.every((r) => r.search_volume === null && r.volume_checked_at !== null)).toBe(true);
  });

  it.each([[40100, 'auth'], [40200, 'quota']])('stops the whole run on %i (%s) after one request', async (code) => {
    const api = fakeApi({ volume: () => fail(code) }), jobs = jobsWith(api.fetch);
    const run = jobs.start(db, { ...input(keywords(2500)), confirmed: true, expectedToCheck: 2500 });
    await jobs.whenSettled();
    expect(api.calls).toHaveLength(1);
    const result = jobs.get(db, run.id)!;
    expect(result.state).toBe('failed');
    expect(result.stopReason).toMatch(/^DataForSEO: /);
    expect(result.stopReason).not.toContain('provider text');
    const statuses = items(run.id).map((i) => i.status);
    expect(statuses.slice(0, 1000).every((s) => s === 'error')).toBe(true);
    expect(statuses.slice(1000).every((s) => s === 'skipped')).toBe(true);
  });

  it('stops on HTTP 402 from the difficulty endpoint and keeps the volumes already paid for', async () => {
    const api = fakeApi({ kd: () => new Response('', { status: 402 }) }), jobs = jobsWith(api.fetch);
    const run = jobs.start(db, { ...input(keywords(1500)), confirmed: true, expectedToCheck: 1500 });
    await jobs.whenSettled();
    expect(api.calls.map((c) => c.path)).toEqual([SEARCH_VOLUME_PATH, KEYWORD_DIFFICULTY_PATH]);
    expect(jobs.get(db, run.id)).toMatchObject({ state: 'partial', requests: 2, done: 1000 });
    expect(items(run.id)[0].status).toBe('partial');
    expect((db.prepare('SELECT search_volume FROM keyword_metrics WHERE keyword = ?').get('slot 0') as { search_volume: number }).search_volume).toBe(20);
  });

  it('retries a 50000 answer after a delay and journals each attempt as a request', async () => {
    const api = fakeApi({ volume: (call, n) => n === 1 ? fail(50000) : ok(call.keywords.map((k) => ({ keyword: k, search_volume: 5 })), 0.075) });
    const jobs = jobsWith(api.fetch);
    const run = jobs.start(db, { ...input(['big bass']), confirmed: true, expectedToCheck: 1 });
    await jobs.whenSettled();
    expect(fastSleep).toHaveBeenCalledWith(expect.any(Number), expect.anything());
    expect(fastSleep.mock.calls.some(([ms]) => ms >= 1000)).toBe(true);
    expect(jobs.get(db, run.id)).toMatchObject({ state: 'completed', requests: 3 });
  });

  it('gives up a batch after the allowed retries, continues, and halts after three failed batches in a row', async () => {
    const api = fakeApi({ volume: () => new Response('', { status: 503 }) }), jobs = jobsWith(api.fetch, { retries: 1 });
    const run = jobs.start(db, { ...input(keywords(5000)), confirmed: true, expectedToCheck: 5000 });
    await jobs.whenSettled();
    expect(api.calls).toHaveLength(6); // three batches, two attempts each
    const result = jobs.get(db, run.id)!;
    expect(result).toMatchObject({ state: 'failed', done: 3000 });
    expect(result.stopReason).toContain('Три пакета подряд');
    expect(items(run.id).slice(3000).every((i) => i.status === 'skipped')).toBe(true);
  });

  it('never resends a batch after a timeout or a lost connection, which may already be billed', async () => {
    for (const thrown of [Object.assign(new Error('aborted'), { name: 'TimeoutError' }), new TypeError('fetch failed')]) {
      const api = fakeApi({ volume: () => { throw thrown; } }), jobs = jobsWith(api.fetch, { retries: 2 });
      const run = jobs.start(db, { ...input(['big bass'], null), confirmed: true, expectedToCheck: 1 });
      await jobs.whenSettled();
      expect(api.calls.filter((c) => c.path === SEARCH_VOLUME_PATH)).toHaveLength(1);
      expect(jobs.get(db, run.id)).toMatchObject({ requests: 1 });
      expect(items(run.id)[0].status).toBe('error');
    }
  });

  it('cancel during the pause stops before the next paid call', async () => {
    let wake!: () => void;
    const blockingSleep = vi.fn((_ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
      wake = resolve; signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    const api = fakeApi(), jobs = new KeywordJobs({ fetch: api.fetch, now: () => now, sleep: blockingSleep });
    const run = jobs.start(db, { ...input(keywords(2000)), confirmed: true, expectedToCheck: 2000 });
    await vi.waitFor(() => expect(blockingSleep).toHaveBeenCalled());
    expect(api.calls).toHaveLength(2);
    jobs.cancel(db, run.id);
    await jobs.whenSettled();
    expect(api.calls).toHaveLength(2);
    expect(jobs.get(db, run.id)).toMatchObject({ state: 'cancelled', done: 1000, batchesDone: 1, stopReason: 'Проверка остановлена пользователем' });
    expect(items(run.id).slice(1000).every((i) => i.status === 'skipped')).toBe(true);
    void wake;
  });

  it('allows one active run at a time and requires a fresh confirmation', async () => {
    const api = fakeApi({ volume: () => new Promise<Response>(() => {}) }), jobs = jobsWith(api.fetch);
    expect(() => jobs.start(db, { ...input(['a b']), expectedToCheck: 1 })).toThrow('Подтверди');
    expect(() => jobs.start(db, { ...input(['a b']), confirmed: true, expectedToCheck: 2 })).toThrow('изменились');
    const run = jobs.start(db, { ...input(['a b']), confirmed: true, expectedToCheck: 1 });
    expect(() => jobs.start(db, { ...input(['c d']), confirmed: true, expectedToCheck: 1 })).toThrow('Уже идёт');
    jobs.cancel(db, run.id);
    await jobs.whenSettled();
  });

  it('rejects malformed lists, unknown countries and missing credentials before any request', () => {
    const api = fakeApi(), jobs = jobsWith(api.fetch);
    expect(() => jobs.plan(db, input([]))).toThrow('пуст');
    expect(() => jobs.plan(db, input(keywords(20_001)))).toThrow('20 000');
    expect(() => jobs.plan(db, input(['Big Bass']))).toThrow('подготовь');
    expect(() => jobs.plan(db, input(['a', 'a']))).toThrow('подготовь');
    expect(() => jobs.plan(db, { ...input(['a']), locationCode: 2840 })).toThrow('страну');
    expect(() => jobs.plan(db, input(['a'], 0))).toThrow('365');
    setConfigValue(db, 'DATAFORSEO_PASSWORD', '');
    db.prepare("DELETE FROM app_config WHERE key = 'DATAFORSEO_PASSWORD'").run();
    expect(() => jobs.start(db, { ...input(['a']), confirmed: true, expectedToCheck: 1 })).toThrow('не настроен');
    expect(api.fetch).not.toHaveBeenCalled();
  });

  it('marks a run left running by a previous process as interrupted, never resuming it', async () => {
    const api = fakeApi({ volume: () => new Promise<Response>(() => {}) });
    const before = jobsWith(api.fetch);
    const run = before.start(db, { ...input(keywords(1500)), confirmed: true, expectedToCheck: 1500 });
    expect(items(run.id)[0].status).toBe('checking');
    // A new process starts with an empty worker; the first read closes the orphan.
    const after = jobsWith(api.fetch);
    now += 60_000;
    const history = after.history(db);
    expect(history[0]).toMatchObject({ id: run.id, state: 'interrupted', finishedAt: now, done: 1000 });
    expect(history[0].stopReason).toContain('перезапущен');
    const statuses = items(run.id).map((i) => i.status);
    expect(statuses.slice(0, 1000).every((s) => s === 'error')).toBe(true);
    expect(statuses.slice(1000).every((s) => s === 'skipped')).toBe(true);
    expect(api.calls).toHaveLength(1);
  });

  it('never writes the credentials into run history or metrics', async () => {
    const api = fakeApi(), jobs = jobsWith(api.fetch);
    jobs.start(db, { ...input(['big bass']), confirmed: true, expectedToCheck: 1 });
    await jobs.whenSettled();
    for (const table of ['keyword_runs', 'keyword_run_items', 'keyword_metrics', 'keyword_locations_cache']) {
      expect(JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all())).not.toContain('private');
    }
  });

  it('caches countries for 30 days and refreshes them only when stale', async () => {
    const fetch = vi.fn().mockResolvedValue(ok([{ location_code: 2276, location_name: 'Germany', country_iso_code: 'DE', location_type: 'Country', available_languages: [{ language_code: 'de', language_name: 'German' }] }], 0));
    const jobs = jobsWith(fetch as unknown as typeof globalThis.fetch);
    expect((await jobs.countries(db)).countries[0].name).toBe('Poland');
    expect(fetch).not.toHaveBeenCalled();
    now += 31 * DAY;
    expect((await jobs.countries(db)).countries[0].name).toBe('Germany');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe('https://api.dataforseo.com/v3/dataforseo_labs/locations_and_languages');
    fetch.mockResolvedValue(new Response('', { status: 401 }));
    now += 31 * DAY;
    const stale = await jobs.countries(db);
    expect(stale.countries[0].name).toBe('Germany');
    expect(stale.error).toBeTruthy();
  });
});
