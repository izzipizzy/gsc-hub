import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { openDb, type Db } from '../src/lib/server/db';
import { setConfigValue } from '../src/lib/server/config';
import { saveCachedCountries } from '../src/lib/server/keyword-store';
import { keywordsCsv } from '../src/lib/server/keyword-csv';
import type { KeywordRow } from '../src/lib/utils/keywords';

let database: Db;
vi.mock('../src/lib/server/db', async (original) => ({ ...await original<typeof import('../src/lib/server/db')>(), db: () => database }));
// The real worker, with sleeps that return at once so a test never waits out the 5.5 s pace.
vi.mock('../src/lib/server/keyword-jobs', async (original) => {
  const actual = await original<typeof import('../src/lib/server/keyword-jobs')>();
  return { ...actual, keywordJobs: new actual.KeywordJobs({ sleep: async () => {}, paceMs: 0, retryDelayMs: 0 }) };
});
import { load } from '../src/routes/keywords/+page.server';
import { GET, POST } from '../src/routes/keywords/api/+server';
import { GET as EXPORT } from '../src/routes/keywords/export/+server';
import { keywordJobs } from '../src/lib/server/keyword-jobs';

const admin = { user: { role: 'admin' } };
const outsiders = [{ user: { role: 'manager' } }, {}];
const pageLoad = (locals: object, query = '') => load({ locals, url: new URL('http://localhost/keywords' + query), depends: () => {} } as any) as any;
const apiGet = (locals: object, query: string) => GET({ locals, url: new URL('http://localhost/keywords/api' + query) } as any);
const apiPost = (locals: object, body: unknown, headers: Record<string, string | null> = {}) => {
  const merged = new Headers({ 'content-type': 'application/json' });
  for (const [k, v] of Object.entries(headers)) v === null ? merged.delete(k) : merged.set(k, v);
  const request = new Request('http://localhost/keywords/api', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) });
  // A string body sets text/plain on its own: rebuild the headers exactly as the test asks.
  for (const k of [...request.headers.keys()]) request.headers.delete(k);
  for (const [k, v] of merged) request.headers.set(k, v);
  return POST({ locals, request, url: new URL('http://localhost/keywords/api') } as any);
};
const csv = (locals: object, query = '') => EXPORT({ locals, url: new URL('http://localhost/keywords/export' + query) } as any);
const dfsOk = (result: unknown) => new Response(JSON.stringify({ status_code: 20000, cost: 0.05, tasks: [{ status_code: 20000, cost: 0.05, result }] }));
const preview = (keywords: string[]) => ({ action: 'preview', keywords, locationCode: 2616, languageCode: 'pl', skipRecentDays: 30 });

beforeEach(() => {
  database = openDb(':memory:');
  vi.stubEnv('DATAFORSEO_LOGIN', ''); vi.stubEnv('DATAFORSEO_PASSWORD', '');
  setConfigValue(database, 'DATAFORSEO_LOGIN', 'private-login@example.com');
  setConfigValue(database, 'DATAFORSEO_PASSWORD', 'private-secret');
  saveCachedCountries(database, [{ code: 2616, name: 'Poland', iso: 'PL', languages: [{ code: 'pl', name: 'Polish' }] }]);
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network must not be used'); }));
});
afterEach(async () => {
  await keywordJobs.whenSettled();
  database.close(); vi.unstubAllEnvs(); vi.unstubAllGlobals();
});

describe('keywords routes', () => {
  it('refuses a manager and an anonymous request on the page, the API and the CSV', async () => {
    for (const locals of outsiders) {
      expect(() => pageLoad(locals)).toThrowError(expect.objectContaining({ status: 403 }));
      for (const query of ['?action=countries', '?action=run&id=x']) await expect(apiGet(locals, query)).rejects.toMatchObject({ status: 403 });
      for (const body of [preview(['big bass']), { action: 'start', confirmed: true }, { action: 'cancel', id: 'x' }]) {
        await expect(apiPost(locals, body)).rejects.toMatchObject({ status: 403 });
      }
      expect(() => csv(locals)).toThrowError(expect.objectContaining({ status: 403 }));
    }
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect((database.prepare('SELECT COUNT(*) AS n FROM keyword_runs').get() as { n: number }).n).toBe(0);
  });

  it('accepts a 20,000-keyword list of maximum length and rejects anything bigger than the cap', async () => {
    // 80 Cyrillic letters is 160 UTF-8 bytes: about 3.4 MB of JSON for the largest real list.
    const list = Array.from({ length: 20_000 }, (_, i) => `${i} ${'ж'.repeat(80 - String(i).length - 1)}`);
    const body = JSON.stringify(preview(list));
    expect(Buffer.byteLength(body)).toBeGreaterThan(3_000_000);
    const response = await apiPost(admin, body);
    expect(await response.json()).toMatchObject({ total: 20_000, toCheck: 20_000, batches: 20, requests: 40 });
    const huge = 'x'.repeat(7 * 1024 * 1024 + 1);
    await expect(apiPost(admin, huge)).rejects.toMatchObject({ status: 413 });
    await expect(apiPost(admin, '{}', { 'content-length': String(8 * 1024 * 1024) })).rejects.toMatchObject({ status: 413 });
  });

  it('accepts only same-origin JSON, so another site cannot start a paid run', async () => {
    const start = { action: 'start', keywords: ['big bass'], locationCode: 2616, languageCode: 'pl', skipRecentDays: null, confirmed: true, expectedToCheck: 1 };
    // A no-cors fetch with a Blob body sends no Content-Type and passes SvelteKit's form-only CSRF check.
    await expect(apiPost(admin, start, { 'content-type': null })).rejects.toMatchObject({ status: 415 });
    await expect(apiPost(admin, start, { 'content-type': 'text/plain' })).rejects.toMatchObject({ status: 415 });
    await expect(apiPost(admin, start, { origin: 'https://tds.example.com' })).rejects.toMatchObject({ status: 403 });
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect((database.prepare('SELECT COUNT(*) AS n FROM keyword_runs').get() as { n: number }).n).toBe(0);
    const same = await apiPost(admin, preview(['big bass']), { origin: 'http://localhost' });
    expect(same.status).toBe(200);
  });

  it('returns the same run when a start is repeated with the same request id', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
    const requestId = '0b6a7f9e-3c1d-4e2f-9a8b-7c6d5e4f3a2b';
    const start = { action: 'start', keywords: ['big bass'], locationCode: 2616, languageCode: 'pl', skipRecentDays: null, confirmed: true, expectedToCheck: 1, requestId };
    const first = await (await apiPost(admin, start)).json();
    const again = await (await apiPost(admin, start)).json();
    expect(again.run.id).toBe(first.run.id);
    expect(first.run.id).toBe(requestId);
    expect((database.prepare('SELECT COUNT(*) AS n FROM keyword_runs').get() as { n: number }).n).toBe(1);
    expect((await (await apiGet(admin, '?action=current')).json()).run.id).toBe(requestId);
    await expect(apiPost(admin, { ...start, requestId: 'not-an-id' })).rejects.toMatchObject({ status: 400 });
    await apiPost(admin, { action: 'cancel', id: requestId });
  });

  it('hides internal failures behind a generic 500 instead of echoing them', async () => {
    const spy = vi.spyOn(keywordJobs, 'plan').mockImplementation(() => { throw new Error('SqliteError: database is locked at /data/app.db'); });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failure = await Promise.resolve().then(() => apiPost(admin, preview(["big bass"]))).catch((e: unknown) => e as { status: number; body: unknown });
    expect(failure).toMatchObject({ status: 500 });
    expect(JSON.stringify(failure.body)).not.toMatch(/Sqlite|\/data/);
    spy.mockRestore(); error.mockRestore();
  });

  it('rejects malformed bodies and lists that were not prepared', async () => {
    for (const body of ['not json', '[]', 'null', '{"action":"drop"}']) await expect(apiPost(admin, body)).rejects.toMatchObject({ status: 400 });
    for (const keywords of [[], ['Big Bass'], ['joker, fruits'], ['a', 'a'], 'big bass', Array.from({ length: 20_001 }, (_, i) => `k ${i}`)]) {
      await expect(apiPost(admin, { ...preview([]), keywords })).rejects.toMatchObject({ status: 400 });
    }
    await expect(apiPost(admin, { ...preview(['big bass']), locationCode: 9999 })).rejects.toMatchObject({ status: 400 });
    await expect(apiPost(admin, { action: 'start', keywords: ['big bass'], locationCode: 2616, languageCode: 'pl', skipRecentDays: 30, expectedToCheck: 1 }))
      .rejects.toMatchObject({ status: 400 });
    await expect(apiGet(admin, '?action=run&id=missing')).rejects.toMatchObject({ status: 404 });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('starts, polls and exports a run without ever returning the stored credentials', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      const keywords: string[] = JSON.parse(String(init.body))[0].keywords;
      return url.includes('search_volume') ? dfsOk(keywords.map((k) => ({ keyword: k, search_volume: 1000, cpc: 0.2, competition: 'HIGH', competition_index: 90,
        monthly_searches: [{ year: 2026, month: 11, search_volume: 1100 }, { year: 2026, month: 10, search_volume: 900 }] })))
        : dfsOk([{ items: keywords.map((k) => ({ keyword: k, keyword_difficulty: 12 })) }]);
    }));
    const prepared = await (await apiPost(admin, preview(['big bass', 'sweet bonanza']))).json();
    const started = await (await apiPost(admin, { ...preview(['big bass', 'sweet bonanza']), action: 'start', confirmed: true, expectedToCheck: prepared.toCheck })).json();
    await keywordJobs.whenSettled();
    const polled = await apiGet(admin, `?action=run&id=${started.run.id}`);
    expect(polled.headers.get('cache-control')).toBe('no-store');
    const run = (await polled.json()).run;
    expect(run).toMatchObject({ state: 'completed', done: 2, requests: 2, locationName: 'Poland', languageName: 'Polish' });
    const page = pageLoad(admin, `?run=${started.run.id}&sort=keyword&dir=asc`);
    expect(page.results.rows.map((r: KeywordRow) => [r.keyword, r.searchVolume, r.keywordDifficulty])).toEqual([['big bass', 1000, 12], ['sweet bonanza', 1000, 12]]);
    const exported = await csv(admin, `?run=${started.run.id}`);
    expect(exported.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(exported.headers.get('content-disposition')).toMatch(/^attachment; filename="keywords-run-\d{4}-\d{2}-\d{2}\.csv"$/);
    const text = await exported.text();
    expect(text.split('\n')[1]).toMatch(/^big bass,1000,12,HIGH,90,0.2,,,\d{4}-\d{2}-\d{2},\d{4}-\d{2}-\d{2},900,1100$/);
    const countries = await (await apiGet(admin, '?action=countries')).json();
    for (const payload of [prepared, started, run, page, countries, text]) expect(JSON.stringify(payload)).not.toContain('private');
  });

  it('shows a clear line when DataForSEO rejects the credentials, without its raw body', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ status_code: 40100, status_message: 'private-secret is wrong' }), { status: 401 })));
    const started = await (await apiPost(admin, { ...preview(['big bass']), action: 'start', confirmed: true, expectedToCheck: 1 })).json();
    await keywordJobs.whenSettled();
    const run = (await (await apiGet(admin, `?action=run&id=${started.run.id}`)).json()).run;
    expect(run.state).toBe('failed');
    expect(run.stopReason).toBe('Сервис отклонил авторизацию или доступ с IP сервера');
    expect(JSON.stringify(run)).not.toContain('private');
  });

  it('loads the page without credentials, still showing stored results', () => {
    database.prepare("DELETE FROM app_config WHERE key LIKE 'DATAFORSEO_%'").run();
    database.prepare('INSERT INTO keyword_metrics (keyword, location_code, language_code, search_volume, volume_checked_at) VALUES (?, 2616, ?, ?, ?)').run('big bass', 'pl', 500, Date.now());
    const page = pageLoad(admin, '?loc=2616&lang=pl');
    expect(page.configured).toBe(false);
    expect(page.results.total).toBe(1);
    expect(page.query.scope).toBe('all');
  });

  it('filters, sorts with missing values last, and pages by 100 in SQL', () => {
    const insert = database.prepare('INSERT INTO keyword_metrics (keyword, location_code, language_code, search_volume, keyword_difficulty, volume_checked_at) VALUES (?, 2616, ?, ?, ?, ?)');
    for (let i = 0; i < 150; i++) insert.run(`slot ${i}`, 'pl', i * 10, i % 100, Date.now());
    insert.run('slot none', 'pl', null, null, Date.now());
    const asc = pageLoad(admin, '?loc=2616&lang=pl&sort=volume&dir=asc');
    expect(asc.results).toMatchObject({ total: 151, pageCount: 2, page: 1 });
    expect(asc.results.rows[0].keyword).toBe('slot 0');
    const last = pageLoad(admin, '?loc=2616&lang=pl&sort=volume&dir=asc&page=2');
    expect(last.results.rows.at(-1).keyword).toBe('slot none');
    const filtered = pageLoad(admin, '?loc=2616&lang=pl&q=SLOT%201&minVol=1000&kdMax=20');
    // Contains "slot 1", volume >= 1000 and difficulty <= 20: slots 100-120, highest volume first.
    expect(filtered.results.rows.map((r: KeywordRow) => r.keyword)).toEqual(Array.from({ length: 21 }, (_, i) => `slot ${120 - i}`));
  });

  it('keeps keywords without difficulty under "difficulty up to" unless hidden, on the page and in CSV', async () => {
    const insert = database.prepare('INSERT INTO keyword_metrics (keyword, location_code, language_code, search_volume, keyword_difficulty, volume_checked_at) VALUES (?, 2616, ?, ?, ?, ?)');
    insert.run('easy', 'pl', 5000, 10, Date.now());
    insert.run('hard', 'pl', 9000, 60, Date.now());
    insert.run('no data', 'pl', 27000, null, Date.now());
    insert.run('no data small', 'pl', 50, null, Date.now());
    const names = (query: string) => pageLoad(admin, `?loc=2616&lang=pl${query}`).results.rows.map((r: KeywordRow) => r.keyword);
    // Unknown difficulty sorts last, whatever the direction.
    expect(names('&minVol=1000&kdMax=20&sort=kd&dir=asc')).toEqual(['easy', 'no data']);
    expect(names('&minVol=1000&kdMax=20&hideNoKd=1')).toEqual(['easy']);
    expect(names('&hideNoKd=1')).toEqual(['hard', 'easy']);
    expect(names('&kdMax=100')).toEqual(['no data', 'hard', 'easy', 'no data small']);
    expect(pageLoad(admin, '?loc=2616&lang=pl&hideNoKd=1').query.hideNoKd).toBe(true);
    const keywordsInCsv = async (query: string) => (await (await csv(admin, `?loc=2616&lang=pl${query}`)).text()).slice(1).trim().split('\n').slice(1).map((l) => l.split(',')[0]);
    expect(await keywordsInCsv('&minVol=1000&kdMax=20')).toEqual(['no data', 'easy']);
    expect(await keywordsInCsv('&minVol=1000&kdMax=20&hideNoKd=1')).toEqual(['easy']);
  });
});

describe('keywordsCsv', () => {
  const row = (patch: Partial<KeywordRow>): KeywordRow => ({ keyword: 'big bass', status: null, searchVolume: 1300, keywordDifficulty: 41, competition: 'LOW',
    competitionIndex: 12, cpc: 0.34, lowBid: 0.12, highBid: 0.53, monthly: [['2026-10', 1300]], volumeCheckedAt: Date.UTC(2026, 11, 4, 10), kdCheckedAt: null, ...patch });

  it('writes a BOM, every column and one column per month across all rows', () => {
    const text = keywordsCsv([row({}), row({ keyword: 'rare slot', searchVolume: null, monthly: [['2025-12', 5], ['2026-11', null]] })]);
    const [header, first, second] = text.slice(1).split('\n');
    expect(text.startsWith('﻿')).toBe(true);
    expect(header).toBe('keyword,search_volume,keyword_difficulty,competition,competition_index,cpc,low_top_of_page_bid,high_top_of_page_bid,volume_checked_at,kd_checked_at,2025-12,2026-10,2026-11');
    expect(first).toBe('big bass,1300,41,LOW,12,0.34,0.12,0.53,2026-12-04,,,1300,');
    expect(second).toBe('rare slot,,41,LOW,12,0.34,0.12,0.53,2026-12-04,,5,,');
  });

  it('escapes separators and neutralises formula-like keywords', () => {
    const text = keywordsCsv([row({ keyword: 'say "hi", joker', monthly: [] }), row({ keyword: '=cmd', monthly: [] }), row({ keyword: "-1 o'clock", monthly: [] })]);
    const lines = text.slice(1).split('\n');
    expect(lines[1].startsWith('"say ""hi"", joker",')).toBe(true);
    expect(lines[2].startsWith("'=cmd,")).toBe(true);
    expect(lines[3].startsWith("'-1 o'clock,")).toBe(true);
  });
});
