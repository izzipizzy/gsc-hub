import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '$lib/server/db';
import { requireAdmin } from '$lib/server/guard';
import { keywordJobs } from '$lib/server/keyword-jobs';
import { allKeywordRows } from '$lib/server/keyword-store';
import { keywordsCsv } from '$lib/server/keyword-csv';
import { parseKeywordQuery } from '$lib/utils/keywords';

/** The results table as filtered and sorted on the page, without paging. */
export const GET: RequestHandler = ({ locals, url }) => {
  requireAdmin(locals);
  const database = db();
  const query = parseKeywordQuery(url.searchParams, { locationCode: 2840, languageCode: 'en' });
  let scoped = { ...query, scope: 'all' as 'run' | 'all', runId: null as string | null };
  if (query.runId) {
    const run = keywordJobs.get(database, query.runId);
    if (!run) throw error(404, 'Запуск не найден');
    scoped = { ...query, locationCode: run.locationCode, languageCode: run.languageCode };
  }
  const name = `keywords-${scoped.scope === 'run' ? 'run' : `${scoped.locationCode}-${scoped.languageCode}`}-${new Date().toISOString().slice(0, 10)}.csv`;
  return new Response(keywordsCsv(allKeywordRows(database, scoped)), {
    headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${name}"`, 'cache-control': 'no-store' }
  });
};
