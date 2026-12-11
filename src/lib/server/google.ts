import type { Db } from './db';
import { gscCached } from './gsc-cache';
import { addCalendarDays, completedDayRange } from './gsc-calendar';
import { INSPECT_LIMIT, mapSettledLimit } from './concurrency';
import { gscLimiter } from './gsc-limiter';
import { getGoogleClientId, getGoogleClientSecret } from './config';
import {
  type AccountRow,
  listAccounts,
  markError,
  markRevoked,
  updateTokens
} from './accounts';

const REFRESH_URL = 'https://oauth2.googleapis.com/token';
const SITES_URL = 'https://searchconsole.googleapis.com/webmasters/v3/sites';
const SEARCH_ANALYTICS_URL = (siteUrl: string) =>
  `https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(
    siteUrl
  )}/searchAnalytics/query`;
const REVOKE_URL = (token: string) =>
  `https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`;

const REFRESH_SKEW_SEC = 60;

export interface SiteRow {
  siteUrl: string;
  permissionLevel: string;
  accountId: string;
  accountEmail: string;
  accountLabel: string | null;
  /** Set only for `sc-creator-profile:` properties (YouTube, Instagram, TikTok, X). */
  platformProperty?: PlatformProperty;
}

export interface PlatformProperty {
  platform: string;
  handle?: string;
}

/**
 * A creator profile on a platform, not a website. It has Search Console
 * performance (and AI data) but no host, sitemaps, robots or URL inspection, so
 * every domain scenario must stay away from it.
 */
export function isPlatformProperty(siteUrl: string): boolean {
  return siteUrl.startsWith('sc-creator-profile:');
}

export interface SitesFanOut {
  sites: SiteRow[];
  errors: { accountId: string; accountEmail: string; reason: string }[];
}

export interface SearchAnalyticsRow {
  keys: string[];
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

function clientCreds(db: Db): { id: string; secret: string } {
  const id = getGoogleClientId(db);
  const secret = getGoogleClientSecret(db);
  if (!id || !secret) throw new Error('GOOGLE_CLIENT_ID/SECRET not set');
  return { id, secret };
}

/** In-flight refreshes, keyed by account id. See refreshIfNeeded. */
const refreshing = new Map<string, Promise<string>>();

export function refreshIfNeeded(db: Db, acc: AccountRow): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (acc.expires_at > now + REFRESH_SKEW_SEC) return Promise.resolve(acc.access_token);

  // A fan-out hands the same AccountRow to every per-site call, so an expired token would
  // otherwise trigger one token-endpoint POST per site. Google answers a refresh storm with
  // 400s, which the handler below reads as invalid_grant and marks the account revoked.
  const pending = refreshing.get(acc.id);
  if (pending) return pending;

  const p = doRefresh(db, acc).finally(() => refreshing.delete(acc.id));
  refreshing.set(acc.id, p);
  return p;
}

async function doRefresh(db: Db, acc: AccountRow): Promise<string> {
  const { id, secret } = clientCreds(db);
  const body = new URLSearchParams({
    client_id: id,
    client_secret: secret,
    refresh_token: acc.refresh_token,
    grant_type: 'refresh_token'
  });
  const res = await fetch(REFRESH_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body
  });

  if (!res.ok) {
    const text = await res.text();
    if (res.status === 400 || res.status === 401) {
      markRevoked(db, acc.id, `refresh ${res.status}: ${text.slice(0, 200)}`);
      throw new Error(`refresh failed (revoked): ${text}`);
    }
    markError(db, acc.id, `refresh ${res.status}: ${text.slice(0, 200)}`);
    throw new Error(`refresh failed: ${res.status}`);
  }

  const json = (await res.json()) as { access_token: string; expires_in: number };
  const newExp = Math.floor(Date.now() / 1000) + json.expires_in;
  updateTokens(db, acc.id, { access_token: json.access_token, expires_at: newExp });
  // Keep the shared row in sync — the rest of the fan-out reads it, not the DB.
  acc.access_token = json.access_token;
  acc.expires_at = newExp;
  return json.access_token;
}

async function authorizedFetch(
  db: Db,
  acc: AccountRow,
  url: string,
  init?: RequestInit
): Promise<Response> {
  const token = await refreshIfNeeded(db, acc);
  return fetch(url, {
    ...init,
    headers: {
      ...(init?.headers ?? {}),
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    }
  });
}

/**
 * Every property of the account as sites.list returns it, platform profiles
 * included. Domain features use listSitesForAccount instead.
 */
export async function listPropertiesForAccount(
  db: Db,
  acc: AccountRow
): Promise<SiteRow[]> {
  return gscCached(`sites:${acc.id}`, async () => {
    const res = await gscLimiter.run(acc.id, () => authorizedFetch(db, acc, SITES_URL));
    if (res.status === 401) {
      markRevoked(db, acc.id, 'sites.list 401');
      throw new Error('401 unauthorized');
    }
    if (!res.ok) {
      const text = await res.text();
      markError(db, acc.id, `sites.list ${res.status}: ${text.slice(0, 200)}`);
      throw new Error(`sites.list ${res.status}`);
    }
    const json = (await res.json()) as {
      siteEntry?: { siteUrl: string; permissionLevel: string; platformProperty?: PlatformProperty }[];
    };
    return (json.siteEntry ?? []).map((s) => {
      const row: SiteRow = {
        siteUrl: s.siteUrl,
        permissionLevel: s.permissionLevel,
        accountId: acc.id,
        accountEmail: acc.email,
        accountLabel: acc.label
      };
      if (isPlatformProperty(s.siteUrl)) {
        row.platformProperty = {
          platform: s.platformProperty?.platform ?? platformFromUrl(s.siteUrl),
          ...(s.platformProperty?.handle ? { handle: s.platformProperty.handle } : {})
        };
      }
      return row;
    });
  });
}

function platformFromUrl(siteUrl: string): string {
  const host = siteUrl.slice('sc-creator-profile:'.length).split('/')[0].toLowerCase();
  if (host.includes('youtube')) return 'youtube';
  if (host.includes('instagram')) return 'instagram';
  if (host.includes('tiktok')) return 'tiktok';
  if (host === 'x.com' || host.includes('twitter')) return 'x';
  return host || 'unknown';
}

/**
 * Website and domain properties only. Sitemaps, indexing, host matching and the
 * rest of the domain scenarios read this list, so a platform profile can never
 * reach them.
 */
export async function listSitesForAccount(
  db: Db,
  acc: AccountRow
): Promise<SiteRow[]> {
  return (await listPropertiesForAccount(db, acc)).filter((s) => !isPlatformProperty(s.siteUrl));
}

export async function listSitesForAllAccounts(db: Db): Promise<SitesFanOut> {
  const accounts = listAccounts(db).filter((a) => a.status === 'active');
  const sites: SiteRow[] = [];
  const errors: SitesFanOut['errors'] = [];

  const settled = await Promise.allSettled(
    accounts.map((a) => listSitesForAccount(db, a))
  );

  settled.forEach((r, i) => {
    const acc = accounts[i];
    if (r.status === 'fulfilled') sites.push(...r.value);
    else
      errors.push({
        accountId: acc.id,
        accountEmail: acc.email,
        reason: (r.reason as Error).message
      });
  });

  return { sites, errors };
}

export interface DimensionFilter {
  dimension: 'query' | 'page' | 'country' | 'device' | 'searchAppearance';
  operator?: 'equals' | 'notEquals' | 'contains' | 'notContains' | 'includingRegex' | 'excludingRegex';
  expression: string;
}

export interface DimensionFilterGroup {
  groupType?: 'and';
  filters: DimensionFilter[];
}

/** Search Console's `type` (the old `searchType`). */
export type SearchType = 'web' | 'image' | 'video' | 'news' | 'discover' | 'googleNews' | 'webMultimodal';
/** `overall` is the default and includes generative AI features. */
export type SearchScope = 'overall' | 'generativeAi';

export interface SearchAnalyticsBody {
  startDate: string;
  endDate: string;
  dimensions: string[];
  type?: SearchType;
  scope?: SearchScope;
  aggregationType?: 'auto' | 'byPage' | 'byProperty';
  rowLimit?: number;
  startRow?: number;
  dimensionFilterGroups?: DimensionFilterGroup[];
  dataState?: 'all' | 'final';
}

// One definition of "last N days", shared with the export route and anything
// else that needs a window.
const gscDateRange = completedDayRange;

export async function searchAnalyticsQuery(
  db: Db,
  acc: AccountRow,
  siteUrl: string,
  body: SearchAnalyticsBody
): Promise<SearchAnalyticsRow[]> {
  // Default to fresh data ('all') so short windows like days=1 work.
  // Callers can override with dataState: 'final' for stable-only queries.
  const payload: SearchAnalyticsBody = { dataState: 'all', ...body };
  return gscCached(`saq:${acc.id}:${siteUrl}:${stableKey(payload)}`, () =>
    searchAnalyticsUncached(db, acc, siteUrl, payload)
  );
}

/**
 * The same request without the response cache. For callers that keep their own
 * compact copy (the portfolio snapshot) — caching the raw rows as well would
 * hold every portfolio-wide answer twice. Still rate-limited.
 */
export async function searchAnalyticsUncached(
  db: Db,
  acc: AccountRow,
  siteUrl: string,
  body: SearchAnalyticsBody
): Promise<SearchAnalyticsRow[]> {
  const payload: SearchAnalyticsBody = { dataState: 'all', ...body };
  const res = await gscLimiter.run(acc.id, () =>
    authorizedFetch(db, acc, SEARCH_ANALYTICS_URL(siteUrl), {
      method: 'POST',
      body: JSON.stringify(payload)
    })
  );
  if (res.status === 401) {
    markRevoked(db, acc.id, 'searchAnalytics 401');
    throw new Error('searchAnalytics 401 unauthorized');
  }
  if (!res.ok) {
    throw new Error(`searchAnalytics ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  const json = (await res.json()) as { rows?: SearchAnalyticsRow[] };
  return json.rows ?? [];
}

// ── Generative AI performance (scope=generativeAi) ──
//
// Checked against the live API on 2026-12-09: allowed for web, webMultimodal
// and discover only; rows carry clicks, impressions and ctr, never position;
// grouping by query or searchAppearance and filtering by query are 400s.
// Before AI_HISTORY_START the answer is an empty 200 — the same shape as "no AI
// impressions", so the history boundary is decided here by date, not by the API.

export const AI_HISTORY_START = '2026-05-18';
export const AI_SEARCH_TYPES = ['web', 'webMultimodal', 'discover'] as const;
export type AiSearchType = (typeof AI_SEARCH_TYPES)[number];
export type AiDimension = 'date' | 'page' | 'country' | 'device';

export function parseAiType(raw: string | null | undefined): AiSearchType {
  return (AI_SEARCH_TYPES as readonly string[]).includes(raw ?? '') ? (raw as AiSearchType) : 'web';
}

export interface AiRow {
  keys: string[];
  clicks: number;
  impressions: number;
  ctr: number;
}

export interface AiQueryBody {
  startDate: string;
  endDate: string;
  type: AiSearchType;
  /** No query or searchAppearance: the API refuses both for generative AI. */
  dimensions?: AiDimension[];
  rowLimit?: number;
  startRow?: number;
  filters?: { dimension: 'page' | 'country' | 'device'; operator?: DimensionFilter['operator']; expression: string }[];
}

function aiPayload(body: AiQueryBody): SearchAnalyticsBody {
  const dims = body.dimensions ?? [];
  return {
    startDate: body.startDate,
    endDate: body.endDate,
    type: body.type,
    scope: 'generativeAi',
    dimensions: dims,
    // Totals come from the property-level aggregate: a page-level sum counts a
    // little more (7825 vs 7747 impressions on the probe), and Search Console's
    // own report shows the property figure. Discover does not take byProperty.
    ...(body.type === 'discover' || dims.includes('page') || body.filters?.some((f) => f.dimension === 'page') ? {} : { aggregationType: 'byProperty' as const }),
    ...(body.rowLimit ? { rowLimit: body.rowLimit } : {}),
    ...(body.startRow ? { startRow: body.startRow } : {}),
    ...(body.filters?.length ? { dimensionFilterGroups: [{ filters: body.filters }] } : {}),
    dataState: 'all'
  };
}

/** Discover answers "no data" with an all-zero row, web with no rows: one shape here. */
function aiRows(rows: SearchAnalyticsRow[]): AiRow[] {
  return rows
    .filter((r) => r.impressions > 0 || r.clicks > 0)
    .map((r) => ({ keys: r.keys ?? [], clicks: r.clicks, impressions: r.impressions, ctr: r.ctr }));
}

/** Generative AI rows through the 60-minute response cache (key includes scope and type). */
export async function searchAnalyticsAi(db: Db, acc: AccountRow, siteUrl: string, body: AiQueryBody): Promise<AiRow[]> {
  return aiRows(await searchAnalyticsQuery(db, acc, siteUrl, aiPayload(body)));
}

/** The same without the response cache — for the AI portfolio snapshot. */
export async function searchAnalyticsAiUncached(db: Db, acc: AccountRow, siteUrl: string, body: AiQueryBody): Promise<AiRow[]> {
  return aiRows(await searchAnalyticsUncached(db, acc, siteUrl, aiPayload(body)));
}

/**
 * Overall rows of one search type, the denominator of every AI share. Same
 * type and window as the AI request it is compared with — never web overall
 * against Discover AI.
 */
export async function searchAnalyticsOverall(
  db: Db, acc: AccountRow, siteUrl: string, body: AiQueryBody, cached = true
): Promise<AiRow[]> {
  const payload: SearchAnalyticsBody = { ...aiPayload(body), scope: 'overall' };
  const rows = cached
    ? await searchAnalyticsQuery(db, acc, siteUrl, payload)
    : await searchAnalyticsUncached(db, acc, siteUrl, payload);
  return aiRows(rows);
}

// Deterministic key for a cache entry: the whole body, nested filters
// included, with object keys sorted at every level so the spelling of the
// literal does not matter. Array order is kept - it carries meaning. Flattening
// with String() once turned every filter into "[object Object]", and one
// query's history was served for another.
function stableKey(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v as Record<string, unknown>)
            .sort()
            .map((k) => [k, (v as Record<string, unknown>)[k]])
        )
      : v
  );
}

// Search Console returns at most 25,000 rows per response and never says that
// more exist, so a single request silently truncates a large export.
export const SEARCH_ANALYTICS_PAGE_SIZE = 25_000;

// Number(), on its own, turns a typo into Infinity or NaN — and NaN silently
// removes the cap, because every comparison against it is false.
export function positiveIntFromEnv(
  raw: string | undefined, fallback: number, max = Number.MAX_SAFE_INTEGER
): number {
  const n = Number((raw ?? '').trim());
  if (!Number.isSafeInteger(n) || n <= 0) return fallback;
  return Math.min(n, max);
}

// An export bounded only by MAX_SAFE_INTEGER is not bounded. One stray digit in
// the environment should not turn the cap off.
export const SEARCH_ANALYTICS_MAX_ROWS_LIMIT = 2_000_000;
// Paging without a ceiling trades silent truncation for an export that can
// exhaust memory or run past any request timeout. The CSV is built row by row,
// but the API quota and the wall clock still need a bound.
export const SEARCH_ANALYTICS_MAX_ROWS = positiveIntFromEnv(
  process.env.GSC_EXPORT_MAX_ROWS, 250_000, SEARCH_ANALYTICS_MAX_ROWS_LIMIT
);

export interface SearchAnalyticsPages extends AsyncIterable<SearchAnalyticsRow[]> {
  /** True when the cap stopped the walk before the data ran out. */
  readonly truncated: boolean;
  /** The cap actually in force, which env parsing may have clamped. */
  readonly maxRows: number;
}

export function searchAnalyticsPages(
  db: Db,
  acc: AccountRow,
  siteUrl: string,
  body: Omit<SearchAnalyticsBody, 'rowLimit' | 'startRow'>,
  opts: { pageSize?: number; maxRows?: number; signal?: AbortSignal } = {}
): SearchAnalyticsPages {
  // Clamped to what one response can carry. Asking for more gets 25,000 back,
  // which reads as a short page — "we are done" — while startRow would have
  // stepped over every row the API never delivered.
  const pageSize = Math.min(
    opts.pageSize ?? positiveIntFromEnv(process.env.GSC_EXPORT_PAGE_SIZE, SEARCH_ANALYTICS_PAGE_SIZE),
    SEARCH_ANALYTICS_PAGE_SIZE
  );
  const maxRows = Math.min(
    opts.maxRows ?? positiveIntFromEnv(
      process.env.GSC_EXPORT_MAX_ROWS, 250_000, SEARCH_ANALYTICS_MAX_ROWS_LIMIT
    ),
    SEARCH_ANALYTICS_MAX_ROWS_LIMIT
  );
  const state = { truncated: false };

  async function* walk(): AsyncGenerator<SearchAnalyticsRow[]> {
    let fetched = 0;
    for (let startRow = 0; ; startRow += pageSize) {
      // Checked before each request, so a client that closed the download stops
      // costing quota rather than paying for the whole walk.
      if (opts.signal?.aborted) return;
      const page = await searchAnalyticsQuery(db, acc, siteUrl, {
        ...body, rowLimit: pageSize, startRow
      });
      if (page.length === 0) return;

      const remaining = maxRows - fetched;
      if (page.length >= remaining) {
        const ambiguous = page.length === remaining && page.length === pageSize;
        state.truncated = page.length > remaining;
        // Handed over before the probe: rows already in hand must not be lost
        // to a request whose only job is to label them.
        yield page.slice(0, remaining);
        if (ambiguous && !opts.signal?.aborted) {
          // The cap was filled exactly, on a full page. Only the next row can
          // say whether anything was left behind — so ask for exactly one.
          try {
            const probe = await searchAnalyticsQuery(db, acc, siteUrl, {
              ...body, rowLimit: 1, startRow: startRow + pageSize
            });
            state.truncated = probe.length > 0;
          } catch {
            // Unknown is closer to "short" than to "complete" here.
            state.truncated = true;
          }
        }
        return;
      }
      fetched += page.length;
      yield page;
      // A short page is the only signal the API gives that it is done.
      if (page.length < pageSize) return;
    }
  }

  return {
    get truncated() { return state.truncated; },
    maxRows,
    [Symbol.asyncIterator]: walk
  };
}

export async function revokeToken(token: string): Promise<void> {
  await fetch(REVOKE_URL(token), { method: 'POST' });
}

// ---------------------------------------------------------------------------
// Sitemaps API
// ---------------------------------------------------------------------------

export interface GscSitemap {
  path: string;            // submitted sitemap URL
  isPending: boolean;
  isSitemapsIndex: boolean;
  type: string;            // "WEB", "VIDEO", etc.
  lastSubmitted?: string;
  lastDownloaded?: string;
  warnings?: string;
  errors?: string;
  contents?: { type: string; submitted?: string; indexed?: string }[];
}

const SITEMAPS_LIST_URL = (siteUrl: string) =>
  `https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(siteUrl)}/sitemaps`;

const SITEMAP_SUBMIT_URL = (siteUrl: string, feedpath: string) =>
  `https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(
    siteUrl
  )}/sitemaps/${encodeURIComponent(feedpath)}`;

export async function listSitemaps(
  db: Db,
  acc: AccountRow,
  siteUrl: string,
  signal?: AbortSignal
): Promise<GscSitemap[]> {
  const res = await authorizedFetch(db, acc, SITEMAPS_LIST_URL(siteUrl), { signal });
  if (res.status === 401) {
    markRevoked(db, acc.id, 'sitemaps.list 401');
    throw new Error('sitemaps.list 401');
  }
  if (!res.ok) {
    throw new Error(`sitemaps.list ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  const json = (await res.json()) as { sitemap?: GscSitemap[] };
  return json.sitemap ?? [];
}

// PUT a single sitemap feedpath — tells Google to (re)submit it. Empty body, 2xx = ok.
export async function submitSitemap(
  db: Db,
  acc: AccountRow,
  siteUrl: string,
  feedpath: string
): Promise<void> {
  const res = await authorizedFetch(db, acc, SITEMAP_SUBMIT_URL(siteUrl, feedpath), {
    method: 'PUT'
  });
  if (res.status === 401) {
    markRevoked(db, acc.id, 'sitemaps.submit 401');
    throw new Error('sitemaps.submit 401');
  }
  if (!res.ok) {
    throw new Error(`sitemaps.submit ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
}

// DELETE a single sitemap feedpath — tells Google to drop it. 2xx/204 = ok.
export async function deleteSitemap(
  db: Db,
  acc: AccountRow,
  siteUrl: string,
  feedpath: string
): Promise<void> {
  const res = await authorizedFetch(db, acc, SITEMAP_SUBMIT_URL(siteUrl, feedpath), {
    method: 'DELETE'
  });
  if (res.status === 401) {
    markRevoked(db, acc.id, 'sitemaps.delete 401');
    throw new Error('sitemaps.delete 401');
  }
  if (!res.ok && res.status !== 204) {
    throw new Error(`sitemaps.delete ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
}

function siteHomepage(siteUrl: string): string {
  if (siteUrl.startsWith('sc-domain:')) return `https://${siteUrl.slice('sc-domain:'.length)}/`;
  return siteUrl;
}

export interface SitemapSubmitResult {
  submitted: string[];
  failed: { path: string; reason: string }[];
  source: 'gsc-list' | 'guess' | 'none';
}

// Resubmit every sitemap GSC already knows for this site. If none are listed,
// fall back to guessing {site}/sitemap.xml and submitting that.
export async function resubmitSitemapsForSite(
  db: Db,
  acc: AccountRow,
  siteUrl: string
): Promise<SitemapSubmitResult> {
  let paths: string[] = [];
  let source: SitemapSubmitResult['source'] = 'gsc-list';

  try {
    const sitemaps = await listSitemaps(db, acc, siteUrl);
    paths = sitemaps.map((s) => s.path).filter(Boolean);
  } catch {
    // sitemaps.list failed (other than 401, which already threw) — fall through to guess.
    paths = [];
  }

  if (paths.length === 0) {
    paths = [new URL('/sitemap.xml', siteHomepage(siteUrl)).toString()];
    source = 'guess';
  }

  const settled = await Promise.allSettled(
    paths.map((p) => submitSitemap(db, acc, siteUrl, p))
  );

  const submitted: string[] = [];
  const failed: { path: string; reason: string }[] = [];
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled') submitted.push(paths[i]);
    else failed.push({ path: paths[i], reason: (r.reason as Error).message.slice(0, 200) });
  });

  return { submitted, failed, source: submitted.length === 0 && source === 'guess' ? 'none' : source };
}

export interface SitemapResyncResult {
  robots: string[];                                       // sitemaps declared in robots.txt
  deleted: string[];                                      // previously-registered sitemaps removed
  submitted: string[];                                    // robots sitemaps (re)submitted
  failed: { path: string; op: 'delete' | 'submit'; reason: string }[];
}

// Drop every sitemap GSC currently knows for this site, then submit the given
// robots.txt-declared ones. The caller supplies the robots list (the popup
// already has it) so we don't re-fetch robots.txt here. Errors collected per path.
export async function resyncSitemapsFromRobots(
  db: Db,
  acc: AccountRow,
  siteUrl: string,
  robots: string[]
): Promise<SitemapResyncResult> {
  const existing = await listSitemaps(db, acc, siteUrl);

  const deleted: string[] = [];
  const submitted: string[] = [];
  const failed: SitemapResyncResult['failed'] = [];

  for (const sm of existing) {
    try {
      await deleteSitemap(db, acc, siteUrl, sm.path);
      deleted.push(sm.path);
    } catch (e) {
      failed.push({ path: sm.path, op: 'delete', reason: (e as Error).message.slice(0, 200) });
    }
  }

  for (const p of robots) {
    try {
      await submitSitemap(db, acc, siteUrl, p);
      submitted.push(p);
    } catch (e) {
      failed.push({ path: p, op: 'submit', reason: (e as Error).message.slice(0, 200) });
    }
  }

  return { robots, deleted, submitted, failed };
}

// ---------------------------------------------------------------------------
// URL Inspection API
// ---------------------------------------------------------------------------

const URL_INSPECTION_URL =
  'https://searchconsole.googleapis.com/v1/urlInspection/index:inspect';

export interface IndexStatusResult {
  verdict: 'PASS' | 'FAIL' | 'PARTIAL' | 'NEUTRAL' | 'VERDICT_UNSPECIFIED';
  coverageState?: string;
  robotsTxtState?: string;
  indexingState?: string;
  lastCrawlTime?: string;
  pageFetchState?: string;
  googleCanonical?: string;
  userCanonical?: string;
}

export interface InspectedUrl {
  inspectionUrl: string;
  status: 'ok' | 'error';
  index?: IndexStatusResult;
  link?: string; // GSC "open in URL Inspection" deep-link, straight from the API (has the hash id)
  error?: string;
}

export async function inspectUrl(
  db: Db,
  acc: AccountRow,
  siteUrl: string,
  inspectionUrl: string,
  languageCode: string = 'en-US'
): Promise<{ index: IndexStatusResult; link?: string }> {
  const res = await authorizedFetch(db, acc, URL_INSPECTION_URL, {
    method: 'POST',
    body: JSON.stringify({ inspectionUrl, siteUrl, languageCode })
  });
  if (res.status === 401) {
    markRevoked(db, acc.id, 'urlInspection 401');
    throw new Error('urlInspection 401 unauthorized');
  }
  if (res.status === 429) {
    throw new Error('urlInspection 429 quota exceeded (2000/day)');
  }
  if (!res.ok) {
    throw new Error(
      `urlInspection ${res.status}: ${(await res.text()).slice(0, 200)}`
    );
  }
  const json = (await res.json()) as {
    inspectionResult?: { indexStatusResult?: IndexStatusResult; inspectionResultLink?: string };
  };
  return {
    index: json.inspectionResult?.indexStatusResult ?? { verdict: 'VERDICT_UNSPECIFIED' },
    link: json.inspectionResult?.inspectionResultLink
  };
}

export async function bulkInspect(
  db: Db,
  acc: AccountRow,
  siteUrl: string,
  urls: string[]
): Promise<InspectedUrl[]> {
  const settled = await mapSettledLimit(
    urls,
    (u) => inspectUrl(db, acc, siteUrl, u),
    INSPECT_LIMIT
  );
  return urls.map((u, i) => {
    const r = settled[i];
    if (r.status === 'fulfilled')
      return { inspectionUrl: u, status: 'ok' as const, index: r.value.index, link: r.value.link };
    return {
      inspectionUrl: u,
      status: 'error' as const,
      error: (r.reason as Error).message.slice(0, 200)
    };
  });
}

export interface DailyRow {
  date: string; // YYYY-MM-DD
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

export interface PeriodTotals {
  clicks: number;
  impressions: number;
  ctr: number;       // weighted: total_clicks / total_impressions
  position: number;  // weighted by impressions
}

// Search Console keeps roughly 16 months. Past half of that, the previous
// period lands where there is no data, and a comparison against nothing reads
// as a confident -100% rather than as "unknown".
export const GSC_HISTORY_DAYS = 480;

export function canCompare(days: number): boolean {
  return days * 2 <= GSC_HISTORY_DAYS;
}

export function totalsOf(rows: DailyRow[]): PeriodTotals {
  let clicks = 0, impressions = 0, posWeightedSum = 0;
  for (const r of rows) {
    clicks += r.clicks;
    impressions += r.impressions;
    posWeightedSum += r.position * r.impressions;
  }
  return {
    clicks,
    impressions,
    ctr: impressions > 0 ? clicks / impressions : 0,
    position: impressions > 0 ? posWeightedSum / impressions : 0
  };
}

export interface AggregatedQuery {
  query: string;
  page: string;
  country: string;   // ISO 3166-1 alpha-3 lowercase from GSC (e.g. 'rus', 'usa'); '' if missing
  clicks: number;
  impressions: number;
  ctr: number;       // clicks / impressions
  position: number;  // weighted avg by impressions
}

export interface PerSiteQueries {
  accountId: string;
  siteUrl: string;
  rows: AggregatedQuery[]; // top per site by impressions
}

export interface PerSiteQueriesFanOut {
  entries: PerSiteQueries[];
  errors: { accountId: string; accountEmail: string; reason: string }[];
}

export async function fetchPerSiteQueries(
  db: Db,
  days: number,
  perSiteLimit: number = 1000
): Promise<PerSiteQueriesFanOut> {
  const accounts = listAccounts(db).filter((a) => a.status === 'active');

  const perAccount = await Promise.allSettled(
    accounts.map((a) =>
      listSitesForAccount(db, a).then((sites) => ({ acc: a, sites }))
    )
  );

  const pairs: { acc: AccountRow; site: SiteRow }[] = [];
  const errors: PerSiteQueriesFanOut['errors'] = [];
  perAccount.forEach((r, i) => {
    const acc = accounts[i];
    if (r.status === 'fulfilled') {
      r.value.sites.forEach((s) => pairs.push({ acc, site: s }));
    } else {
      errors.push({
        accountId: acc.id,
        accountEmail: acc.email,
        reason: (r.reason as Error).message
      });
    }
  });

  if (pairs.length === 0) return { entries: [], errors };

  const { startDate, endDate } = gscDateRange(days);

  const perSite = await mapSettledLimit(pairs, ({ acc, site }) =>
    searchAnalyticsQuery(db, acc, site.siteUrl, {
      startDate,
      endDate,
      dimensions: ['query', 'page', 'country'],
      rowLimit: perSiteLimit
    })
  );

  const entries: PerSiteQueries[] = [];
  perSite.forEach((r, i) => {
    const { acc, site } = pairs[i];
    if (r.status !== 'fulfilled') return;
    const rows: AggregatedQuery[] = r.value.map((row) => ({
      query: row.keys[0] ?? '',
      page: row.keys[1] ?? '',
      country: row.keys[2] ?? '',
      clicks: row.clicks,
      impressions: row.impressions,
      ctr: row.ctr,
      position: row.position
    }));
    entries.push({ accountId: acc.id, siteUrl: site.siteUrl, rows });
  });

  return { entries, errors };
}

export interface SiteSummary {
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
  series: number[]; // daily clicks over the window, oldest → newest (for the sparkline)
}

export interface SiteWithSummary extends SiteRow {
  summary: SiteSummary | null;
  summaryError: string | null;
}

export interface SitesWithSummaryFanOut {
  sites: SiteWithSummary[];
  errors: { accountId: string; accountEmail: string; reason: string }[];
}

export async function listSitesWithSummary(
  db: Db,
  days = 28
): Promise<SitesWithSummaryFanOut> {
  const accounts = listAccounts(db).filter((a) => a.status === 'active');

  // Step 1: fan-out sites.list per account, capture (acc, site[]) and per-account errors.
  const perAccount = await Promise.allSettled(
    accounts.map((a) => listSitesForAccount(db, a).then((sites) => ({ acc: a, sites })))
  );

  const pairs: { acc: AccountRow; site: SiteRow }[] = [];
  const errors: SitesWithSummaryFanOut['errors'] = [];
  perAccount.forEach((r, i) => {
    const acc = accounts[i];
    if (r.status === 'fulfilled') {
      r.value.sites.forEach((s) => pairs.push({ acc, site: s }));
    } else {
      errors.push({
        accountId: acc.id,
        accountEmail: acc.email,
        reason: (r.reason as Error).message
      });
    }
  });

  // Step 2: parallel summaries — one call per site, dims=['date'] so a single call yields both
  // the aggregate totals (summed) and the daily series (for the sparkline). Same call count as
  // a totals-only fetch — the sparkline is effectively free.
  const { startDate, endDate } = gscDateRange(days);
  const summaries = await mapSettledLimit(pairs, ({ acc, site }) =>
    searchAnalyticsQuery(db, acc, site.siteUrl, {
      startDate,
      endDate,
      dimensions: ['date'],
      rowLimit: 500
    })
  );

  // Step 3: zip pairs + summaries into SiteWithSummary[].
  const sites: SiteWithSummary[] = pairs.map(({ site }, i) => {
    const r = summaries[i];
    if (r.status === 'fulfilled') {
      const rows = [...r.value].sort((a, b) => (a.keys[0] ?? '').localeCompare(b.keys[0] ?? ''));
      const clicks = rows.reduce((s, x) => s + x.clicks, 0);
      const impressions = rows.reduce((s, x) => s + x.impressions, 0);
      const posWeight = rows.reduce((s, x) => s + x.position * x.impressions, 0);
      return {
        ...site,
        summary: {
          clicks,
          impressions,
          ctr: impressions > 0 ? clicks / impressions : 0,
          position: impressions > 0 ? posWeight / impressions : 0,
          series: rows.map((x) => x.clicks)
        },
        summaryError: null
      };
    }
    return {
      ...site,
      summary: null,
      summaryError: (r.reason as Error).message.slice(0, 200)
    };
  });

  return { sites, errors };
}

export interface QueryHistoryDailyRow {
  date: string; // YYYY-MM-DD
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

export interface QueryHistoryEntry {
  accountId: string;
  accountEmail: string;
  accountLabel: string | null;
  siteUrl: string;
  rows: QueryHistoryDailyRow[];
}

export interface QueryHistoryFanOut {
  entries: QueryHistoryEntry[];
  errors: { accountId: string; accountEmail: string; reason: string }[];
}

export async function fetchQueryHistory(
  db: Db,
  query: string,
  days: number = 480
): Promise<QueryHistoryFanOut> {
  const accounts = listAccounts(db).filter((a) => a.status === 'active');

  const perAccount = await Promise.allSettled(
    accounts.map((a) =>
      listSitesForAccount(db, a).then((sites) => ({ acc: a, sites }))
    )
  );

  const pairs: { acc: AccountRow; site: SiteRow }[] = [];
  const errors: QueryHistoryFanOut['errors'] = [];
  perAccount.forEach((r, i) => {
    const acc = accounts[i];
    if (r.status === 'fulfilled') {
      r.value.sites.forEach((s) => pairs.push({ acc, site: s }));
    } else {
      errors.push({
        accountId: acc.id,
        accountEmail: acc.email,
        reason: (r.reason as Error).message
      });
    }
  });

  if (pairs.length === 0) return { entries: [], errors };

  const { startDate, endDate } = gscDateRange(days);

  const fetches = await mapSettledLimit(pairs, ({ acc, site }) =>
    searchAnalyticsQuery(db, acc, site.siteUrl, {
      startDate,
      endDate,
      dimensions: ['date'],
      rowLimit: 25000,
      dimensionFilterGroups: [
        { filters: [{ dimension: 'query', operator: 'equals', expression: query }] }
      ]
    })
  );

  const entries: QueryHistoryEntry[] = [];
  fetches.forEach((r, i) => {
    if (r.status !== 'fulfilled') return;
    const { acc, site } = pairs[i];
    const rows: QueryHistoryDailyRow[] = r.value
      .map((row) => ({
        date: row.keys[0] ?? '',
        clicks: row.clicks,
        impressions: row.impressions,
        ctr: row.ctr,
        position: row.position
      }))
      .sort((a, b) => a.date.localeCompare(b.date));
    if (rows.length > 0) {
      entries.push({
        accountId: acc.id,
        accountEmail: acc.email,
        accountLabel: acc.label,
        siteUrl: site.siteUrl,
        rows
      });
    }
  });

  return { entries, errors };
}

// ─── Single-site fetches for the site detail page ─────────────────────────────

// One GSC call: query+page rows for the last `days`. Powers Striking / Cannibalization /
// CTR / Branded from a single response (the caller computes all four in analytics.ts).
export async function fetchSiteQueryPages(
  db: Db,
  acc: AccountRow,
  siteUrl: string,
  days: number = 28,
  rowLimit: number = 5000
): Promise<SearchAnalyticsRow[]> {
  const { startDate, endDate } = gscDateRange(days);
  return searchAnalyticsQuery(db, acc, siteUrl, {
    startDate,
    endDate,
    dimensions: ['query', 'page'],
    rowLimit
  });
}

// Two page-level windows for content decay: the recent `days` vs the same-length window
// ending `offsetDays` ago. Default is the immediately preceding period (offsetDays = days),
// e.g. last 28d vs the 28d before that — this catches recent declines, unlike a fixed
// months-ago baseline which misses drops on sites that had little traffic back then.
export async function fetchSiteDecayPages(
  db: Db,
  acc: AccountRow,
  siteUrl: string,
  days: number = 28,
  offsetDays?: number,
  rowLimit: number = 5000
): Promise<{ recent: SearchAnalyticsRow[]; prior: SearchAnalyticsRow[] }> {
  const gap = offsetDays ?? days;
  const now = Date.now();
  const recentRange = gscDateRange(days, now);
  // `gap` is the distance between the two windows' end dates; both hold exactly
  // `days` dates, so the default gap of `days` makes them adjacent.
  const priorEnd = addCalendarDays(recentRange.endDate, -gap);
  const priorStart = addCalendarDays(priorEnd, -(days - 1));
  const [recent, prior] = await Promise.all([
    searchAnalyticsQuery(db, acc, siteUrl, {
      startDate: recentRange.startDate,
      endDate: recentRange.endDate,
      dimensions: ['page'],
      rowLimit
    }),
    searchAnalyticsQuery(db, acc, siteUrl, {
      startDate: priorStart,
      endDate: priorEnd,
      dimensions: ['page'],
      rowLimit
    })
  ]);
  return { recent, prior };
}

export interface PortfolioDecayEntry {
  accountId: string;
  siteUrl: string;
  recent: SearchAnalyticsRow[];
  prior: SearchAnalyticsRow[];
}

export interface PortfolioDecayFanOut {
  entries: PortfolioDecayEntry[];
  errors: { accountId: string; accountEmail: string; reason: string }[];
}

// Portfolio-wide content decay: two page-level windows per site (recent vs ~3mo earlier).
// Heavier than the query fan-out (2 calls/site) — call lazily.
export async function fetchPortfolioDecayPages(
  db: Db,
  days: number = 28,
  offsetDays?: number,
  rowLimit: number = 5000
): Promise<PortfolioDecayFanOut> {
  const accounts = listAccounts(db).filter((a) => a.status === 'active');

  const perAccount = await Promise.allSettled(
    accounts.map((a) => listSitesForAccount(db, a).then((sites) => ({ acc: a, sites })))
  );

  const pairs: { acc: AccountRow; site: SiteRow }[] = [];
  const errors: PortfolioDecayFanOut['errors'] = [];
  perAccount.forEach((r, i) => {
    const acc = accounts[i];
    if (r.status === 'fulfilled') r.value.sites.forEach((s) => pairs.push({ acc, site: s }));
    else errors.push({ accountId: acc.id, accountEmail: acc.email, reason: (r.reason as Error).message });
  });

  const settled = await mapSettledLimit(pairs, ({ acc, site }) =>
    fetchSiteDecayPages(db, acc, site.siteUrl, days, offsetDays, rowLimit)
  );

  const entries: PortfolioDecayEntry[] = [];
  settled.forEach((r, i) => {
    if (r.status !== 'fulfilled') return;
    const { acc, site } = pairs[i];
    entries.push({ accountId: acc.id, siteUrl: site.siteUrl, recent: r.value.recent, prior: r.value.prior });
  });

  return { entries, errors };
}

export interface SiteDaily {
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
  series: { date: string; clicks: number; impressions: number }[]; // oldest → newest
}

// One GSC call, dims=['date']: aggregate totals + daily series for a single site (sparkline +
// Overview header on the detail page).
export async function fetchSiteDaily(
  db: Db,
  acc: AccountRow,
  siteUrl: string,
  days: number = 28
): Promise<SiteDaily> {
  const { startDate, endDate } = gscDateRange(days);
  const rows = await searchAnalyticsQuery(db, acc, siteUrl, {
    startDate,
    endDate,
    dimensions: ['date'],
    rowLimit: 500
  });
  const sorted = [...rows].sort((a, b) => (a.keys[0] ?? '').localeCompare(b.keys[0] ?? ''));
  const clicks = sorted.reduce((s, x) => s + x.clicks, 0);
  const impressions = sorted.reduce((s, x) => s + x.impressions, 0);
  const posWeight = sorted.reduce((s, x) => s + x.position * x.impressions, 0);
  return {
    clicks,
    impressions,
    ctr: impressions > 0 ? clicks / impressions : 0,
    position: impressions > 0 ? posWeight / impressions : 0,
    series: sorted.map((x) => ({ date: x.keys[0] ?? '', clicks: x.clicks, impressions: x.impressions }))
  };
}
