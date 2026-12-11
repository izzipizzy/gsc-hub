import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireAdmin } from '$lib/server/guard';
import { db } from '$lib/server/db';
import { isMagicProviderId } from '$lib/server/magiclinks-providers';
import { publishedOrderCsv } from '$lib/server/magiclinks-export';

export const GET: RequestHandler = async ({ locals, params, url }) => {
  requireAdmin(locals);
  const provider = url.searchParams.get('provider');
  if (!provider || !isMagicProviderId(provider)) error(400, 'Unknown provider');
  try {
    const csv = await publishedOrderCsv(db(), provider, params.orderId);
    return new Response(csv, { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'private, no-store' } });
  } catch {
    error(502, 'Could not load placements');
  }
};
