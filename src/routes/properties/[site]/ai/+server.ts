import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '$lib/server/db';
import { getAccount } from '$lib/server/accounts';
import { requireAdmin } from '$lib/server/guard';
import { parseAiType } from '$lib/server/google';
import { siteAiReport } from '$lib/server/site-ai';

function parseDays(raw: string | null): number {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n < 1) return 28;
  return Math.min(n, 480);
}

// Site page AI tab. Parts fail separately: a failed country breakdown does not
// hide the totals.
export const GET: RequestHandler = async ({ params, url, locals }) => {
  requireAdmin(locals);
  const acc = getAccount(db(), url.searchParams.get('acc') ?? '');
  if (!acc) throw error(404, 'account not found');
  const type = parseAiType(url.searchParams.get('type'));
  const days = parseDays(url.searchParams.get('days'));
  return json(await siteAiReport(db(), acc, params.site, type, days));
};
