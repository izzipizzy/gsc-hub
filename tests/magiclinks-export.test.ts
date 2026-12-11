import { afterEach, expect, it, vi } from 'vitest';
import { openDb } from '../src/lib/server/db';
import { publishedOrderCsv } from '../src/lib/server/magiclinks-export';
import { inOrderPeriod, lastOrderWeek } from '../src/lib/utils/magiclinks-dates';
import { recordPurchases } from '../src/lib/server/magiclinks-purchases';
import { GET } from '../src/routes/magiclinks/[orderId]/placements/+server';

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it('includes both Moscow calendar boundaries and crosses year ends', () => {
  const { from, to } = lastOrderWeek(new Date('2026-12-31T21:00:00Z'));
  expect([from, to]).toEqual(['2026-12-26', '2027-01-01']);
  expect(['2026-12-25T20:59:59Z', '2026-12-25T21:00:00Z', '2027-01-01T20:59:59Z',
    '2027-01-01T21:00:00Z', null].map((date) => inOrderPeriod(date, from, to)))
    .toEqual([false, true, true, false, false]);
  expect(inOrderPeriod(null, '', '')).toBe(true);
  expect(inOrderPeriod('2026-12-25T21:00:00Z', from, '')).toBe(true);
  expect(inOrderPeriod('2026-12-25T21:00:00Z', '', to)).toBe(true);
});

it('exports completed FieldLink positions across pages, including bonus and repeated donor URLs', async () => {
  vi.stubEnv('MAGICLINKS_API_TOKEN', 'fixture');
  const db = openDb(':memory:');
  const row = { id: 'one', status: 'completed', input: { targetUrl: 'https://target.test/', anchor: '=SUM(1,2)', language: 'en' },
    result: { donor: 'https://donor.test/' } };
  const page = (rows: unknown[]) => Response.json({ order: { id: 'order', type: 'links', rows, pagination: { totalPages: 2 } } });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(page([row, { ...row, id: 'waiting', status: 'queued' }]))
    .mockResolvedValueOnce(page([row, { ...row, id: 'two', isBonus: true }])));
  try {
    const csv = await publishedOrderCsv(db, 'fieldlink', 'order');
    expect(csv.trim().split('\n')).toHaveLength(3);
    expect(csv).toContain('"\'=SUM(1,2)"');
    expect(csv).toContain(',two,completed,en,,,,true');
  } finally { db.close(); }
});

it.each(['magic369', 'saitamalinks'] as const)('uses the placement endpoint belonging to %s', async (provider) => {
  vi.stubEnv(provider === 'magic369' ? 'MAGIC369_API_TOKEN' : 'SAITAMALINKS_API_TOKEN', 'fixture');
  const db = openDb(':memory:');
  const link = provider === 'magic369';
  const item = { url: 'https://target.test/', anchor: 'query', language: 'en' };
  const article = { ...item, id: '321', page_url: 'https://donor.test/', published_url: 'https://donor.test/',
    published_at: '2026-11-30T12:00:00Z' };
  recordPurchases(db, [{ siteHost: 'target.test', targetUrl: item.url, query: item.anchor,
    quantity: 1, language: item.language, taskId: '', orderId: 'order', provider, service: link ? 'links' : 'posts' }]);
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ order_id: 'order', items: [item],
    created_at: '2026-11-30T11:00:00Z', status: 'completed' }))
    .mockResolvedValueOnce(Response.json({ [link ? 'links' : 'articles']: [article, article] }));
  vi.stubGlobal('fetch', fetcher);
  try {
    const csv = await publishedOrderCsv(db, provider, 'order');
    expect(fetcher.mock.calls[1][0]).toMatch(link ? /link-orders\/order\/links$/ : /orders\/order\/articles$/);
    expect(csv.trim().split('\n')).toHaveLength(2);
    expect(csv).toContain('2026-11-30T11:00:00Z,2026-11-30T12:00:00Z');
  } finally { db.close(); }
});

it('requires admin access before reading any provider', async () => {
  const request = { locals: { user: { role: 'manager' } } } as Parameters<typeof GET>[0];
  await expect(GET(request)).rejects.toMatchObject({ status: 403 });
});
