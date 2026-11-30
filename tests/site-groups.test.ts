import { beforeEach, afterEach, it, expect } from 'vitest';
import { openDb, type Db } from '../src/lib/server/db';
import {
  addSitesToGroup,
  createSiteGroup,
  deleteSiteGroup,
  groupsByHost,
  listSiteGroups,
  removeSitesFromGroup,
  renameSiteGroup,
  SiteGroupError
} from '../src/lib/server/site-groups';
import { accountOptions, parseSiteFilter, siteFilterContext } from '../src/lib/server/site-filters';

let db: Db;
beforeEach(() => { db = openDb(':memory:'); });
afterEach(() => { db.close(); });

it('creates, renames and deletes groups; names are trimmed and unique case-insensitively', () => {
  const g = createSiteGroup(db, '  Casino   EU ');
  expect(g.name).toBe('Casino EU');
  expect(() => createSiteGroup(db, 'casino eu')).toThrow(SiteGroupError);
  expect(() => createSiteGroup(db, '   ')).toThrow(SiteGroupError);
  expect(() => createSiteGroup(db, 'x'.repeat(61))).toThrow(SiteGroupError);
  const other = createSiteGroup(db, 'Betting');
  expect(() => renameSiteGroup(db, other.id, 'CASINO EU')).toThrow(SiteGroupError);
  expect(renameSiteGroup(db, other.id, 'Sports')).toBe(true);
  expect(renameSiteGroup(db, 999, 'Nope')).toBe(false);
  expect(listSiteGroups(db).map((x) => x.name)).toEqual(['Casino EU', 'Sports']);
  expect(deleteSiteGroup(db, g.id)).toBe(true);
  expect(listSiteGroups(db).map((x) => x.name)).toEqual(['Sports']);
});

it('keys membership by host, so property forms of one site collapse, and deleting a group drops its members', () => {
  const g = createSiteGroup(db, 'ES');
  expect(addSitesToGroup(db, g.id, ['sc-domain:example.es', 'https://www.example.es/', 'https://other.es/'])).toBe(true);
  expect(listSiteGroups(db)[0].sites).toBe(2);
  expect(groupsByHost(db).get('example.es')).toEqual([g.id]);
  removeSitesFromGroup(db, g.id, ['https://example.es/']);
  expect(groupsByHost(db).has('example.es')).toBe(false);
  expect(addSitesToGroup(db, 999, ['https://x.com/'])).toBe(false);
  deleteSiteGroup(db, g.id);
  expect(groupsByHost(db).size).toBe(0);
});

it('lets a site sit in several groups', () => {
  const a = createSiteGroup(db, 'A'), b = createSiteGroup(db, 'B');
  addSitesToGroup(db, a.id, ['https://x.com/']);
  addSitesToGroup(db, b.id, ['sc-domain:x.com']);
  expect(groupsByHost(db).get('x.com')?.sort()).toEqual([a.id, b.id].sort());
});

it('filters sites by account and group from the URL; an unknown group filters nothing', () => {
  const g = createSiteGroup(db, 'Mine');
  addSitesToGroup(db, g.id, ['sc-domain:a.com']);
  const sites = [
    { accountId: 'acc1', siteUrl: 'https://www.a.com/' },
    { accountId: 'acc2', siteUrl: 'sc-domain:a.com' },
    { accountId: 'acc1', siteUrl: 'https://b.com/' }
  ];
  const pick = (qs: string) => sites.filter(siteFilterContext(db, new URL(`http://x/d?${qs}`)).matches);
  expect(pick('')).toHaveLength(3);
  expect(pick('account=acc1')).toEqual([sites[0], sites[2]]);
  expect(pick(`group=${g.id}`)).toEqual([sites[0], sites[1]]);
  expect(pick(`group=${g.id}&account=acc2`)).toEqual([sites[1]]);
  expect(pick('group=12345')).toHaveLength(3);
  expect(parseSiteFilter(new URL('http://x/?group=abc&account=')).group).toBeNull();
  expect(parseSiteFilter(new URL('http://x/?group=abc&account=')).account).toBeNull();
});

it('lists accounts that have sites, most sites first', () => {
  const opts = accountOptions([
    { accountId: 'a', accountEmail: 'a@x', accountLabel: null, siteUrl: '1' },
    { accountId: 'b', accountEmail: 'b@x', accountLabel: 'Work', siteUrl: '2' },
    { accountId: 'b', accountEmail: 'b@x', accountLabel: 'Work', siteUrl: '3' }
  ]);
  expect(opts).toEqual([{ id: 'b', label: 'Work', sites: 2 }, { id: 'a', label: 'a@x', sites: 1 }]);
});
