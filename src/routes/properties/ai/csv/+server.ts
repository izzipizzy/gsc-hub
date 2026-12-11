import type { RequestHandler } from './$types';
import { db } from '$lib/server/db';
import { requireAdmin } from '$lib/server/guard';
import { listHiddenSites } from '$lib/server/hidden';
import { parseAiType } from '$lib/server/google';
import { aiRowsCsv, readAiPortfolio, sortAiRows } from '$lib/server/portfolio-ai';

function parseDays(raw: string | null): number {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n < 1) return 28;
  return Math.min(n, 480);
}

// Every site of the AI tab, websites then platform profiles. Waits for a cold
// store: a file of "pending" rows would be useless.
export const GET: RequestHandler = async ({ url, locals }) => {
  requireAdmin(locals);
  const database = db();
  const type = parseAiType(url.searchParams.get('type'));
  const days = parseDays(url.searchParams.get('days'));
  const view = await readAiPortfolio(database, type, days, new Set(listHiddenSites(database)), { wait: true });
  const rows = [...sortAiRows(view.sites, 'clicks', 'desc'), ...sortAiRows(view.platforms, 'clicks', 'desc')];
  const { startDate, endDate } = view.periods.current;
  return new Response(aiRowsCsv(rows, view), {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="ai-${type}-${startDate}_${endDate}.csv"`
    }
  });
};
