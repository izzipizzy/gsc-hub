// Keyword lists for DataForSEO search volume and difficulty. Pure functions,
// shared by the page (instant preview) and the server (which re-validates
// everything it is sent).

/** Google Ads limits per keyword, from the DataForSEO search volume contract. */
export const KEYWORD_MAX_CHARS = 80;
export const KEYWORD_MAX_WORDS = 10;
/** Keywords per paid request on both endpoints. */
export const KEYWORD_BATCH = 1000;
/** Unique valid keywords accepted in one run. */
export const KEYWORD_RUN_CAP = 20_000;
/** Default window for "already checked recently". */
export const KEYWORD_RECENT_DAYS = 30;

export type KeywordDropReason = 'empty' | 'too_long' | 'too_many_words';
export interface DroppedKeyword { line: string; reason: KeywordDropReason }
export interface PreparedKeywords {
  /** Non-empty input lines. */
  lines: number;
  /** Unique keywords that pass the limits, in input order. */
  keywords: string[];
  /** Lines that normalised to an already listed keyword. */
  duplicates: number;
  dropped: DroppedKeyword[];
}

export const KEYWORD_DROP_REASONS: Record<KeywordDropReason, string> = {
  empty: 'Нет букв или цифр',
  too_long: 'Длиннее 80 символов',
  too_many_words: 'Больше 10 слов'
};

// Everything Google Ads accepts in a keyword is kept; the rest becomes a space.
const REJECTED = /[^\p{L}\p{M}\p{N}' .&-]/gu;
const QUOTES = /[‘’‚‛′`´ʻʼ]/g;
// A token made only of punctuation carries no meaning on its own ("joker - fruits").
const PUNCT_ONLY = /^['.-]+$/;

/** One keyword as Google Ads will accept it; '' when nothing usable remains. */
export function normalizeKeyword(raw: string): string {
  const text = raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(/×/g, 'x')
    .replace(QUOTES, "'")
    // A thousands separator is part of the number: "10,000 wonders" is searched as 10000.
    .replace(/(\d),(?=\d{3}(?!\d))/g, '$1')
    .replace(REJECTED, ' ');
  return text.split(' ').filter((word) => word && !PUNCT_ONLY.test(word)).join(' ');
}

/** Why a normalised keyword cannot be sent, or null when it can. */
export function keywordProblem(keyword: string): KeywordDropReason | null {
  if (!keyword || !/[\p{L}\p{N}]/u.test(keyword)) return 'empty';
  if ([...keyword].length > KEYWORD_MAX_CHARS) return 'too_long';
  if (keyword.split(' ').length > KEYWORD_MAX_WORDS) return 'too_many_words';
  return null;
}

/** Normalise, drop what Google Ads would reject and dedupe, keeping input order. */
export function prepareKeywords(lines: string[]): PreparedKeywords {
  const seen = new Set<string>();
  const keywords: string[] = [], dropped: DroppedKeyword[] = [];
  let count = 0, duplicates = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    count++;
    const keyword = normalizeKeyword(line);
    const problem = keywordProblem(keyword);
    if (problem) { dropped.push({ line: line.trim(), reason: problem }); continue; }
    if (seen.has(keyword)) { duplicates++; continue; }
    seen.add(keyword); keywords.push(keyword);
  }
  return { lines: count, keywords, duplicates, dropped };
}

/** True when the server can take the keyword exactly as sent. */
export function isNormalizedKeyword(value: unknown): value is string {
  return typeof value === 'string' && normalizeKeyword(value) === value && keywordProblem(value) === null;
}

function splitCsvRecord(line: string, delimiter: string): string[] {
  const fields: string[] = [];
  let field = '', quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"' && field.trim() === '') { quoted = true; field = ''; }
    else if (ch === delimiter) { fields.push(field); field = ''; }
    else field += ch;
  }
  fields.push(field);
  return fields;
}

/**
 * CSV records, keeping line breaks that sit inside quoted fields. A quote opens a
 * quoted field only at the start of a field, so a bare inch mark (12" pizza) stays
 * text; a quote that never closes falls back to one record per line.
 */
function csvRecords(text: string): string[] {
  const records: string[] = [];
  let current = '', quoted = false, fieldStart = true, recordStart = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { current += '""'; i++; continue; }
      if (ch === '"') quoted = false;
      current += ch;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      records.push(current); current = ''; fieldStart = true; recordStart = i + 1;
      continue;
    }
    if (ch === '"' && fieldStart) quoted = true;
    current += ch;
    fieldStart = ch === ',' || ch === ';' || ch === '\t' || (fieldStart && ch === ' ' && !quoted);
  }
  if (quoted) return [...records, ...text.slice(recordStart).split(/\r\n|\n|\r/)];
  if (current) records.push(current);
  return records;
}

/**
 * Text of an uploaded keyword file, or null when it is not UTF-8. Excel's plain
 * "CSV" is saved in a local code page (Windows-1250, 1251): decoding it as UTF-8
 * would quietly turn letters like ł or ж into other keywords that then get paid for.
 */
export function decodeKeywordFile(bytes: ArrayBuffer | Uint8Array): string | null {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return null; }
}

const HEADER = /^(keywords?|key ?phrases?|query|queries|ключ(и|евые слова|евое слово)?|запросы?|фразы?)$/i;

/**
 * Keyword lines from an uploaded file. A .txt file is one keyword per line. A
 * .csv file takes the first column (comma, semicolon or tab separated, quotes
 * honoured), skipping a header cell such as "keyword".
 */
export function keywordLinesFromFile(name: string, text: string): string[] {
  const body = text.replace(/^﻿/, '');
  if (!/\.csv$/i.test(name)) return body.split(/\r\n|\n|\r/);
  const records = csvRecords(body).filter((r) => r.trim());
  if (!records.length) return [];
  const sample = records[0].replace(/"[^"]*"/g, '');
  const delimiter = [';', '\t', ','].map((d) => [d, sample.split(d).length - 1] as const)
    .sort((a, b) => b[1] - a[1])[0];
  const column = records.map((r) => (delimiter[1] > 0 ? splitCsvRecord(r, delimiter[0])[0] : r).trim());
  if (column.length && HEADER.test(column[0])) column.shift();
  return column;
}

export type KeywordRunState = 'running' | 'completed' | 'partial' | 'failed' | 'cancelled' | 'interrupted';
export type KeywordItemStatus = 'pending' | 'checking' | 'volume' | 'done' | 'partial' | 'recent' | 'error' | 'skipped';

export interface KeywordRunSummary {
  id: string;
  locationCode: number;
  locationName: string;
  languageCode: string;
  languageName: string;
  state: KeywordRunState;
  /** Unique keywords in the run, including those skipped as recent. */
  total: number;
  /** Keywords sent to the provider. */
  toCheck: number;
  /** Keywords with a final answer (done, partial, error). */
  done: number;
  skippedRecent: number;
  batchesTotal: number;
  batchesDone: number;
  requests: number;
  costUsd: number;
  startedAt: number;
  finishedAt: number | null;
  stopReason: string | null;
  /** Wait before the next paid request is sent (ms epoch), while running. */
  nextRequestAt?: number | null;
  /** Transient error being retried, while running. */
  retrying?: string | null;
}

export interface KeywordCountry {
  code: number;
  name: string;
  iso: string;
  languages: { code: string; name: string }[];
}

export interface KeywordRow {
  keyword: string;
  status: KeywordItemStatus | null;
  searchVolume: number | null;
  keywordDifficulty: number | null;
  competition: string | null;
  competitionIndex: number | null;
  cpc: number | null;
  lowBid: number | null;
  highBid: number | null;
  /** [YYYY-MM, volume] oldest first. */
  monthly: [string, number | null][];
  volumeCheckedAt: number | null;
  kdCheckedAt: number | null;
}

export const KEYWORD_SORTS = ['volume', 'kd', 'competition', 'cpc', 'checked', 'keyword'] as const;
export type KeywordSort = (typeof KEYWORD_SORTS)[number];

export interface KeywordQuery {
  scope: 'run' | 'all';
  runId: string | null;
  locationCode: number;
  languageCode: string;
  q: string;
  minVol: number | null;
  kdMax: number | null;
  /** Hide keywords DataForSEO has no difficulty for; by default they pass the difficulty filter. */
  hideNoKd: boolean;
  sort: KeywordSort;
  dir: 'asc' | 'desc';
  page: number;
}

function intParam(raw: string | null, min: number, max: number): number | null {
  if (raw === null || raw.trim() === '') return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

/** Table state from the URL; anything malformed falls back to the default. */
export function parseKeywordQuery(params: URLSearchParams, fallback: { locationCode: number; languageCode: string }): KeywordQuery {
  const sort = KEYWORD_SORTS.find((s) => s === params.get('sort')) ?? 'volume';
  const dirRaw = params.get('dir');
  const dir = dirRaw === 'asc' || dirRaw === 'desc' ? dirRaw : sort === 'keyword' ? 'asc' : 'desc';
  const runId = params.get('run');
  const lang = params.get('lang');
  return {
    scope: runId ? 'run' : 'all',
    runId: runId && runId.length <= 64 ? runId : null,
    locationCode: intParam(params.get('loc'), 1, 99_999_999) ?? fallback.locationCode,
    languageCode: lang && /^[a-z]{2,3}(-[a-z0-9]{2,8})?$/i.test(lang) ? lang : fallback.languageCode,
    q: normalizeKeyword((params.get('q') ?? '').slice(0, 200)),
    minVol: intParam(params.get('minVol'), 0, 1_000_000_000),
    kdMax: intParam(params.get('kdMax'), 0, 100),
    hideNoKd: params.get('hideNoKd') === '1',
    sort,
    dir,
    page: intParam(params.get('page'), 1, 1_000_000) ?? 1
  };
}
