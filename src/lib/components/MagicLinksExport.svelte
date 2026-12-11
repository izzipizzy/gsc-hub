<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import { t } from '$lib/i18n/index.svelte';
  import type { MagicProviderId } from '$lib/server/magiclinks-providers';

  let { orders, from, to, disabled = false }: {
    orders: { provider: MagicProviderId; order: { id: string } | null }[];
    from: string; to: string; disabled?: boolean;
  } = $props();

  let controller = $state<AbortController | null>(null);
  let progress = $state('');
  let failure = $state('');
  const exportable = $derived(orders.filter((item) => item.order !== null));

  onDestroy(() => controller?.abort());
  $effect(() => { from; to; untrack(() => controller?.abort()); failure = ''; progress = ''; });

  async function download() {
    const run = new AbortController();
    controller = run;
    failure = '';
    const selected = exportable;
    const filename = `magiclinks-${from || 'start'}_${to || 'latest'}.csv`;
    const parts: BlobPart[] = ['\uFEFF'];
    const seen = new Set<string>();
    let orderLabel = '';
    let hasLinks = false;
    try {
      for (const [i, item] of selected.entries()) {
        const id = item.order!.id;
        const key = item.provider + ':' + id;
        if (seen.has(key)) continue;
        seen.add(key);
        orderLabel = key;
        progress = t('Сбор CSV · заказ {n} из {total}', { n: i + 1, total: selected.length });
        const response = await fetch(`/magiclinks/${encodeURIComponent(id)}/placements?provider=${item.provider}`, { signal: run.signal });
        if (!response.ok || !response.headers.get('content-type')?.startsWith('text/csv')) throw new Error();
        const text = await response.text();
        const body = text.slice(text.indexOf('\n') + 1);
        if (body) hasLinks = true;
        parts.push(i === 0 ? text : body);
      }
      run.signal.throwIfAborted();
      if (!hasLinks) {
        progress = t('В выбранных заказах пока нет опубликованных ссылок.');
        return;
      }
      const url = URL.createObjectURL(new Blob(parts, { type: 'text/csv;charset=utf-8' }));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      progress = '';
    } catch {
      progress = '';
      if (!run.signal.aborted) failure = t('Не удалось выгрузить заказ {order}. Повторите экспорт.', { order: orderLabel });
    } finally {
      controller = null;
    }
  }
</script>

<button type="button" class="btn btn-sec btn-sm" onclick={download} disabled={disabled || !!controller || !exportable.length}>
  {t('Экспорт ссылок в CSV')}
</button>
{#if controller}<button type="button" class="btn btn-sec btn-sm" onclick={() => controller?.abort()}>{t('Отмена')}</button>{/if}
{#if progress}<span class="text-xs text-ink-3" role="status">{progress}</span>{/if}
{#if failure}<span class="text-xs text-dn" role="alert">{failure}</span>{/if}
