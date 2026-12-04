import { error, json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '$lib/server/db';
import { requireAdmin } from '$lib/server/guard';
import { keywordJobs } from '$lib/server/keyword-jobs';

/** 20,000 keywords of 80 characters at up to 3 UTF-8 bytes each, plus JSON quoting. */
const KEYWORD_BODY_LIMIT = 5 * 1024 * 1024;
const NO_STORE = { 'cache-control': 'no-store' };

async function readJson(request: Request): Promise<Record<string, unknown>> {
  if (Number(request.headers.get('content-length')) > KEYWORD_BODY_LIMIT) throw error(413, 'Слишком большой запрос');
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = []; let bytes = 0;
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read(); if (done) break;
        bytes += value.length;
        if (bytes > KEYWORD_BODY_LIMIT) throw error(413, 'Слишком большой запрос');
        chunks.push(value);
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  }
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw error(400, 'Некорректный JSON'); }
  if (!body || Array.isArray(body) || typeof body !== 'object') throw error(400, 'Некорректный запрос');
  return body as Record<string, unknown>;
}

export const GET: RequestHandler = async ({ locals, url }) => {
  requireAdmin(locals);
  const action = url.searchParams.get('action');
  if (action === 'countries') return json(await keywordJobs.countries(db()), { headers: NO_STORE });
  if (action === 'run') {
    const run = keywordJobs.get(db(), url.searchParams.get('id') ?? '');
    if (!run) throw error(404, 'Запуск не найден');
    return json({ run }, { headers: NO_STORE });
  }
  throw error(400, 'Неизвестное действие');
};

export const POST: RequestHandler = async ({ locals, request }) => {
  requireAdmin(locals);
  const body = await readJson(request);
  const input = { keywords: body.keywords, locationCode: body.locationCode, languageCode: body.languageCode, skipRecentDays: body.skipRecentDays ?? null };
  if (body.action === 'preview') {
    try {
      const plan = keywordJobs.plan(db(), input);
      return json({ total: plan.keywords.length, recent: plan.recent.size, toCheck: plan.toCheck, batches: plan.batches, requests: plan.requests }, { headers: NO_STORE });
    } catch (e) { throw error(400, (e as Error).message); }
  }
  if (body.action === 'start') {
    try { return json({ run: keywordJobs.start(db(), { ...input, confirmed: body.confirmed, expectedToCheck: body.expectedToCheck }) }, { headers: NO_STORE }); }
    catch (e) { throw error(400, (e as Error).message); }
  }
  if (body.action === 'cancel' && typeof body.id === 'string') {
    const run = keywordJobs.cancel(db(), body.id);
    if (!run) throw error(404, 'Запуск не найден');
    return json({ run }, { headers: NO_STORE });
  }
  throw error(400, 'Неизвестное действие');
};
