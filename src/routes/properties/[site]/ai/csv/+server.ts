import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '$lib/server/db';
import { getAccount } from '$lib/server/accounts';
import { requireAdmin } from '$lib/server/guard';
import { parseAiType } from '$lib/server/google';
import { parseCsvDim, siteAiCsv } from '$lib/server/site-ai';

function parseDays(raw: string | null): number {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n < 1) return 28;
  return Math.min(n, 480);
}

export const GET: RequestHandler = async ({ params, url, locals }) => {
  requireAdmin(locals);
  const acc = getAccount(db(), url.searchParams.get('acc') ?? '');
  if (!acc) throw error(404, 'account not found');
  const type = parseAiType(url.searchParams.get('type'));
  const days = parseDays(url.searchParams.get('days'));
  const dim = parseCsvDim(url.searchParams.get('dim'));
  try {
    const { csv, filename } = await siteAiCsv(db(), acc, params.site, type, days, dim);
    return new Response(csv, {
      headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${filename}"` }
    });
  } catch (e) {
    throw error(502, (e as Error).message.slice(0, 200));
  }
};
