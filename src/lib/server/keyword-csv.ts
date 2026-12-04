// CSV of the keywords table as filtered on the page: every metric column, then
// one column per month of search volume (YYYY-MM, oldest first).
import { csvHeader, csvLine } from './csv';
import type { KeywordRow } from '$lib/utils/keywords';

const BASE = ['keyword', 'search_volume', 'keyword_difficulty', 'competition', 'competition_index', 'cpc',
  'low_top_of_page_bid', 'high_top_of_page_bid', 'volume_checked_at', 'kd_checked_at'];

const num = (n: number | null) => (n === null ? '' : String(n));
const day = (ts: number | null) => (ts === null ? '' : new Date(ts).toISOString().slice(0, 10));

/** UTF-8 with a BOM so Excel opens Cyrillic and curly quotes correctly. */
export function keywordsCsv(rows: KeywordRow[]): string {
  const months = [...new Set(rows.flatMap((r) => r.monthly.map(([month]) => month)))].sort();
  let out = '﻿' + csvHeader([...BASE, ...months]);
  for (const row of rows) {
    const byMonth = new Map(row.monthly);
    out += csvLine([row.keyword, num(row.searchVolume), num(row.keywordDifficulty), row.competition ?? '',
      num(row.competitionIndex), num(row.cpc), num(row.lowBid), num(row.highBid), day(row.volumeCheckedAt), day(row.kdCheckedAt),
      ...months.map((m) => num(byMonth.get(m) ?? null))]);
  }
  return out;
}
