import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '$lib/server/db';
import { requireAdmin } from '$lib/server/guard';
import { addSitesToGroup, removeSitesFromGroup } from '$lib/server/site-groups';

async function parse(request: Request): Promise<{ group: number; sites: string[] }> {
  let b: { group?: unknown; sites?: unknown };
  try {
    b = await request.json();
  } catch {
    throw error(400, 'JSON body required');
  }
  const group = Number(b?.group);
  if (!Number.isInteger(group) || group < 1) throw error(400, 'group required');
  const sites = Array.isArray(b?.sites) ? b.sites.filter((s): s is string => typeof s === 'string' && s.length > 0 && s.length < 500) : [];
  if (!sites.length || sites.length > 5000) throw error(400, 'sites required');
  return { group, sites };
}

export const POST: RequestHandler = async ({ request, locals }) => {
  requireAdmin(locals);
  const { group, sites } = await parse(request);
  if (!addSitesToGroup(db(), group, sites)) throw error(404, 'group not found');
  return json({ ok: true });
};

export const DELETE: RequestHandler = async ({ request, locals }) => {
  requireAdmin(locals);
  const { group, sites } = await parse(request);
  removeSitesFromGroup(db(), group, sites);
  return json({ ok: true });
};
