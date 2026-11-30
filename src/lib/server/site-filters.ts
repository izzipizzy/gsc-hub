import type { Db } from './db';
import { groupsByHost, listSiteGroups, type SiteGroup } from './site-groups';
import { hostOfSite } from './site-events';

// Account and group filters shared by /dashboard and /properties. Both run on the
// server, like the search: the portfolio is paged, so the browser never holds it.
// URL: ?account=<google account id>&group=<group id>.

export interface SiteFilter {
  account: string | null;
  group: number | null;
}

export interface AccountOption {
  id: string;
  label: string;
  sites: number;
}

export function parseSiteFilter(url: URL): SiteFilter {
  const account = url.searchParams.get('account')?.trim() || null;
  const g = Number(url.searchParams.get('group'));
  return { account, group: Number.isInteger(g) && g > 0 ? g : null };
}

interface SiteLike {
  accountId: string;
  accountEmail: string;
  accountLabel?: string | null;
  siteUrl: string;
}

/** Accounts that have sites in the portfolio, by site count. */
export function accountOptions(sites: SiteLike[]): AccountOption[] {
  const map = new Map<string, AccountOption>();
  for (const s of sites) {
    const a = map.get(s.accountId) ?? { id: s.accountId, label: s.accountLabel || s.accountEmail, sites: 0 };
    a.sites++;
    map.set(s.accountId, a);
  }
  return [...map.values()].sort((x, y) => y.sites - x.sites || x.label.localeCompare(y.label));
}

export interface SiteFilterContext {
  filter: SiteFilter;
  groups: SiteGroup[];
  /** host → group ids, for the per-site group menus. */
  byHost: Map<string, number[]>;
  groupsOf(siteUrl: string): number[];
  matches(site: { accountId: string; siteUrl: string }): boolean;
}

export function siteFilterContext(db: Db, url: URL): SiteFilterContext {
  const parsed = parseSiteFilter(url);
  const groups = listSiteGroups(db);
  const byHost = groupsByHost(db);
  // A deleted group in an old link filters nothing rather than emptying the page.
  const filter: SiteFilter = { ...parsed, group: groups.some((g) => g.id === parsed.group) ? parsed.group : null };
  const groupsOf = (siteUrl: string) => byHost.get(hostOfSite(siteUrl)) ?? [];
  return {
    filter,
    groups,
    byHost,
    groupsOf,
    matches: (site) =>
      (!filter.account || site.accountId === filter.account) &&
      (filter.group === null || groupsOf(site.siteUrl).includes(filter.group))
  };
}
