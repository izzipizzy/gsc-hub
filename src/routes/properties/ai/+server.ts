import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '$lib/server/db';
import { requireAdmin } from '$lib/server/guard';
import { listHiddenSites } from '$lib/server/hidden';
import { parseAiType } from '$lib/server/google';
import { parseAiSort, readAiPortfolio, sortAiRows } from '$lib/server/portfolio-ai';
import { portfolioSchedule } from '$lib/server/portfolio-schedule';
import { paginate, parsePage } from '$lib/utils/paging';

function parseDays(raw: string | null): number {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n < 1) return 28;
  return Math.min(n, 480);
}

// Portfolio AI tab: generative AI performance per site from the AI snapshot.
// Never waits on a pass — returns what the store holds plus its status.
export const GET: RequestHandler = async ({ url, locals }) => {
  requireAdmin(locals);
  const database = db();
  const type = parseAiType(url.searchParams.get('type'));
  const days = parseDays(url.searchParams.get('days'));
  const sort = parseAiSort(url.searchParams.get('sort'));
  const dir = url.searchParams.get('dir') === 'asc' ? 'asc' : 'desc';

  const view = await readAiPortfolio(database, type, days, new Set(listHiddenSites(database)), { wait: false });
  // Totals cover every visible site, so the table is not filtered either.
  const sites = sortAiRows(view.sites, sort, dir);
  const paged = paginate(sites, parsePage(url.searchParams.get('page')));

  return json({
    type,
    days,
    sort,
    dir,
    periods: view.periods,
    totals: view.totals,
    daily: view.daily,
    sites: paged,
    platforms: sortAiRows(view.platforms, sort, dir),
    accountErrors: view.accountErrors,
    status: view.status,
    overallStatus: view.overallStatus,
    schedule: type === 'web' ? portfolioSchedule() : null
  });
};
