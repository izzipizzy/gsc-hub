// Generative AI performance across the portfolio: the AI counterpart of the
// portfolio snapshot (portfolio.ts), one store per search type.
//
// Each site costs one request a pass — AI clicks and impressions by date since
// AI_HISTORY_START. The share of AI needs overall numbers of the same type and
// window: for web websites they already sit in the main snapshot; Discover,
// web multimodal and platform profiles fetch their own overall series (a second
// request), because the main snapshot holds neither.
//
// Only the web store is on the schedule. The other two start on their first
// read, like every store, so a type nobody opens costs no quota.

import type { Db } from './db';
import type { AccountRow } from './accounts';
import {
  AI_HISTORY_START,
  AI_SEARCH_TYPES,
  isPlatformProperty,
  listPropertiesForAccount,
  searchAnalyticsAiUncached,
  searchAnalyticsOverall,
  type AiRow,
  type AiSearchType,
  type SiteRow
} from './google';
import { addCalendarDays, completedDayRange, dateSpan, gscToday } from './gsc-calendar';
import { PortfolioStore, slotKey, type AccountError, type RefreshStatus, type SiteSlot, type StoreView } from './portfolio-store';
import { SERIES_DAYS, portfolio, type DailySeries } from './portfolio';
import { rowsToCsv } from './csv';

export interface DayCounts {
  clicks: Int32Array;
  impressions: Int32Array;
}

export interface AiSeries {
  /** Date of index 0 — always AI_HISTORY_START. */
  start: string;
  days: number;
  ai: DayCounts;
  /** Overall of the same type; null for web websites (read from the main snapshot). */
  overall: DayCounts | null;
}

function toCounts(rows: AiRow[], start: string, days: number): DayCounts {
  const out: DayCounts = { clicks: new Int32Array(days), impressions: new Int32Array(days) };
  for (const r of rows) {
    const date = r.keys[0];
    if (!date) continue;
    const i = dateSpan(start, date) - 1;
    if (i < 0 || i >= days) continue;
    out.clicks[i] = r.clicks;
    out.impressions[i] = r.impressions;
  }
  return out;
}

export async function fetchAiSeries(
  db: Db, acc: AccountRow, site: SiteRow, type: AiSearchType, now = Date.now()
): Promise<AiSeries> {
  const start = AI_HISTORY_START;
  const end = gscToday(now);
  const days = Math.max(1, dateSpan(start, end));
  const body = { startDate: start, endDate: end, type, dimensions: ['date' as const], rowLimit: 1000 };
  const needOverall = type !== 'web' || isPlatformProperty(site.siteUrl);
  const [ai, overall] = await Promise.all([
    searchAnalyticsAiUncached(db, acc, site.siteUrl, body),
    needOverall ? searchAnalyticsOverall(db, acc, site.siteUrl, body, false) : Promise.resolve(null)
  ]);
  return { start, days, ai: toCounts(ai, start, days), overall: overall ? toCounts(overall, start, days) : null };
}

export const aiPortfolios: Record<AiSearchType, PortfolioStore<AiSeries>> = Object.fromEntries(
  AI_SEARCH_TYPES.map((type) => [
    type,
    new PortfolioStore<AiSeries>((db, acc, site) => fetchAiSeries(db, acc, site, type), { listSites: listPropertiesForAccount })
  ])
) as Record<AiSearchType, PortfolioStore<AiSeries>>;

export function invalidateAi(): void {
  for (const s of Object.values(aiPortfolios)) s.invalidate();
}

// ── reading ──

export interface Counts {
  clicks: number;
  impressions: number;
  ctr: number;
}

const counts = (clicks: number, impressions: number): Counts => ({
  clicks, impressions, ctr: impressions > 0 ? clicks / impressions : 0
});

function sumBetween(c: DayCounts | null, seriesStart: string, len: number, from: string, to: string): Counts {
  let clicks = 0, impressions = 0;
  if (c) {
    const lo = Math.max(0, dateSpan(seriesStart, from) - 1);
    const hi = Math.min(len - 1, dateSpan(seriesStart, to) - 1);
    for (let i = lo; i <= hi; i++) { clicks += c.clicks[i]; impressions += c.impressions[i]; }
  }
  return counts(clicks, impressions);
}

function mainSum(s: DailySeries, from: string, to: string): Counts {
  return sumBetween(s, s.start, SERIES_DAYS, from, to);
}

/**
 * The window a period asks for, clipped to the start of AI history.
 * `coverage`: 'full' — every day of the window has AI data; 'partial' — the
 * window starts before AI_HISTORY_START; 'none' — it ends before it.
 */
export interface AiWindow {
  startDate: string;
  endDate: string;
  requestedStart: string;
  coverage: 'full' | 'partial' | 'none';
}

export function aiWindow(from: string, to: string): AiWindow {
  if (to < AI_HISTORY_START) return { startDate: from, endDate: to, requestedStart: from, coverage: 'none' };
  if (from < AI_HISTORY_START) return { startDate: AI_HISTORY_START, endDate: to, requestedStart: from, coverage: 'partial' };
  return { startDate: from, endDate: to, requestedStart: from, coverage: 'full' };
}

export interface AiPeriods {
  days: number;
  current: AiWindow;
  previous: AiWindow;
  /** Changes are shown only when both windows are fully inside AI history. */
  comparable: boolean;
}

export function aiPeriods(days: number, now = Date.now()): AiPeriods {
  const { startDate, endDate } = completedDayRange(days, now);
  const prevEnd = addCalendarDays(startDate, -1);
  const prevStart = addCalendarDays(prevEnd, -(days - 1));
  const current = aiWindow(startDate, endDate);
  const previous = aiWindow(prevStart, prevEnd);
  return { days, current, previous, comparable: current.coverage === 'full' && previous.coverage === 'full' };
}

export type AiSiteState = 'ok' | 'empty' | 'pending' | 'error' | 'before-history';

export interface AiSiteRow {
  accountId: string;
  accountEmail: string;
  siteUrl: string;
  platform: string | null;
  state: AiSiteState;
  error: string | null;
  ai: Counts;
  previous: Counts | null;
  /** Overall of the same type and window; null while unknown. */
  overall: Counts | null;
  clickShare: number | null;
  impressionShare: number | null;
}

export interface AiPortfolioView {
  type: AiSearchType;
  periods: AiPeriods;
  totals: { ai: Counts; previous: Counts | null; overall: Counts | null; clickShare: number | null; impressionShare: number | null };
  /** AI and overall by day, summed over the websites with numbers. */
  daily: { date: string; clicks: number; impressions: number; overallClicks: number; overallImpressions: number }[];
  sites: AiSiteRow[];
  platforms: AiSiteRow[];
  accountErrors: AccountError[];
  status: RefreshStatus;
  /** Status of the main snapshot when web websites borrow its overall numbers. */
  overallStatus: RefreshStatus | null;
}

const share = (part: number, whole: number) => (whole > 0 ? part / whole : null);

export function aiPortfolioOf(
  type: AiSearchType,
  view: StoreView<AiSeries>,
  main: StoreView<DailySeries> | null,
  days: number,
  hidden: Set<string>,
  now = Date.now()
): AiPortfolioView {
  const periods = aiPeriods(days, now);
  const cur = periods.current;
  const prev = periods.previous;
  const mainSlots = new Map<string, SiteSlot<DailySeries>>();
  for (const s of main?.slots ?? []) mainSlots.set(slotKey(s.site.accountId, s.site.siteUrl), s);

  const len = cur.coverage === 'none' ? 0 : dateSpan(cur.startDate, cur.endDate);
  const dAi = new Float64Array(len), dAiI = new Float64Array(len), dOv = new Float64Array(len), dOvI = new Float64Array(len);

  const sites: AiSiteRow[] = [];
  const platforms: AiSiteRow[] = [];
  let tAi = counts(0, 0), tPrev = counts(0, 0), tOv = counts(0, 0);
  let overallKnown = true;

  for (const slot of view.slots) {
    const key = slotKey(slot.site.accountId, slot.site.siteUrl);
    if (hidden.has(key)) continue;
    const platform = slot.site.platformProperty?.platform ?? (isPlatformProperty(slot.site.siteUrl) ? 'unknown' : null);
    const base = { accountId: slot.site.accountId, accountEmail: slot.site.accountEmail, siteUrl: slot.site.siteUrl, platform };
    const empty = counts(0, 0);
    const s = slot.value;
    let row: AiSiteRow;
    if (cur.coverage === 'none') {
      row = { ...base, state: 'before-history', error: null, ai: empty, previous: null, overall: null, clickShare: null, impressionShare: null };
    } else if (!s) {
      row = { ...base, state: slot.error ? 'error' : 'pending', error: slot.error, ai: empty, previous: null, overall: null, clickShare: null, impressionShare: null };
    } else {
      const ai = sumBetween(s.ai, s.start, s.days, cur.startDate, cur.endDate);
      const previous = periods.comparable ? sumBetween(s.ai, s.start, s.days, prev.startDate, prev.endDate) : null;
      let overall: Counts | null = null;
      const mainSlot = s.overall ? null : mainSlots.get(key);
      if (s.overall) overall = sumBetween(s.overall, s.start, s.days, cur.startDate, cur.endDate);
      else if (mainSlot?.value) overall = mainSum(mainSlot.value, cur.startDate, cur.endDate);
      row = {
        ...base,
        state: ai.impressions > 0 || ai.clicks > 0 ? 'ok' : 'empty',
        // A failed refresh over older numbers: numbers stay, the error is a note.
        error: slot.error,
        ai, previous, overall,
        clickShare: overall ? share(ai.clicks, overall.clicks) : null,
        impressionShare: overall ? share(ai.impressions, overall.impressions) : null
      };
      if (!platform) {
        tAi = counts(tAi.clicks + ai.clicks, tAi.impressions + ai.impressions);
        if (previous) tPrev = counts(tPrev.clicks + previous.clicks, tPrev.impressions + previous.impressions);
        if (overall) tOv = counts(tOv.clicks + overall.clicks, tOv.impressions + overall.impressions);
        else overallKnown = false;
        const offset = dateSpan(s.start, cur.startDate) - 1;
        const ov = s.overall;
        const mv = mainSlot?.value ?? null;
        const mOffset = mv ? dateSpan(mv.start, cur.startDate) - 1 : 0;
        for (let d = 0; d < len; d++) {
          const i = offset + d;
          if (i >= 0 && i < s.days) { dAi[d] += s.ai.clicks[i]; dAiI[d] += s.ai.impressions[i]; }
          if (ov && i >= 0 && i < s.days) { dOv[d] += ov.clicks[i]; dOvI[d] += ov.impressions[i]; }
          else if (mv) { const j = mOffset + d; if (j >= 0 && j < SERIES_DAYS) { dOv[d] += mv.clicks[j]; dOvI[d] += mv.impressions[j]; } }
        }
      }
    }
    (platform ? platforms : sites).push(row);
  }

  const daily: AiPortfolioView['daily'] = [];
  for (let d = 0; d < len; d++) {
    daily.push({ date: addCalendarDays(cur.startDate, d), clicks: dAi[d], impressions: dAiI[d], overallClicks: dOv[d], overallImpressions: dOvI[d] });
  }
  const overall = overallKnown ? tOv : null;
  return {
    type,
    periods,
    totals: {
      ai: tAi,
      previous: periods.comparable ? tPrev : null,
      overall,
      clickShare: overall ? share(tAi.clicks, overall.clicks) : null,
      impressionShare: overall ? share(tAi.impressions, overall.impressions) : null
    },
    daily,
    sites,
    platforms,
    accountErrors: view.accountErrors,
    status: view.status,
    overallStatus: main?.status ?? null
  };
}

// ── sorting and paging for the table ──

export const AI_SORT_KEYS = ['site', 'clicks', 'impressions', 'ctr', 'clickShare', 'impressionShare', 'delta'] as const;
export type AiSortKey = (typeof AI_SORT_KEYS)[number];

export function parseAiSort(raw: string | null): AiSortKey {
  return (AI_SORT_KEYS as readonly string[]).includes(raw ?? '') ? (raw as AiSortKey) : 'clicks';
}

// Sites with numbers (including an honest zero) sort by the key; the rest sink
// below them whatever the direction, so "no data yet" never tops the table.
const STATE_GROUP: Record<AiSiteState, number> = { ok: 0, empty: 0, pending: 1, error: 2, 'before-history': 3 };

export function sortAiRows(rows: AiSiteRow[], key: AiSortKey, dir: 'asc' | 'desc'): AiSiteRow[] {
  const sign = dir === 'asc' ? 1 : -1;
  const val = (r: AiSiteRow): number | string | null => {
    switch (key) {
      case 'site': return r.siteUrl;
      case 'clicks': return r.ai.clicks;
      case 'impressions': return r.ai.impressions;
      case 'ctr': return r.ai.impressions > 0 ? r.ai.ctr : null;
      case 'clickShare': return r.clickShare;
      case 'impressionShare': return r.impressionShare;
      case 'delta': return r.previous ? r.ai.clicks - r.previous.clicks : null;
    }
  };
  return [...rows].sort((a, b) => {
    const g = STATE_GROUP[a.state] - STATE_GROUP[b.state];
    if (g !== 0) return g;
    const av = val(a), bv = val(b);
    if (av === null && bv === null) return a.siteUrl.localeCompare(b.siteUrl);
    if (av === null) return 1;
    if (bv === null) return -1;
    const c = typeof av === 'string' ? av.localeCompare(bv as string) : av - (bv as number);
    return c !== 0 ? sign * c : a.siteUrl.localeCompare(b.siteUrl);
  });
}

/**
 * Reads the AI store of `type` (starting a pass when stale) and, for web, the
 * main snapshot its overall numbers come from. Never waits for a pass beyond
 * the store's short cold wait unless `wait` is set.
 */
export async function readAiPortfolio(
  db: Db, type: AiSearchType, days: number, hidden: Set<string>, { wait }: { wait: boolean }, now = Date.now()
): Promise<AiPortfolioView> {
  const [view, main] = await Promise.all([
    aiPortfolios[type].get(db, { wait }),
    type === 'web' ? portfolio.get(db, { wait }) : Promise.resolve(null)
  ]);
  return aiPortfolioOf(type, view, main, days, hidden, now);
}

/**
 * The AI tab as CSV. No position and no query columns — the API has neither
 * for generative AI. Shares are fractions (0.123), empty when overall is unknown.
 */
export function aiRowsCsv(rows: AiSiteRow[], view: Pick<AiPortfolioView, 'type' | 'periods'>): string {
  const cur = view.periods.current;
  const header = [
    'site', 'account', 'platform', 'type', 'start_date', 'end_date', 'coverage', 'state',
    'ai_clicks', 'ai_impressions', 'ai_ctr', 'overall_clicks', 'overall_impressions',
    'ai_click_share', 'ai_impression_share', 'prev_ai_clicks', 'prev_ai_impressions'
  ];
  const num = (n: number | null | undefined, digits?: number) =>
    n === null || n === undefined ? '' : digits === undefined ? String(n) : n.toFixed(digits);
  return rowsToCsv(header, rows, (r) => [
    r.siteUrl, r.accountEmail, r.platform ?? '', view.type, cur.startDate, cur.endDate, cur.coverage, r.state,
    r.state === 'ok' || r.state === 'empty' ? num(r.ai.clicks) : '',
    r.state === 'ok' || r.state === 'empty' ? num(r.ai.impressions) : '',
    r.ai.impressions > 0 ? num(r.ai.ctr, 6) : '',
    num(r.overall?.clicks), num(r.overall?.impressions),
    num(r.clickShare, 6), num(r.impressionShare, 6),
    num(r.previous?.clicks), num(r.previous?.impressions)
  ]);
}

// ── dashboard cards ──

export interface AiCard {
  state: 'ok' | 'pending' | 'error';
  clicks: number;
  impressions: number;
  /** Change of AI clicks against the previous window, as a fraction; null when not comparable. */
  clicksDelta: number | null;
  /** AI clicks over overall clicks of the same (clipped) window. */
  clickShare: number | null;
  overallClicks: number | null;
}

/**
 * One site's AI line on a dashboard card, from the web AI slot and the main
 * snapshot's series. Null when the period has no AI history at all.
 */
export function aiCardOf(slot: SiteSlot<AiSeries> | undefined, main: DailySeries | null, periods: AiPeriods): AiCard | null {
  const cur = periods.current;
  if (cur.coverage === 'none') return null;
  const s = slot?.value ?? null;
  if (!s) return { state: slot?.error ? 'error' : 'pending', clicks: 0, impressions: 0, clicksDelta: null, clickShare: null, overallClicks: null };
  const ai = sumBetween(s.ai, s.start, s.days, cur.startDate, cur.endDate);
  let clicksDelta: number | null = null;
  if (periods.comparable) {
    const prev = sumBetween(s.ai, s.start, s.days, periods.previous.startDate, periods.previous.endDate);
    clicksDelta = prev.clicks > 0 ? (ai.clicks - prev.clicks) / prev.clicks : null;
  }
  const overall = s.overall
    ? sumBetween(s.overall, s.start, s.days, cur.startDate, cur.endDate)
    : main ? mainSum(main, cur.startDate, cur.endDate) : null;
  return {
    state: 'ok',
    clicks: ai.clicks,
    impressions: ai.impressions,
    clicksDelta,
    clickShare: overall ? share(ai.clicks, overall.clicks) : null,
    overallClicks: overall?.clicks ?? null
  };
}
