import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '$lib/server/db';
import { requireAdmin } from '$lib/server/guard';
import {
  createSiteGroup,
  deleteSiteGroup,
  listSiteGroups,
  renameSiteGroup,
  SiteGroupError
} from '$lib/server/site-groups';

async function body(request: Request): Promise<Record<string, unknown>> {
  try {
    const b = await request.json();
    return b && typeof b === 'object' ? (b as Record<string, unknown>) : {};
  } catch {
    throw error(400, 'JSON body required');
  }
}

function groupId(raw: unknown): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id < 1) throw error(400, 'id required');
  return id;
}

function guarded<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof SiteGroupError) throw error(400, e.message);
    throw e;
  }
}

export const GET: RequestHandler = async ({ locals }) => {
  requireAdmin(locals);
  return json({ groups: listSiteGroups(db()) });
};

export const POST: RequestHandler = async ({ request, locals }) => {
  requireAdmin(locals);
  const { name } = await body(request);
  return json({ group: guarded(() => createSiteGroup(db(), name)) }, { status: 201 });
};

export const PATCH: RequestHandler = async ({ request, locals }) => {
  requireAdmin(locals);
  const b = await body(request);
  const id = groupId(b.id);
  if (!guarded(() => renameSiteGroup(db(), id, b.name))) throw error(404, 'group not found');
  return json({ ok: true });
};

export const DELETE: RequestHandler = async ({ request, locals }) => {
  requireAdmin(locals);
  const id = groupId((await body(request)).id);
  if (!deleteSiteGroup(db(), id)) throw error(404, 'group not found');
  return json({ ok: true });
};
