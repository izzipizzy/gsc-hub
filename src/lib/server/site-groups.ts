import type { Db } from './db';
import { hostOfSite } from './site-events';

// User-defined site groups — the only module with SQL over site_groups and
// site_group_members. Membership is keyed by host, so a site is one site whatever
// property form or Google account it comes through.

export interface SiteGroup {
  id: number;
  name: string;
  sites: number;
}

export class SiteGroupError extends Error {}

const MAX_NAME = 60;

function cleanName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim().replace(/\s+/g, ' ') : '';
  if (!name) throw new SiteGroupError('Название группы не может быть пустым');
  if (name.length > MAX_NAME) throw new SiteGroupError(`Название группы длиннее ${MAX_NAME} символов`);
  return name;
}

function isUniqueViolation(e: unknown): boolean {
  return (e as { code?: string })?.code === 'SQLITE_CONSTRAINT_UNIQUE';
}

export function listSiteGroups(db: Db): SiteGroup[] {
  return db
    .prepare(
      `SELECT g.id, g.name, COUNT(m.site_host) AS sites
         FROM site_groups g LEFT JOIN site_group_members m ON m.group_id = g.id
        GROUP BY g.id ORDER BY g.name COLLATE NOCASE`
    )
    .all() as SiteGroup[];
}

export function createSiteGroup(db: Db, rawName: unknown): SiteGroup {
  const name = cleanName(rawName);
  try {
    const r = db.prepare('INSERT INTO site_groups (name, created_at) VALUES (?, ?)').run(name, Date.now());
    return { id: Number(r.lastInsertRowid), name, sites: 0 };
  } catch (e) {
    if (isUniqueViolation(e)) throw new SiteGroupError('Группа с таким названием уже есть');
    throw e;
  }
}

export function renameSiteGroup(db: Db, id: number, rawName: unknown): boolean {
  const name = cleanName(rawName);
  try {
    return db.prepare('UPDATE site_groups SET name = ? WHERE id = ?').run(name, id).changes > 0;
  } catch (e) {
    if (isUniqueViolation(e)) throw new SiteGroupError('Группа с таким названием уже есть');
    throw e;
  }
}

export function deleteSiteGroup(db: Db, id: number): boolean {
  return db.prepare('DELETE FROM site_groups WHERE id = ?').run(id).changes > 0;
}

function groupExists(db: Db, id: number): boolean {
  return !!db.prepare('SELECT 1 FROM site_groups WHERE id = ?').get(id);
}

/** Adds the sites (any property form) to the group. False when the group does not exist. */
export function addSitesToGroup(db: Db, id: number, siteUrls: string[]): boolean {
  if (!groupExists(db, id)) return false;
  const insert = db.prepare('INSERT OR IGNORE INTO site_group_members (group_id, site_host, added_at) VALUES (?, ?, ?)');
  const now = Date.now();
  db.transaction(() => {
    for (const url of siteUrls) {
      const host = hostOfSite(url);
      if (host) insert.run(id, host, now);
    }
  })();
  return true;
}

export function removeSitesFromGroup(db: Db, id: number, siteUrls: string[]): void {
  const del = db.prepare('DELETE FROM site_group_members WHERE group_id = ? AND site_host = ?');
  db.transaction(() => {
    for (const url of siteUrls) del.run(id, hostOfSite(url));
  })();
}

/** host → ids of the groups it belongs to. */
export function groupsByHost(db: Db): Map<string, number[]> {
  const rows = db.prepare('SELECT group_id, site_host FROM site_group_members').all() as {
    group_id: number;
    site_host: string;
  }[];
  const out = new Map<string, number[]>();
  for (const r of rows) {
    const arr = out.get(r.site_host) ?? [];
    arr.push(r.group_id);
    out.set(r.site_host, arr);
  }
  return out;
}
