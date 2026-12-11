import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { openDb, type Db } from '../src/lib/server/db';
import { upsertAccount, getAccount, type AccountRow } from '../src/lib/server/accounts';
import { gscCacheInvalidate } from '../src/lib/server/gsc-cache';
import {
  AI_HISTORY_START,
  listPropertiesForAccount,
  listSitesForAccount,
  parseAiType,
  searchAnalyticsAi,
  searchAnalyticsOverall,
  type SiteRow
} from '../src/lib/server/google';
import {
  aiPeriods,
  aiPortfolioOf,
  aiCardOf,
  aiRowsCsv,
  fetchAiSeries,
  sortAiRows,
  type AiSeries,
  type AiSiteRow
} from '../src/lib/server/portfolio-ai';
import { siteAiReport } from '../src/lib/server/site-ai';
import { addCalendarDays, dateSpan } from '../src/lib/server/gsc-calendar';
import type { SiteSlot, StoreView } from '../src/lib/server/portfolio-store';
import { slotOf, readyStatus } from './helpers/portfolio-slots';

const SITES_URL = 'https://searchconsole.googleapis.com/webmasters/v3/sites';
// 2026-12-09 in Search Console's timezone; the last complete day is 2026-12-08.
const NOW = Date.parse('2026-12-09T20:00:00Z');
const future = () => Math.floor(Date.now() / 1000) + 3600;

let db: Db;
let acc: AccountRow;
let bodies: { url: string; body: Record<string, unknown> }[];

beforeEach(() => {
  gscCacheInvalidate();
  db = openDb(':memory:');
  upsertAccount(db, { id: 'a1', email: 'a1@x', access_token: 't', refresh_token: 'r', expires_at: future(), scope: 's' });
  acc = getAccount(db, 'a1')!;
  bodies = [];
});
afterEach(() => {
  db.close();
  vi.unstubAllGlobals();
});

function stubGsc(answer: (body: Record<string, unknown>, url: string) => unknown) {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === SITES_URL) {
      return new Response(JSON.stringify({
        siteEntry: [
          { siteUrl: 'https://a.com/', permissionLevel: 'siteOwner' },
          { siteUrl: 'sc-creator-profile:tiktok.com/user/xyz', permissionLevel: 'siteOwner', platformProperty: { platform: 'tiktok', handle: 'xyz' } },
          { siteUrl: 'sc-creator-profile:youtube.com/@abc', permissionLevel: 'siteOwner' }
        ]
      }));
    }
    const body = JSON.parse(String(init?.body ?? '{}'));
    bodies.push({ url, body });
    const res = answer(body, url);
    if (res instanceof Response) return res;
    return new Response(JSON.stringify(res));
  }));
}

describe('generative AI requests', () => {
  it('sends scope=generativeAi with the type, and property-level totals without dimensions', async () => {
    stubGsc(() => ({ rows: [{ clicks: 69, impressions: 7747, ctr: 0.0089 }], responseAggregationType: 'byProperty' }));
    const rows = await searchAnalyticsAi(db, acc, 'https://a.com/', { startDate: '2026-11-07', endDate: '2026-12-06', type: 'web' });
    expect(bodies[0].body).toMatchObject({ scope: 'generativeAi', type: 'web', dimensions: [], aggregationType: 'byProperty', dataState: 'all' });
    expect(rows).toEqual([{ keys: [], clicks: 69, impressions: 7747, ctr: 0.0089 }]);
    expect(rows[0]).not.toHaveProperty('position');
  });

  it('does not ask for byProperty with a page breakdown or for Discover', async () => {
    stubGsc(() => ({ rows: [] }));
    await searchAnalyticsAi(db, acc, 'https://a.com/', { startDate: '2026-11-07', endDate: '2026-12-06', type: 'web', dimensions: ['page'] });
    await searchAnalyticsAi(db, acc, 'https://a.com/', { startDate: '2026-11-07', endDate: '2026-12-06', type: 'discover' });
    expect(bodies[0].body).not.toHaveProperty('aggregationType');
    expect(bodies[1].body).not.toHaveProperty('aggregationType');
  });

  it("reads Discover's all-zero row as no data, like web's missing rows", async () => {
    stubGsc((b) => (b.type === 'discover' ? { rows: [{ clicks: 0, impressions: 0, ctr: 0 }] } : { responseAggregationType: 'byProperty' }));
    const w = { startDate: '2026-11-07', endDate: '2026-12-06' };
    expect(await searchAnalyticsAi(db, acc, 'https://a.com/', { ...w, type: 'discover' })).toEqual([]);
    expect(await searchAnalyticsAi(db, acc, 'https://a.com/', { ...w, type: 'web' })).toEqual([]);
  });

  it('keeps AI and overall, and each type, apart in the response cache', async () => {
    stubGsc((b) => ({ rows: [{ clicks: b.scope === 'generativeAi' ? 1 : 10, impressions: 100, ctr: 0.01 }] }));
    const w = { startDate: '2026-11-07', endDate: '2026-12-06' };
    const a = await searchAnalyticsAi(db, acc, 'https://a.com/', { ...w, type: 'web' });
    const d = await searchAnalyticsAi(db, acc, 'https://a.com/', { ...w, type: 'discover' });
    const o = await searchAnalyticsOverall(db, acc, 'https://a.com/', { ...w, type: 'web' });
    await searchAnalyticsAi(db, acc, 'https://a.com/', { ...w, type: 'web' }); // cached
    expect(bodies).toHaveLength(3);
    expect(bodies[2].body).toMatchObject({ scope: 'overall', type: 'web' });
    expect([a[0].clicks, d[0].clicks, o[0].clicks]).toEqual([1, 1, 10]);
  });

  it('falls back to web for an unknown or unsupported type', () => {
    expect(parseAiType('discover')).toBe('discover');
    expect(parseAiType('image')).toBe('web');
    expect(parseAiType(null)).toBe('web');
  });
});

describe('platform properties', () => {
  it('keeps creator profiles out of the domain site list and marks them in the full one', async () => {
    stubGsc(() => ({}));
    expect((await listSitesForAccount(db, acc)).map((s) => s.siteUrl)).toEqual(['https://a.com/']);
    const all = await listPropertiesForAccount(db, acc);
    expect(all.map((s) => s.platformProperty ?? null)).toEqual([
      null,
      { platform: 'tiktok', handle: 'xyz' },
      { platform: 'youtube' }
    ]);
  });
});

describe('AI periods and history', () => {
  it('marks windows inside, across and before the start of AI history', () => {
    const p28 = aiPeriods(28, NOW);
    expect(p28.current).toMatchObject({ startDate: '2026-11-11', endDate: '2026-12-08', coverage: 'full' });
    expect(p28.comparable).toBe(true);

    const p365 = aiPeriods(365, NOW);
    expect(p365.current).toMatchObject({ startDate: AI_HISTORY_START, coverage: 'partial' });
    expect(p365.comparable).toBe(false);
    expect(p365.previous.coverage).toBe('none');
  });

  it('asks Search Console nothing for a window that ends before AI history', async () => {
    stubGsc(() => ({ rows: [] }));
    const report = await siteAiReport(db, acc, 'https://a.com/', 'web', 1, Date.parse('2026-04-01T20:00:00Z'));
    expect(report.periods.current.coverage).toBe('none');
    expect(bodies).toHaveLength(0);
  });
});

describe('AI snapshot fetch', () => {
  const site = (siteUrl: string): SiteRow => ({ siteUrl, permissionLevel: 'siteOwner', accountId: 'a1', accountEmail: 'a1@x', accountLabel: null });

  it('costs one request for a web website and two where overall is not in the main snapshot', async () => {
    stubGsc((b) => ({ rows: [{ keys: ['2026-12-01'], clicks: b.scope === 'generativeAi' ? 2 : 20, impressions: 50, ctr: 0.04 }] }));
    const web = await fetchAiSeries(db, acc, site('https://a.com/'), 'web', NOW);
    expect(bodies).toHaveLength(1);
    expect(bodies[0].body).toMatchObject({ scope: 'generativeAi', type: 'web', startDate: AI_HISTORY_START, endDate: '2026-12-09', dimensions: ['date'] });
    expect(web.overall).toBeNull();
    expect(web.ai.clicks[dateSpan(AI_HISTORY_START, '2026-12-01') - 1]).toBe(2);

    const disc = await fetchAiSeries(db, acc, site('https://a.com/'), 'discover', NOW);
    const prof = await fetchAiSeries(db, acc, site('sc-creator-profile:tiktok.com/user/xyz'), 'web', NOW);
    expect(bodies).toHaveLength(5);
    expect(disc.overall!.clicks[dateSpan(AI_HISTORY_START, '2026-12-01') - 1]).toBe(20);
    expect(prof.overall).not.toBeNull();
  });
});

function aiSeries(days: { date: string; clicks: number; impressions: number }[], overall?: typeof days): AiSeries {
  const n = dateSpan(AI_HISTORY_START, '2026-12-09');
  const mk = (rows: typeof days) => {
    const c = { clicks: new Int32Array(n), impressions: new Int32Array(n) };
    for (const r of rows) { const i = dateSpan(AI_HISTORY_START, r.date) - 1; c.clicks[i] = r.clicks; c.impressions[i] = r.impressions; }
    return c;
  };
  return { start: AI_HISTORY_START, days: n, ai: mk(days), overall: overall ? mk(overall) : null };
}

function aiSlot(siteUrl: string, value: AiSeries | null, error: string | null = null, platform?: string): SiteSlot<AiSeries> {
  return {
    site: { siteUrl, permissionLevel: 'siteOwner', accountId: 'a1', accountEmail: 'a1@x', accountLabel: null, ...(platform ? { platformProperty: { platform } } : {}) },
    value, error, fetchedAt: value ? 1 : null
  };
}

const view = <T>(slots: SiteSlot<T>[]): StoreView<T> => ({ slots, accountErrors: [], status: readyStatus });

describe('AI portfolio view', () => {
  it('shares AI against overall of the same window, CTR as sum over sum, platforms apart', () => {
    // Real numbers vary every day; 7 days ending 2026-12-08, fully in AI history.
    const d = (k: number) => addCalendarDays('2026-12-08', -k);
    const ai = view([
      aiSlot('https://a.com/', aiSeries([{ date: d(0), clicks: 3, impressions: 100 }, { date: d(1), clicks: 1, impressions: 300 }])),
      aiSlot('https://b.com/', aiSeries([])),
      aiSlot('https://c.com/', null),
      aiSlot('https://e.com/', null, 'searchAnalytics 500'),
      aiSlot('sc-creator-profile:tiktok.com/user/x', aiSeries([{ date: d(0), clicks: 5, impressions: 50 }], [{ date: d(0), clicks: 10, impressions: 500 }]), null, 'tiktok')
    ]);
    const main = view([
      slotOf('https://a.com/', [{ date: d(0), clicks: 10, impressions: 1000 }, { date: d(1), clicks: 10, impressions: 1000 }], 'a1'),
      slotOf('https://b.com/', [{ date: d(0), clicks: 4, impressions: 40 }], 'a1')
    ]);
    const v = aiPortfolioOf('web', ai, main, 7, new Set(), NOW);
    const by = new Map(v.sites.map((r) => [r.siteUrl, r]));

    expect(by.get('https://a.com/')).toMatchObject({ state: 'ok', ai: { clicks: 4, impressions: 400, ctr: 0.01 }, clickShare: 0.2, impressionShare: 0.2 });
    expect(by.get('https://b.com/')).toMatchObject({ state: 'empty', clickShare: 0 });
    expect(by.get('https://c.com/')).toMatchObject({ state: 'pending', overall: null, clickShare: null });
    expect(by.get('https://e.com/')).toMatchObject({ state: 'error', error: 'searchAnalytics 500' });

    // Totals: websites with numbers only; the profile is listed but not summed.
    expect(v.totals.ai).toEqual({ clicks: 4, impressions: 400, ctr: 0.01 });
    expect(v.totals.overall).toMatchObject({ clicks: 24, impressions: 2040 });
    expect(v.platforms).toHaveLength(1);
    expect(v.platforms[0]).toMatchObject({ platform: 'tiktok', clickShare: 0.5 });
    expect(v.daily.find((x) => x.date === d(0))).toMatchObject({ clicks: 3, impressions: 100, overallClicks: 14 });
  });

  it('leaves the share unknown while the main snapshot has not read the site', () => {
    const ai = view([aiSlot('https://a.com/', aiSeries([{ date: '2026-12-01', clicks: 1, impressions: 10 }]))]);
    const v = aiPortfolioOf('web', ai, view([]), 28, new Set(), NOW);
    expect(v.sites[0].clickShare).toBeNull();
    expect(v.totals.overall).toBeNull();
  });

  it('drops hidden sites and marks a window before history as such', () => {
    const ai = view([aiSlot('https://a.com/', aiSeries([])), aiSlot('https://b.com/', aiSeries([]))]);
    expect(aiPortfolioOf('web', ai, null, 28, new Set(['a1|https://a.com/']), NOW).sites.map((r) => r.siteUrl)).toEqual(['https://b.com/']);
    const before = aiPortfolioOf('web', ai, null, 1, new Set(), Date.parse('2026-04-01T20:00:00Z'));
    expect(before.sites.every((r) => r.state === 'before-history')).toBe(true);
  });
});

describe('AI table and CSV', () => {
  const row = (siteUrl: string, state: AiSiteRow['state'], clicks: number): AiSiteRow => ({
    accountId: 'a1', accountEmail: 'a1@x', siteUrl, platform: null, state, error: null,
    ai: { clicks, impressions: clicks * 10, ctr: 0.1 }, previous: null, overall: null, clickShare: null, impressionShare: null
  });

  it('sinks sites without numbers whatever the direction', () => {
    const rows = [row('https://p.com/', 'pending', 0), row('https://a.com/', 'ok', 5), row('https://b.com/', 'empty', 0), row('https://c.com/', 'ok', 9)];
    expect(sortAiRows(rows, 'clicks', 'desc').map((r) => r.siteUrl)).toEqual(['https://c.com/', 'https://a.com/', 'https://b.com/', 'https://p.com/']);
    expect(sortAiRows(rows, 'clicks', 'asc').map((r) => r.siteUrl)).toEqual(['https://b.com/', 'https://a.com/', 'https://c.com/', 'https://p.com/']);
  });

  it('exports without position or query columns', () => {
    const csv = aiRowsCsv([row('https://a.com/', 'ok', 5), row('https://p.com/', 'pending', 0)], { type: 'web', periods: aiPeriods(28, NOW) });
    const [header, first, second] = csv.trim().split('\n');
    expect(header).not.toMatch(/position|query/);
    expect(header.split(',')).toContain('ai_click_share');
    expect(first).toContain('https://a.com/,a1@x,,web,2026-11-11,2026-12-08,full,ok,5,50');
    // A site not read yet has empty numbers, not zeros.
    expect(second).toContain(',pending,,,');
  });
});

describe('site AI report', () => {
  it('keeps a failed breakdown from hiding the totals', async () => {
    stubGsc((b) => {
      const dims = b.dimensions as string[];
      if (dims[0] === 'country') return new Response('boom', { status: 500 });
      if (dims.length === 0) return { rows: [{ clicks: b.scope === 'generativeAi' ? 5 : 50, impressions: 100, ctr: 0.05 }] };
      return { rows: [{ keys: [dims[0] === 'date' ? '2026-12-01' : 'x'], clicks: 1, impressions: 10, ctr: 0.1 }] };
    });
    const r = await siteAiReport(db, acc, 'https://a.com/', 'web', 28, NOW);
    expect(r.ai).toEqual({ ok: true, value: { clicks: 5, impressions: 100, ctr: 0.05 } });
    expect(r.overall).toEqual({ ok: true, value: { clicks: 50, impressions: 100, ctr: 0.5 } });
    expect(r.previous?.ok).toBe(true);
    expect(r.countries.ok).toBe(false);
    expect(r.pages.ok && r.pages.value.length).toBe(1);
    expect(bodies.every((b) => !(b.body.dimensions as string[]).some((d) => d === 'query' || d === 'searchAppearance'))).toBe(true);
  });
});

describe('dashboard AI card', () => {
  it('gives AI clicks, change and share for the card window; null before history', () => {
    const d = (k: number) => addCalendarDays('2026-12-08', -k);
    const slot = aiSlot('https://a.com/', aiSeries([{ date: d(0), clicks: 6, impressions: 60 }, { date: d(10), clicks: 3, impressions: 30 }]));
    const main = slotOf('https://a.com/', [{ date: d(0), clicks: 30, impressions: 300 }], 'a1').value;
    const card = aiCardOf(slot, main, aiPeriods(7, NOW));
    expect(card).toEqual({ state: 'ok', clicks: 6, impressions: 60, clicksDelta: 1, clickShare: 0.2, overallClicks: 30 });
    expect(aiCardOf(undefined, main, aiPeriods(7, NOW))).toMatchObject({ state: 'pending', clickShare: null });
    expect(aiCardOf(aiSlot('https://a.com/', null, 'boom'), main, aiPeriods(7, NOW))?.state).toBe('error');
    expect(aiCardOf(slot, main, aiPeriods(1, Date.parse('2026-04-01T20:00:00Z')))).toBeNull();
  });
});
