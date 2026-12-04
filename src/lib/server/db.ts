import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type Db = Database.Database;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS google_accounts (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL,
  label         TEXT,
  access_token  TEXT NOT NULL,
  refresh_token TEXT NOT NULL,
  expires_at    INTEGER NOT NULL,
  scope         TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'active',
  last_error    TEXT,
  added_at      INTEGER NOT NULL,
  owner_id      TEXT
);

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);

-- Interface language and theme per user (ui-prefs.ts). No FK: the local
-- admin of a passwordless install has no users row but keeps its choice.
CREATE TABLE IF NOT EXISTS user_prefs (
  user_id    TEXT PRIMARY KEY,
  locale     TEXT,
  theme      TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS url_inspection_cache (
  account_id   TEXT NOT NULL,
  site_url     TEXT NOT NULL,
  urls_hash    TEXT NOT NULL,
  fetched_at   INTEGER NOT NULL,
  payload      TEXT NOT NULL,
  PRIMARY KEY (account_id, site_url, urls_hash)
);

CREATE TABLE IF NOT EXISTS query_filters (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  pattern   TEXT NOT NULL UNIQUE,
  added_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS site_url_exclusions (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  site_host TEXT NOT NULL,
  pattern   TEXT NOT NULL,
  kind      TEXT NOT NULL CHECK (kind IN ('exact', 'mask', 'not_contains')),
  UNIQUE (site_host, pattern, kind)
);

CREATE TABLE IF NOT EXISTS site_view_settings (
  site_host TEXT PRIMARY KEY,
  settings  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS backlink_placements (
  provider TEXT NOT NULL,
  order_id TEXT NOT NULL,
  placement_id TEXT NOT NULL,
  source_url TEXT NOT NULL,
  target_url TEXT NOT NULL,
  expected_anchor TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  result TEXT,
  checked_at INTEGER,
  next_check_at INTEGER NOT NULL DEFAULT 0,
  missing_count INTEGER NOT NULL DEFAULT 0,
  last_job_id INTEGER,
  PRIMARY KEY (provider, order_id, placement_id)
);
CREATE INDEX IF NOT EXISTS idx_backlink_due ON backlink_placements (active, next_check_at);
CREATE TABLE IF NOT EXISTS backlink_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  order_id TEXT NOT NULL,
  placement_id TEXT NOT NULL,
  checked_at INTEGER NOT NULL,
  result TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_backlink_history ON backlink_history (provider, order_id, placement_id, id);
CREATE TABLE IF NOT EXISTS backlink_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT,
  order_id TEXT,
  placement_id TEXT,
  automatic INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'queued',
  created_at INTEGER NOT NULL,
  finished_at INTEGER,
  lease_until INTEGER,
  total INTEGER NOT NULL DEFAULT 0,
  checked INTEGER NOT NULL DEFAULT 0,
  errors TEXT NOT NULL DEFAULT '[]'
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_backlink_one_job ON backlink_jobs ((1)) WHERE status IN ('queued', 'running');

CREATE TABLE IF NOT EXISTS backlink_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER UNIQUE,
  captured_at INTEGER NOT NULL,
  payload TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS magiclinks_read_cache (
  cache_key TEXT PRIMARY KEY,
  payload TEXT,
  fetched_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  retry_after INTEGER NOT NULL DEFAULT 0,
  error TEXT
);

CREATE TABLE IF NOT EXISTS indexnow_keys (
  host      TEXT PRIMARY KEY,
  key       TEXT NOT NULL,
  added_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS hidden_sites (
  account_id TEXT NOT NULL,
  site_url   TEXT NOT NULL,
  added_at   INTEGER NOT NULL,
  PRIMARY KEY (account_id, site_url)
);

CREATE TABLE IF NOT EXISTS site_dates (
  host       TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  source     TEXT,
  synced_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS site_branded_keywords (
  site_url   TEXT PRIMARY KEY,
  terms      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Пользовательские группы сайтов. Членство по хосту (как site_events): sc-domain:x.com,
-- https://x.com/ и https://www.x.com/ — один сайт, в любом аккаунте. Сайт может быть
-- в нескольких группах.
CREATE TABLE IF NOT EXISTS site_groups (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL UNIQUE COLLATE NOCASE,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS site_group_members (
  group_id  INTEGER NOT NULL REFERENCES site_groups(id) ON DELETE CASCADE,
  site_host TEXT NOT NULL,
  added_at  INTEGER NOT NULL,
  PRIMARY KEY (group_id, site_host)
);

CREATE TABLE IF NOT EXISTS site_health (
  site_url   TEXT PRIMARY KEY,
  data       TEXT NOT NULL,
  checked_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS indexing_requests (
  id TEXT PRIMARY KEY,
  site TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  queue TEXT NOT NULL,
  urls TEXT NOT NULL,
  price REAL NOT NULL,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'quoted',
  result TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS indexing_requests_site ON indexing_requests(site, created_at);

CREATE TABLE IF NOT EXISTS index_check_runs (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  site TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('xmlriver', 'dataforseo')),
  engine TEXT NOT NULL CHECK (engine = 'google'),
  state TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  total_urls INTEGER NOT NULL,
  checked_urls INTEGER NOT NULL,
  found_count INTEGER,
  error_count INTEGER NOT NULL,
  skipped_count INTEGER NOT NULL,
  batch_id TEXT,
  batch_position INTEGER,
  options_json TEXT,
  stop_reason TEXT
);
CREATE TABLE IF NOT EXISTS index_check_results (
  run_id TEXT NOT NULL REFERENCES index_check_runs(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  url TEXT NOT NULL,
  status TEXT NOT NULL,
  checked_at INTEGER,
  matched_url TEXT,
  error_code TEXT,
  message TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,
  attempt_started_at INTEGER,
  PRIMARY KEY (run_id, position)
);
CREATE INDEX IF NOT EXISTS idx_index_check_site_date
  ON index_check_runs (site, account_id, started_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_index_check_date
  ON index_check_runs (started_at DESC, id DESC);

-- Keyword metrics from DataForSEO (keyword-store.ts). A run is one pasted list;
-- its items keep the input order. keyword_metrics holds the latest answer per
-- keyword, country and language, so a keyword checked recently is not paid twice.
CREATE TABLE IF NOT EXISTS keyword_runs (
  id             TEXT PRIMARY KEY,
  location_code  INTEGER NOT NULL,
  location_name  TEXT NOT NULL,
  language_code  TEXT NOT NULL,
  language_name  TEXT NOT NULL,
  state          TEXT NOT NULL,
  total          INTEGER NOT NULL,
  to_check       INTEGER NOT NULL,
  done           INTEGER NOT NULL DEFAULT 0,
  skipped_recent INTEGER NOT NULL DEFAULT 0,
  batches_total  INTEGER NOT NULL,
  batches_done   INTEGER NOT NULL DEFAULT 0,
  requests       INTEGER NOT NULL DEFAULT 0,
  cost_usd       REAL NOT NULL DEFAULT 0,
  started_at     INTEGER NOT NULL,
  finished_at    INTEGER,
  stop_reason    TEXT,
  options_json   TEXT
);
CREATE INDEX IF NOT EXISTS idx_keyword_runs_date ON keyword_runs (started_at DESC, id DESC);
CREATE TABLE IF NOT EXISTS keyword_run_items (
  run_id   TEXT NOT NULL REFERENCES keyword_runs(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  keyword  TEXT NOT NULL,
  batch    INTEGER,
  status   TEXT NOT NULL,
  PRIMARY KEY (run_id, position)
);
CREATE INDEX IF NOT EXISTS idx_keyword_run_items_batch ON keyword_run_items (run_id, batch);
CREATE TABLE IF NOT EXISTS keyword_metrics (
  keyword            TEXT NOT NULL,
  location_code      INTEGER NOT NULL,
  language_code      TEXT NOT NULL,
  search_volume      INTEGER,
  competition        TEXT,
  competition_index  INTEGER,
  cpc                REAL,
  low_bid            REAL,
  high_bid           REAL,
  monthly_json       TEXT,
  keyword_difficulty INTEGER,
  volume_checked_at  INTEGER,
  kd_checked_at      INTEGER,
  PRIMARY KEY (keyword, location_code, language_code)
);
CREATE INDEX IF NOT EXISTS idx_keyword_metrics_scope ON keyword_metrics (location_code, language_code);
-- DataForSEO Labs countries and languages, refreshed every 30 days.
CREATE TABLE IF NOT EXISTS keyword_locations_cache (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  fetched_at INTEGER NOT NULL,
  countries  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_config (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS site_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  site_host  TEXT NOT NULL,
  date       TEXT NOT NULL,
  type       TEXT NOT NULL DEFAULT 'merge',
  note       TEXT NOT NULL DEFAULT '',
  added_at   INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_site_events_unique
  ON site_events (site_host, date, type, note);

-- Покупки ссылок MagicLinks: что уже куплено на пару «запрос + URL».
-- Сами задания и их статусы живут в сервисе и читаются живьём; здесь только
-- след покупки, чтобы таблицы striking знали, куда уже вкладывались.
CREATE TABLE IF NOT EXISTS magiclinks_purchases (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  site_host   TEXT NOT NULL,
  target_url  TEXT NOT NULL,
  query       TEXT NOT NULL,
  language    TEXT NOT NULL,
  quantity    INTEGER NOT NULL,
  task_id     TEXT NOT NULL,
  order_id    TEXT NOT NULL,
  provider    TEXT NOT NULL DEFAULT 'fieldlink',
  created_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_magiclinks_purchases_pair
  ON magiclinks_purchases (target_url, query);
CREATE INDEX IF NOT EXISTS idx_magiclinks_purchases_site
  ON magiclinks_purchases (site_host);

-- API-ключи для агентов и скриптов. Сам ключ показывается один раз при создании;
-- хранится только sha256 — утёкшая база не даёт войти в API.
CREATE TABLE IF NOT EXISTS api_keys (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT NOT NULL,
  prefix       TEXT NOT NULL,
  hash         TEXT NOT NULL UNIQUE,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at   INTEGER
);
`;

export function openDb(path: string): Db {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  // Seed the default 'site:' filter only when query_filters is first created, so
  // a user who deletes it doesn't get it back on the next restart.
  const filtersExisted = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='query_filters'")
    .get();
  db.exec(SCHEMA);
  for (const [table, additions] of [
    ['index_check_runs', [['options_json', 'TEXT'], ['stop_reason', 'TEXT'], ['batch_id', 'TEXT'], ['batch_position', 'INTEGER']]],
    ['index_check_results', [['attempts', 'INTEGER NOT NULL DEFAULT 0'], ['next_attempt_at', 'INTEGER'], ['attempt_started_at', 'INTEGER']]]
  ] as const) {
    const existing = new Set((db.prepare(`PRAGMA table_info('${table}')`).all() as { name: string }[]).map((c) => c.name));
    for (const [name, definition] of additions) if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_index_check_batch ON index_check_runs(batch_id, batch_position)');
  const cols = db.prepare("PRAGMA table_info('google_accounts')").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === 'owner_id')) {
    db.exec('ALTER TABLE google_accounts ADD COLUMN owner_id TEXT');
  }

  // Область ключа: JSON-массив siteUrl. Пусто — все сайты, поэтому ключи,
  // выданные до появления колонки, продолжают работать как раньше.
  const keyCols = db.prepare("PRAGMA table_info('api_keys')").all() as Array<{ name: string }>;
  if (!keyCols.some((c) => c.name === 'sites')) {
    db.exec('ALTER TABLE api_keys ADD COLUMN sites TEXT');
  }
  // Одна связка одного заказа — одна строка истории. Без этого два импорта,
  // запущенные одновременно (страница и кнопка), успевают оба пройти проверку
  // «заказ уже записан» и удваивают количество.
  db.exec(
    `DELETE FROM magiclinks_purchases
      WHERE id NOT IN (
        SELECT MIN(id) FROM magiclinks_purchases GROUP BY order_id, target_url, query
      )`
  );
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_magiclinks_purchases_unique
       ON magiclinks_purchases (order_id, target_url, query)`
  );
  // Провайдер покупки: до появления второго провайдера все заказы были FieldLink.
  const purCols = db.prepare("PRAGMA table_info('magiclinks_purchases')").all() as Array<{
    name: string;
  }>;
  if (!purCols.some((c) => c.name === 'provider')) {
    db.exec("ALTER TABLE magiclinks_purchases ADD COLUMN provider TEXT NOT NULL DEFAULT 'fieldlink'");
  }

  if (!filtersExisted) {
    db.prepare('INSERT INTO query_filters (pattern, added_at) VALUES (?, ?)').run('site:', Date.now());
  }

  const purchaseCols = db.prepare("PRAGMA table_info('magiclinks_purchases')").all() as { name: string }[];
  if (!purchaseCols.some((c) => c.name === 'service')) {
    db.exec("ALTER TABLE magiclinks_purchases ADD COLUMN service TEXT NOT NULL DEFAULT 'posts'");
  }
  return db;
}

let _instance: Db | null = null;
export function db(): Db {
  if (!_instance) {
    const path = process.env.DB_PATH ?? './data/gsc-hub.db';
    _instance = openDb(path);
  }
  return _instance;
}
