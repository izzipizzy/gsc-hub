// Generative AI report for one property: the site page's AI tab and its CSV.
// Every request goes through searchAnalyticsAi / searchAnalyticsOverall, i.e.
// the 60-minute response cache (keyed by scope and type) and the limiter.

import type { Db } from './db';
import type { AccountRow } from './accounts';
import {
  searchAnalyticsAi,
  searchAnalyticsOverall,
  type AiDimension,
  type AiRow,
  type AiSearchType
} from './google';
import { aiPeriods, type AiPeriods, type Counts } from './portfolio-ai';
import { rowsToCsv } from './csv';

export const SITE_AI_BREAKDOWN_ROWS = 250;
export const SITE_AI_CSV_ROWS = 25_000;

type Part<T> = { ok: true; value: T } | { ok: false; error: string };

async function part<T>(p: Promise<T>): Promise<Part<T>> {
  try { return { ok: true, value: await p }; }
  catch (e) { return { ok: false, error: (e as Error).message.slice(0, 200) }; }
}

const totalOf = (rows: AiRow[]): Counts => {
  const clicks = rows.reduce((s, r) => s + r.clicks, 0);
  const impressions = rows.reduce((s, r) => s + r.impressions, 0);
  return { clicks, impressions, ctr: impressions > 0 ? clicks / impressions : 0 };
};

export interface SiteAiReport {
  type: AiSearchType;
  periods: AiPeriods;
  /** Property-level totals of the current window; error when the request failed. */
  ai: Part<Counts>;
  previous: Part<Counts> | null;
  overall: Part<Counts>;
  daily: Part<{ date: string; clicks: number; impressions: number }[]>;
  pages: Part<AiRow[]>;
  countries: Part<AiRow[]>;
  devices: Part<AiRow[]>;
}

export async function siteAiReport(
  db: Db, acc: AccountRow, siteUrl: string, type: AiSearchType, days: number, now = Date.now()
): Promise<SiteAiReport> {
  const periods = aiPeriods(days, now);
  const cur = periods.current;
  const none = <T>(value: T): Part<T> => ({ ok: true, value });
  if (cur.coverage === 'none') {
    const zero = { clicks: 0, impressions: 0, ctr: 0 };
    return { type, periods, ai: none(zero), previous: null, overall: none(zero), daily: none([]), pages: none([]), countries: none([]), devices: none([]) };
  }
  const win = { startDate: cur.startDate, endDate: cur.endDate, type };
  const q = (dimensions: AiDimension[], rowLimit?: number) =>
    searchAnalyticsAi(db, acc, siteUrl, { ...win, dimensions, ...(rowLimit ? { rowLimit } : {}) });
  const prev = periods.previous;
  const [ai, previous, overall, daily, pages, countries, devices] = await Promise.all([
    part(q([]).then(totalOf)),
    periods.comparable
      ? part(searchAnalyticsAi(db, acc, siteUrl, { startDate: prev.startDate, endDate: prev.endDate, type }).then(totalOf))
      : Promise.resolve(null),
    part(searchAnalyticsOverall(db, acc, siteUrl, win).then(totalOf)),
    part(q(['date'], 1000).then((rows) => rows.map((r) => ({ date: r.keys[0], clicks: r.clicks, impressions: r.impressions })))),
    part(q(['page'], SITE_AI_BREAKDOWN_ROWS)),
    part(q(['country'], SITE_AI_BREAKDOWN_ROWS)),
    part(q(['device']))
  ]);
  return { type, periods, ai, previous, overall, daily, pages, countries, devices };
}

export const SITE_AI_CSV_DIMS = ['page', 'country', 'device', 'date'] as const;
export type SiteAiCsvDim = (typeof SITE_AI_CSV_DIMS)[number];

export function parseCsvDim(raw: string | null): SiteAiCsvDim {
  return (SITE_AI_CSV_DIMS as readonly string[]).includes(raw ?? '') ? (raw as SiteAiCsvDim) : 'page';
}

/** One breakdown as CSV, up to 25,000 rows (one API page). No position, no query. */
export async function siteAiCsv(
  db: Db, acc: AccountRow, siteUrl: string, type: AiSearchType, days: number, dim: SiteAiCsvDim, now = Date.now()
): Promise<{ csv: string; filename: string }> {
  const { current } = aiPeriods(days, now);
  const rows = current.coverage === 'none'
    ? []
    : await searchAnalyticsAi(db, acc, siteUrl, {
        startDate: current.startDate, endDate: current.endDate, type, dimensions: [dim], rowLimit: SITE_AI_CSV_ROWS
      });
  const csv = rowsToCsv([dim, 'type', 'clicks', 'impressions', 'ctr'], rows, (r) => [
    r.keys[0] ?? '', type, String(r.clicks), String(r.impressions), r.ctr.toFixed(6)
  ]);
  return { csv, filename: `ai-${type}-${dim}-${current.startDate}_${current.endDate}.csv` };
}
