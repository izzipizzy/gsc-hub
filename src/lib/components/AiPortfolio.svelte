<script lang="ts">
  import { t, tx, fmtNum, fmtPct } from '$lib/i18n/index.svelte';
  import { onDestroy } from 'svelte';
  import { displaySite } from '$lib/utils/site';
  import { dateTime } from '$lib/utils/time';
  import AiTypePicker, { type AiType } from './AiTypePicker.svelte';
  import AiStat from './AiStat.svelte';
  import AiCoverage from './AiCoverage.svelte';
  import SortCaret from './SortCaret.svelte';
  import TrendChart from './TrendChart.svelte';

  // Portfolio AI tab: reads /properties/ai, which answers from the AI snapshot
  // without waiting for a pass; while a pass runs the tab re-reads on a timer.
  let { days }: { days: number } = $props();

  type Counts = { clicks: number; impressions: number; ctr: number };
  type Row = {
    accountId: string; accountEmail: string; siteUrl: string; platform: string | null;
    state: 'ok' | 'empty' | 'pending' | 'error' | 'before-history'; error: string | null;
    ai: Counts; previous: Counts | null; overall: Counts | null;
    clickShare: number | null; impressionShare: number | null;
  };
  type Status = { state: 'cold' | 'ready'; refreshing: boolean; done: number; total: number; updatedAt: number | null; error: string | null };
  type Data = {
    periods: { current: { startDate: string; endDate: string; requestedStart: string; coverage: 'full' | 'partial' | 'none' }; comparable: boolean };
    totals: { ai: Counts; previous: Counts | null; overall: Counts | null; clickShare: number | null; impressionShare: number | null };
    daily: { date: string; clicks: number; impressions: number }[];
    sites: { items: Row[]; page: number; pageCount: number; total: number };
    platforms: Row[];
    accountErrors: { accountEmail: string; reason: string }[];
    status: Status;
    overallStatus: Status | null;
  };

  let type = $state<AiType>('web');
  type SortKey = 'site' | 'clicks' | 'impressions' | 'ctr' | 'clickShare' | 'impressionShare' | 'delta';
  let sort = $state<SortKey>('clicks');
  let dir = $state<'asc' | 'desc'>('desc');
  let page = $state(1);

  let data = $state<Data | null>(null);
  let err = $state<string | null>(null);
  let loading = $state(false);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let seq = 0;

  async function load() {
    const my = ++seq;
    loading = true;
    try {
      const r = await fetch(`/properties/ai?type=${type}&days=${days}&sort=${sort}&dir=${dir}&page=${page}`);
      if (!r.ok) throw new Error(`${r.status}: ${(await r.text()).slice(0, 200)}`);
      const j = (await r.json()) as Data;
      if (my !== seq) return;
      data = j;
      err = null;
      page = j.sites.page;
      if (timer) clearTimeout(timer);
      timer = null;
      const busy = j.status.refreshing || (j.overallStatus?.refreshing ?? false);
      if (busy) timer = setTimeout(load, j.status.state === 'cold' ? 3_000 : 15_000);
    } catch (e) {
      if (my === seq) err = (e as Error).message;
    } finally {
      if (my === seq) loading = false;
    }
  }
  $effect(() => {
    void type; void days; void sort; void dir; void page;
    load();
  });
  onDestroy(() => { if (timer) clearTimeout(timer); });

  function pickType(v: AiType) {
    type = v; page = 1; data = null;
  }
  function toggleSort(k: SortKey) {
    if (sort === k) dir = dir === 'desc' ? 'asc' : 'desc';
    else { sort = k; dir = k === 'site' ? 'asc' : 'desc'; }
    page = 1;
  }
  const ind = (k: SortKey): 'asc' | 'desc' | '' => (sort === k ? dir : '');
  const fmt = (n: number) => fmtNum(Math.round(n));
  const pctOrDash = (x: number | null) => (x === null ? '—' : fmtPct(x));
  const detailHref = (r: Row) => `/properties/${encodeURIComponent(r.siteUrl)}?acc=${encodeURIComponent(r.accountId)}`;
  const signed = (n: number) => (n > 0 ? `+${fmt(n)}` : n < 0 ? `−${fmt(-n)}` : '0');
  const csvHref = $derived(`/properties/ai/csv?type=${type}&days=${days}`);
  const PLATFORM: Record<string, string> = { youtube: 'YouTube', instagram: 'Instagram', tiktok: 'TikTok', x: 'X' };
</script>

{#snippet th(k: SortKey, label: string, num = true)}
  <th class="sort-th {num ? 'num' : ''}"><button class="hover:text-ink" onclick={() => toggleSort(k)}>{label}<SortCaret dir={ind(k)} /></button></th>
{/snippet}

{#snippet rowCells(r: Row)}
  {#if r.state === 'pending'}
    <td colspan="6" class="text-ink-3">{t('ещё не прочитан')}</td>
  {:else if r.state === 'error'}
    <td colspan="6" class="text-err" title={r.error ?? ''}>{t('ошибка')}: {tx(r.error ?? '').slice(0, 80)}</td>
  {:else if r.state === 'before-history'}
    <td colspan="6" class="text-ink-3">—</td>
  {:else}
    <td class="num app-num pii">{fmt(r.ai.clicks)}</td>
    <td class="num">
      {#if r.previous}
        {@const d = r.ai.clicks - r.previous.clicks}
        <span class="chip {d > 0 ? 'chip-up' : d < 0 ? 'chip-dn' : 'chip-flat'}">{signed(d)}</span>
      {:else}<span class="text-ink-4">—</span>{/if}
    </td>
    <td class="num app-num pii">{fmt(r.ai.impressions)}</td>
    <td class="num app-num">{r.ai.impressions > 0 ? fmtPct(r.ai.ctr) : '—'}</td>
    <td class="num app-num" title={r.overall ? t('{n} кликов всего', { n: fmt(r.overall.clicks) }) : t('Общие цифры ещё не прочитаны')}>{pctOrDash(r.clickShare)}</td>
    <td class="num app-num" title={r.overall ? t('{n} показов всего', { n: fmt(r.overall.impressions) }) : t('Общие цифры ещё не прочитаны')}>{pctOrDash(r.impressionShare)}</td>
  {/if}
{/snippet}

<div class="flex flex-wrap items-center gap-3 border-b border-line px-3 py-2 text-[12.5px] text-ink-2">
  <AiTypePicker value={type} onpick={pickType} />
  {#if data}
    {#if data.status.state === 'cold'}
      <span class="loading">{t('Читаем AI-данные: {done} из {total} сайтов', { done: fmt(data.status.done), total: fmt(data.status.total) })}</span>
    {:else}
      <span class="text-ink-3">
        {t('AI-снимок от {at}', { at: data.status.updatedAt ? dateTime(data.status.updatedAt) : '—' })}
        {#if data.status.refreshing} · {t('обновляется: {done} из {total}', { done: fmt(data.status.done), total: fmt(data.status.total) })}{/if}
      </span>
    {/if}
  {/if}
  <a class="btn btn-ghost btn-sm ml-auto" href={csvHref} download>CSV</a>
</div>

{#if err}<p class="text-err p-3">{tx(err)}</p>{/if}
{#if !data && !err}<p class="loading p-3">{t('Загрузка…')}</p>{/if}

{#if data}
  {#if data.status.error}<p class="text-err px-3 pt-2 text-[12.5px]">{tx(data.status.error)}</p>{/if}
  {#if data.accountErrors.length > 0}
    <div class="app-errors m-3">
      <div class="app-errors-title">{t('Ошибки')}</div>
      <ul class="ml-4 list-disc">{#each data.accountErrors as e}<li><span class="font-medium">{e.accountEmail}</span>: {tx(e.reason)}</li>{/each}</ul>
    </div>
  {/if}
  <AiCoverage current={data.periods.current} comparable={data.periods.comparable} />

  {#if data.periods.current.coverage !== 'none'}
    {@const tt = data.totals}
    <div class="grid grid-cols-2 gap-px border-b border-line bg-line sm:grid-cols-5">
      <AiStat label={t('AI-клики')} value={fmt(tt.ai.clicks)} cur={tt.ai.clicks} prev={tt.previous?.clicks ?? null} />
      <AiStat label={t('AI-показы')} value={fmt(tt.ai.impressions)} cur={tt.ai.impressions} prev={tt.previous?.impressions ?? null} />
      <AiStat label="CTR" value={tt.ai.impressions > 0 ? fmtPct(tt.ai.ctr) : '—'} />
      <AiStat label={t('Доля AI в кликах')} value={pctOrDash(tt.clickShare)} note={tt.overall ? t('из {n} кликов', { n: fmt(tt.overall.clicks) }) : t('общие цифры ещё читаются')} />
      <AiStat label={t('Доля AI в показах')} value={pctOrDash(tt.impressionShare)} note={tt.overall ? t('из {n} показов', { n: fmt(tt.overall.impressions) }) : ''} />
    </div>
    {#if data.daily.some((d) => d.impressions > 0)}
      <div class="border-b border-line p-3"><TrendChart points={data.daily} height={220} /></div>
    {/if}

    <div class="overflow-x-auto">
      <table class="app-table">
        <thead>
          <tr>
            {@render th('site', t('Сайт'), false)}
            {@render th('clicks', t('AI-клики'))}
            {@render th('delta', t('Δ кликов'))}
            {@render th('impressions', t('AI-показы'))}
            {@render th('ctr', 'CTR')}
            {@render th('clickShare', t('Доля кликов'))}
            {@render th('impressionShare', t('Доля показов'))}
          </tr>
        </thead>
        <tbody>
          {#each data.sites.items as r (r.accountId + '|' + r.siteUrl)}
            <tr class:opacity-60={r.state === 'empty'}>
              <td><a class="pii font-medium text-acc hover:underline" href={detailHref(r)}>{displaySite(r.siteUrl)}</a></td>
              {@render rowCells(r)}
            </tr>
          {:else}
            <tr><td colspan="7" class="text-ink-3">{t('Сайтов нет')}</td></tr>
          {/each}
        </tbody>
      </table>
    </div>
    {#if data.sites.pageCount > 1}
      <nav class="flex items-center gap-2 px-3 py-2 text-xs">
        <span class="app-num text-ink-3">{t('{from}–{to} из {total}', { from: fmt((data.sites.page - 1) * 100 + 1), to: fmt(Math.min(data.sites.total, data.sites.page * 100)), total: fmt(data.sites.total) })}</span>
        <button class="btn btn-ghost btn-sm" disabled={data.sites.page <= 1} onclick={() => (page = data!.sites.page - 1)}>{t('Назад')}</button>
        <button class="btn btn-ghost btn-sm" disabled={data.sites.page >= data.sites.pageCount} onclick={() => (page = data!.sites.page + 1)}>{t('Дальше')}</button>
      </nav>
    {/if}

    {#if data.platforms.length > 0}
      <div class="border-t border-line px-3 pt-3 text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-3">{t('Профили на платформах')}</div>
      <p class="px-3 pb-1 text-[12px] text-ink-3">{t('YouTube, Instagram, TikTok и X: в итоги по сайтам не входят, sitemap и индексации у них нет.')}</p>
      <div class="overflow-x-auto">
        <table class="app-table">
          <thead><tr><th>{t('Профиль')}</th><th class="num">{t('AI-клики')}</th><th class="num">{t('Δ кликов')}</th><th class="num">{t('AI-показы')}</th><th class="num">CTR</th><th class="num">{t('Доля кликов')}</th><th class="num">{t('Доля показов')}</th></tr></thead>
          <tbody>
            {#each data.platforms as r (r.accountId + '|' + r.siteUrl)}
              <tr>
                <td><span class="badge badge-muted mr-1.5">{PLATFORM[r.platform ?? ''] ?? r.platform}</span><span class="pii">{r.siteUrl.replace(/^sc-creator-profile:/, '')}</span></td>
                {@render rowCells(r)}
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  {/if}
{/if}
