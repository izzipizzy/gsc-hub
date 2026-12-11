import type { Db } from './db';
import { csvHeader, csvLine } from './csv';
import { magicLinksClient } from './magiclinks';
import { magic369Client } from './magic369';
import { saitamaClient } from './saitamalinks';
import { MAGIC_PROVIDERS, type MagicProviderId } from './magiclinks-providers';
import { orderService } from './magiclinks-purchases';

const header = csvHeader(['URL донора', 'Целевой URL', 'Анкор', 'Провайдер', 'Тип размещения',
  'ID заказа', 'ID размещения', 'Статус', 'Язык', 'Заголовок / ключевые слова', 'Дата заказа', 'Дата публикации', 'Бонус']);

export async function publishedOrderCsv(database: Db, provider: MagicProviderId, id: string): Promise<string> {
  const name = MAGIC_PROVIDERS.find((p) => p.id === provider)!.name;
  let csv = header;
  if (provider === 'fieldlink') {
    const client = magicLinksClient(database);
    if (!client) throw new Error('FieldLink');
    const { order, rows } = await client.order(id);
    for (const row of rows) {
      const links = order.type === 'links' || (!order.type && !!row.result?.donor);
      const donor = links ? row.result?.donor : row.result?.destination || row.result?.source;
      if (row.status !== 'completed' || !donor) continue;
      csv += csvLine([donor, row.input.targetUrl, row.input.anchor, name, links ? 'links' : 'posts',
        id, row.id, row.status, row.input.language, row.input.titleKeyword || row.result?.text || '',
        order.createdAt ?? '', '', row.isBonus === undefined ? '' : String(row.isBonus)]);
    }
    return csv;
  }

  const client = provider === 'magic369' ? magic369Client(database) : saitamaClient(database);
  if (!client) throw new Error(name);
  const order = await client.order(id, provider === 'magic369' ? orderService(database, id) : undefined);
  const links = provider === 'magic369' && order.service === 'links';
  const placements = links && 'orderLinks' in client ? await client.orderLinks(id) : await client.orderArticles(id);
  const languages = new Map(order.items.map((item) => [JSON.stringify([item.url, item.anchor]), item.language]));
  const seen = new Set<string>();
  for (const row of placements) {
    const key = String(row.id);
    if (!row.publishedUrl || seen.has(key)) continue;
    seen.add(key);
    csv += csvLine([row.publishedUrl, row.url, row.anchor, name, links ? 'links' : 'posts',
      id, key, 'completed', languages.get(JSON.stringify([row.url, row.anchor])) ?? '',
      row.title || ('text' in row ? row.text ?? '' : ''), order.createdAt ?? '', row.publishedAt ?? '', '']);
  }
  return csv;
}
