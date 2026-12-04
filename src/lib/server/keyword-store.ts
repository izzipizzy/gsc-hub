// The only module with SQL on keyword_runs, keyword_run_items, keyword_metrics
// and keyword_locations_cache.
import type { Db } from './db';
import type { DifficultyItem, VolumeItem } from './keyword-providers';
import { matchToRequested } from './keyword-providers';
import type { KeywordCountry, KeywordItemStatus, KeywordQuery, KeywordRow, KeywordRunState,
  KeywordRunSummary } from '$lib/utils/keywords';

export const COUNTRIES_TTL_MS = 30 * 24 * 60 * 60_000;

export function getCachedCountries(database: Db): { countries: KeywordCountry[]; fetchedAt: number } | null {
  const row = database.prepare('SELECT fetched_at AS fetchedAt, countries FROM keyword_locations_cache WHERE id = 1')
    .get() as { fetchedAt: number; countries: string } | undefined;
  if (!row) return null;
  try { return { countries: JSON.parse(row.countries), fetchedAt: row.fetchedAt }; } catch { return null; }
}

export function saveCachedCountries(database: Db, countries: KeywordCountry[], now = Date.now()): void {
  database.prepare(`INSERT INTO keyword_locations_cache (id, fetched_at, countries) VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET fetched_at = excluded.fetched_at, countries = excluded.countries`)
    .run(now, JSON.stringify(countries));
}

const SUMMARY = `id, location_code AS locationCode, location_name AS locationName, language_code AS languageCode,
  language_name AS languageName, state, total, to_check AS toCheck, done, skipped_recent AS skippedRecent,
  batches_total AS batchesTotal, batches_done AS batchesDone, requests, cost_usd AS costUsd,
  started_at AS startedAt, finished_at AS finishedAt, stop_reason AS stopReason`;

export interface NewKeywordRun {
  id: string;
  locationCode: number;
  locationName: string;
  languageCode: string;
  languageName: string;
  startedAt: number;
  keywords: string[];
  recent: ReadonlySet<string>;
  batchSize: number;
  options: { skipRecentDays: number | null };
}

/** Header and every item in one transaction, before any paid request. */
export function createKeywordRun(database: Db, run: NewKeywordRun): KeywordRunSummary {
  const toCheck = run.keywords.filter((k) => !run.recent.has(k));
  const batchesTotal = Math.ceil(toCheck.length / run.batchSize);
  database.transaction(() => {
    database.prepare(`INSERT INTO keyword_runs (id, location_code, location_name, language_code, language_name, state,
      total, to_check, done, skipped_recent, batches_total, batches_done, requests, cost_usd, started_at, options_json)
      VALUES (?, ?, ?, ?, ?, 'running', ?, ?, 0, ?, ?, 0, 0, 0, ?, ?)`)
      .run(run.id, run.locationCode, run.locationName, run.languageCode, run.languageName, run.keywords.length,
        toCheck.length, run.keywords.length - toCheck.length, batchesTotal, run.startedAt, JSON.stringify(run.options));
    const insert = database.prepare('INSERT INTO keyword_run_items (run_id, position, keyword, batch, status) VALUES (?, ?, ?, ?, ?)');
    let sent = 0;
    run.keywords.forEach((keyword, position) => {
      if (run.recent.has(keyword)) insert.run(run.id, position, keyword, null, 'recent');
      else insert.run(run.id, position, keyword, Math.floor(sent++ / run.batchSize), 'pending');
    });
  })();
  return getKeywordRun(database, run.id)!;
}

export function getKeywordRun(database: Db, id: string): KeywordRunSummary | null {
  return (database.prepare(`SELECT ${SUMMARY} FROM keyword_runs WHERE id = ?`).get(id) as KeywordRunSummary | undefined) ?? null;
}

export function listKeywordRuns(database: Db, limit = 50): KeywordRunSummary[] {
  return database.prepare(`SELECT ${SUMMARY} FROM keyword_runs ORDER BY started_at DESC, id DESC LIMIT ?`).all(limit) as KeywordRunSummary[];
}

export function batchKeywords(database: Db, runId: string, batch: number): string[] {
  return (database.prepare('SELECT keyword FROM keyword_run_items WHERE run_id = ? AND batch = ? ORDER BY position')
    .all(runId, batch) as { keyword: string }[]).map((r) => r.keyword);
}

export function setBatchStatus(database: Db, runId: string, batch: number, status: KeywordItemStatus, from?: KeywordItemStatus[]): void {
  const where = from?.length ? ` AND status IN (${from.map(() => '?').join(', ')})` : '';
  database.prepare(`UPDATE keyword_run_items SET status = ? WHERE run_id = ? AND batch = ?${where}`).run(status, runId, batch, ...(from ?? []));
}

/** Header fields the job owns while it runs. Counts are re-read from the items. */
export function updateKeywordRun(database: Db, id: string, patch: { state?: KeywordRunState; batchesDone?: number;
  requests?: number; costUsd?: number; finishedAt?: number | null; stopReason?: string | null }): void {
  const done = (database.prepare(`SELECT COUNT(*) AS n FROM keyword_run_items WHERE run_id = ? AND status IN ('done', 'partial', 'error')`)
    .get(id) as { n: number }).n;
  database.prepare(`UPDATE keyword_runs SET done = ?, state = COALESCE(?, state), batches_done = COALESCE(?, batches_done),
    requests = COALESCE(?, requests), cost_usd = COALESCE(?, cost_usd),
    finished_at = CASE WHEN ? THEN ? ELSE finished_at END, stop_reason = CASE WHEN ? THEN ? ELSE stop_reason END
    WHERE id = ?`)
    .run(done, patch.state ?? null, patch.batchesDone ?? null, patch.requests ?? null, patch.costUsd ?? null,
      patch.finishedAt !== undefined ? 1 : 0, patch.finishedAt ?? null,
      patch.stopReason !== undefined ? 1 : 0, patch.stopReason ?? null, id);
}

/** Volume answers for one batch. Keywords Google left out are stored as checked with no volume. */
export function saveVolumeBatch(database: Db, runId: string, batch: number, scope: { locationCode: number; languageCode: string },
  keywords: string[], items: VolumeItem[], now: number): void {
  const matched = matchToRequested(keywords, items);
  database.transaction(() => {
    const upsert = database.prepare(`INSERT INTO keyword_metrics (keyword, location_code, language_code, search_volume, competition,
      competition_index, cpc, low_bid, high_bid, monthly_json, volume_checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(keyword, location_code, language_code) DO UPDATE SET search_volume = excluded.search_volume,
        competition = excluded.competition, competition_index = excluded.competition_index, cpc = excluded.cpc,
        low_bid = excluded.low_bid, high_bid = excluded.high_bid, monthly_json = excluded.monthly_json,
        volume_checked_at = excluded.volume_checked_at`);
    for (const keyword of keywords) {
      const item = matched.get(keyword);
      upsert.run(keyword, scope.locationCode, scope.languageCode, item?.searchVolume ?? null, item?.competition ?? null,
        item?.competitionIndex ?? null, item?.cpc ?? null, item?.lowBid ?? null, item?.highBid ?? null,
        item?.monthly.length ? JSON.stringify(item.monthly) : null, now);
    }
    setBatchStatus(database, runId, batch, 'volume', ['checking']);
  })();
}

/** Difficulty answers for one batch; marks its items done. */
export function saveDifficultyBatch(database: Db, runId: string, batch: number, scope: { locationCode: number; languageCode: string },
  keywords: string[], items: DifficultyItem[], now: number): void {
  const matched = matchToRequested(keywords, items);
  database.transaction(() => {
    const upsert = database.prepare(`INSERT INTO keyword_metrics (keyword, location_code, language_code, keyword_difficulty, kd_checked_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(keyword, location_code, language_code) DO UPDATE SET
        keyword_difficulty = excluded.keyword_difficulty, kd_checked_at = excluded.kd_checked_at`);
    for (const keyword of keywords) upsert.run(keyword, scope.locationCode, scope.languageCode, matched.get(keyword)?.keywordDifficulty ?? null, now);
    setBatchStatus(database, runId, batch, 'done', ['volume']);
  })();
}

/** Keywords whose volume and difficulty were both fetched at or after `since`. */
export function recentKeywords(database: Db, keywords: string[], scope: { locationCode: number; languageCode: string }, since: number): Set<string> {
  const found = new Set<string>();
  const statement = database.prepare(`SELECT keyword FROM keyword_metrics WHERE location_code = ? AND language_code = ?
    AND volume_checked_at >= ? AND kd_checked_at >= ? AND keyword IN (SELECT value FROM json_each(?))`);
  for (let i = 0; i < keywords.length; i += 5000) {
    for (const row of statement.all(scope.locationCode, scope.languageCode, since, since, JSON.stringify(keywords.slice(i, i + 5000))) as { keyword: string }[]) {
      found.add(row.keyword);
    }
  }
  return found;
}

const STOP_RESTART = 'Сервер перезапущен во время проверки; оставшиеся ключи не отправлены';

/** Runs left "running" by a previous process: never resumed, only closed honestly. */
export function recoverKeywordRuns(database: Db, active: ReadonlySet<string>, now = Date.now()): void {
  const orphans = (database.prepare("SELECT id FROM keyword_runs WHERE state = 'running'").all() as { id: string }[])
    .filter((r) => !active.has(r.id));
  if (!orphans.length) return;
  database.transaction(() => {
    for (const { id } of orphans) {
      // A request was in flight: its answer and charge are unknown.
      database.prepare("UPDATE keyword_run_items SET status = 'error' WHERE run_id = ? AND status = 'checking'").run(id);
      database.prepare("UPDATE keyword_run_items SET status = 'partial' WHERE run_id = ? AND status = 'volume'").run(id);
      database.prepare("UPDATE keyword_run_items SET status = 'skipped' WHERE run_id = ? AND status = 'pending'").run(id);
      updateKeywordRun(database, id, { state: 'interrupted', finishedAt: now, stopReason: STOP_RESTART });
    }
  })();
}

const ORDER: Record<KeywordQuery['sort'], string> = {
  volume: 'm.search_volume',
  kd: 'm.keyword_difficulty',
  competition: 'm.competition_index',
  cpc: 'm.cpc',
  checked: 'm.volume_checked_at',
  keyword: 'keyword'
};

interface RawRow {
  keyword: string; status: KeywordItemStatus | null; search_volume: number | null; keyword_difficulty: number | null;
  competition: string | null; competition_index: number | null; cpc: number | null; low_bid: number | null; high_bid: number | null;
  monthly_json: string | null; volume_checked_at: number | null; kd_checked_at: number | null;
}

function toRow(raw: RawRow): KeywordRow {
  let monthly: [string, number | null][] = [];
  if (raw.monthly_json) { try { monthly = JSON.parse(raw.monthly_json); } catch { monthly = []; } }
  return { keyword: raw.keyword, status: raw.status, searchVolume: raw.search_volume, keywordDifficulty: raw.keyword_difficulty,
    competition: raw.competition, competitionIndex: raw.competition_index, cpc: raw.cpc, lowBid: raw.low_bid, highBid: raw.high_bid,
    monthly, volumeCheckedAt: raw.volume_checked_at, kdCheckedAt: raw.kd_checked_at };
}

function scopeSql(query: KeywordQuery) {
  const values: (string | number)[] = [];
  let from: string;
  if (query.scope === 'run') {
    from = `keyword_run_items i JOIN keyword_runs r ON r.id = i.run_id
      LEFT JOIN keyword_metrics m ON m.keyword = i.keyword AND m.location_code = r.location_code AND m.language_code = r.language_code
      WHERE i.run_id = ?`;
    values.push(query.runId ?? '');
  } else {
    from = `keyword_metrics m WHERE m.location_code = ? AND m.language_code = ?`;
    values.push(query.locationCode, query.languageCode);
  }
  const keyword = query.scope === 'run' ? 'i.keyword' : 'm.keyword';
  if (query.q) { from += ` AND instr(${keyword}, ?) > 0`; values.push(query.q); }
  if (query.minVol !== null) { from += ' AND m.search_volume >= ?'; values.push(query.minVol); }
  // No difficulty means DataForSEO has no data for the keyword, not that it is hard: such keywords
  // pass "difficulty up to" (many have a large volume) unless hidden explicitly.
  if (query.hideNoKd) from += ' AND m.keyword_difficulty IS NOT NULL';
  if (query.kdMax !== null) { from += ' AND (m.keyword_difficulty <= ? OR m.keyword_difficulty IS NULL)'; values.push(query.kdMax); }
  const column = query.sort === 'keyword' ? keyword : ORDER[query.sort];
  const dir = query.dir === 'asc' ? 'ASC' : 'DESC';
  // Missing values sit at the bottom in both directions.
  const order = query.sort === 'keyword' ? `${column} ${dir}` : `(${column} IS NULL), ${column} ${dir}, ${keyword} ASC`;
  const select = `${keyword} AS keyword, ${query.scope === 'run' ? 'i.status' : 'NULL'} AS status, m.search_volume, m.keyword_difficulty,
    m.competition, m.competition_index, m.cpc, m.low_bid, m.high_bid, m.monthly_json, m.volume_checked_at, m.kd_checked_at`;
  return { from, values, order, select };
}

/** One page of the results table, filtered and sorted in SQL. */
export function queryKeywordRows(database: Db, query: KeywordQuery, pageSize = 100): { rows: KeywordRow[]; total: number; page: number; pageCount: number } {
  const { from, values, order, select } = scopeSql(query);
  const total = (database.prepare(`SELECT COUNT(*) AS n FROM ${from}`).get(...values) as { n: number }).n;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(1, query.page), pageCount);
  const rows = database.prepare(`SELECT ${select} FROM ${from} ORDER BY ${order} LIMIT ? OFFSET ?`)
    .all(...values, pageSize, (page - 1) * pageSize) as RawRow[];
  return { rows: rows.map(toRow), total, page, pageCount };
}

/** Every row of the filtered view, for the CSV export. */
export function allKeywordRows(database: Db, query: KeywordQuery): KeywordRow[] {
  const { from, values, order, select } = scopeSql(query);
  return (database.prepare(`SELECT ${select} FROM ${from} ORDER BY ${order}`).all(...values) as RawRow[]).map(toRow);
}

/** Countries and languages that already have stored keywords, for the "all keywords" switch. */
export function storedScopes(database: Db): { locationCode: number; languageCode: string; count: number }[] {
  return database.prepare(`SELECT location_code AS locationCode, language_code AS languageCode, COUNT(*) AS count
    FROM keyword_metrics GROUP BY location_code, language_code ORDER BY count DESC`).all() as { locationCode: number; languageCode: string; count: number }[];
}
