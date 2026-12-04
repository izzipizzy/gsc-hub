import type { PageServerLoad } from './$types';
import { db } from '$lib/server/db';
import { requireAdmin } from '$lib/server/guard';
import { dataForSeoCredentials, keywordJobs } from '$lib/server/keyword-jobs';
import { COUNTRIES_TTL_MS, getCachedCountries, queryKeywordRows } from '$lib/server/keyword-store';
import { parseKeywordQuery } from '$lib/utils/keywords';

/** Google United States, English: the DataForSEO default when nothing was run yet. */
const DEFAULT_SCOPE = { locationCode: 2840, languageCode: 'en' };

export const load: PageServerLoad = ({ locals, url, depends }) => {
  requireAdmin(locals);
  depends('app:keywords');
  const database = db();
  const history = keywordJobs.history(database);
  const latest = history[0];
  const query = parseKeywordQuery(url.searchParams, latest ? { locationCode: latest.locationCode, languageCode: latest.languageCode } : DEFAULT_SCOPE);
  // The picker's country and language; the table may show a run from another one.
  const selection = { locationCode: query.locationCode, languageCode: query.languageCode };
  const run = query.runId ? keywordJobs.get(database, query.runId) : null;
  const missingRun = query.scope === 'run' && !run;
  const scoped = run ? { ...query, locationCode: run.locationCode, languageCode: run.languageCode }
    : { ...query, scope: 'all' as const, runId: null };
  const cached = getCachedCountries(database);
  return {
    configured: dataForSeoCredentials(database) !== null,
    countries: cached?.countries ?? [],
    countriesStale: !cached || Date.now() - cached.fetchedAt >= COUNTRIES_TTL_MS,
    selection,
    query: scoped,
    run,
    missingRun,
    current: keywordJobs.current(database),
    history,
    results: queryKeywordRows(database, scoped)
  };
};
