<script lang="ts">
  import { t, tx, fmtNum, fmtPct } from '$lib/i18n/index.svelte';
  import AiTypePicker, { type AiType } from './AiTypePicker.svelte';
  import AiStat from './AiStat.svelte';
  import AiCoverage from './AiCoverage.svelte';
  import TrendChart from './TrendChart.svelte';

  // Site page AI tab: property totals, daily chart and the page / country /
  // device breakdowns from /properties/<site>/ai. Each part can fail alone.
  let { base, accQ, days }: { base: string; accQ: string; days: number } = $props();

  type Counts = { clicks: number; impressions: number; ctr: number };
  type Part<T> = { ok: true; value: T } | { ok: false; error: string };
  type Row = { keys: string[]; clicks: number; impressions: number; ctr: number };
  type Report = {
    periods: { current: { startDate: string; endDate: string; requestedStart: string; coverage: 'full' | 'partial' | 'none' }; comparable: boolean };
    ai: Part<Counts>; previous: Part<Counts> | null; overall: Part<Counts>;
    daily: Part<{ date: string; clicks: number; impressions: number }[]>;
    pages: Part<Row[]>; countries: Part<Row[]>; devices: Part<Row[]>;
  };

  let type = $state<AiType>('web');
  let report = $state<Report | null>(null);
  let err = $state<string | null>(null);
  let seq = 0;

  async function load() {
    const my = ++seq;
    report = null;
    err = null;
    try {
      const r = await fetch(`${base}/ai?${accQ}&days=${days}&type=${type}`);
      if (!r.ok) throw new Error(`${r.status}: ${(await r.text()).slice(0, 200)}`);
      const j = (await r.json()) as Report;
      if (my === seq) report = j;
    } catch (e) {
      if (my === seq) err = (e as Error).message;
    }
  }
  $effect(() => { void type; void days; void base; load(); });

  const fmt = (n: number) => fmtNum(Math.round(n));
  const shortUrl = (u: string) => u.replace(/^https?:\/\/[^/]+/, '') || '/';
  const csv = (dim: string) => `${base}/ai/csv?${accQ}&days=${days}&type=${type}&dim=${dim}`;
  const share = (a: number, b: number) => (b > 0 ? fmtPct(a / b) : '—');
  const DEVICE: Record<string, string> = { MOBILE: 'Мобильные', DESKTOP: 'Компьютеры', TABLET: 'Планшеты' };
</script>

{#snippet breakdown(title: string, part: Part<Row[]>, dim: string, label: (k: string) => string, total: number)}
  <div class="bg-pane p-3 min-w-0">
    <div class="mb-1.5 flex items-center gap-2">
      <span class="text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-3">{title}</span>
      {#if part.ok && part.value.length > 0}<a class="btn btn-ghost btn-sm ml-auto" href={csv(dim)} download>CSV</a>{/if}
    </div>
    {#if !part.ok}
      <p class="text-err text-[12.5px]">{tx(part.error)}</p>
    {:else if part.value.length === 0}
      <p class="text-[12.5px] text-ink-3">{t('AI-показов нет')}</p>
    {:else}
      <div class="max-h-[420px] overflow-auto">
        <table class="app-table">
          <thead><tr><th></th><th class="num">{t('Клики')}</th><th class="num">{t('Показы')}</th><th class="num">CTR</th><th class="num">{t('Доля')}</th></tr></thead>
          <tbody>
            {#each part.value as r (r.keys[0])}
              <tr>
                <td class="max-w-xs truncate"><span class="pii" title={r.keys[0]}>{label(r.keys[0])}</span></td>
                <td class="num app-num pii">{fmt(r.clicks)}</td>
                <td class="num app-num pii">{fmt(r.impressions)}</td>
                <td class="num app-num">{fmtPct(r.ctr)}</td>
                <td class="num app-num text-ink-3" title={t('Доля AI-показов сайта')}>{share(r.impressions, total)}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  </div>
{/snippet}

<div class="flex flex-wrap items-center gap-3 border-b border-line px-3 py-2">
  <AiTypePicker value={type} onpick={(v) => (type = v)} />
  <span class="text-[12px] text-ink-3">{t('AI Overviews и AI Mode вместе; запросов и позиций Search Console для AI не отдаёт.')}</span>
  {#if report?.daily.ok && report.daily.value.length > 0}<a class="btn btn-ghost btn-sm ml-auto" href={csv('date')} download>{t('CSV по дням')}</a>{/if}
</div>

{#if err}<p class="text-err p-3">{tx(err)}</p>{/if}
{#if !report && !err}<p class="loading p-3">{t('Загрузка…')}</p>{/if}

{#if report}
  <AiCoverage current={report.periods.current} comparable={report.periods.comparable} />
  {#if report.periods.current.coverage !== 'none'}
    {#if !report.ai.ok}
      <p class="text-err p-3">{t('AI-данные не прочитаны: {error}', { error: tx(report.ai.error) })}</p>
    {:else}
      {@const ai = report.ai.value}
      {@const prev = report.previous?.ok ? report.previous.value : null}
      {@const ov = report.overall.ok ? report.overall.value : null}
      <div class="grid grid-cols-2 gap-px border-b border-line bg-line sm:grid-cols-5">
        <AiStat label={t('AI-клики')} value={fmt(ai.clicks)} cur={ai.clicks} prev={prev?.clicks ?? null} />
        <AiStat label={t('AI-показы')} value={fmt(ai.impressions)} cur={ai.impressions} prev={prev?.impressions ?? null} />
        <AiStat label="CTR" value={ai.impressions > 0 ? fmtPct(ai.ctr) : '—'} />
        <AiStat label={t('Доля AI в кликах')} value={ov ? share(ai.clicks, ov.clicks) : '—'} note={ov ? t('из {n} кликов', { n: fmt(ov.clicks) }) : report.overall.ok ? '' : tx(report.overall.error)} />
        <AiStat label={t('Доля AI в показах')} value={ov ? share(ai.impressions, ov.impressions) : '—'} note={ov ? t('из {n} показов', { n: fmt(ov.impressions) }) : ''} />
      </div>
      {#if ai.impressions === 0 && ai.clicks === 0}
        <p class="border-b border-line px-3 py-2 text-[12.5px] text-ink-3">{t('Search Console ответил: AI-показов за этот период нет.')}</p>
      {/if}
      {#if !report.daily.ok}
        <p class="text-err px-3 py-2 text-[12.5px]">{tx(report.daily.error)}</p>
      {:else if report.daily.value.length > 0}
        <div class="border-b border-line p-3"><TrendChart points={report.daily.value} height={240} /></div>
      {/if}
      <div class="grid gap-px bg-line lg:grid-cols-3">
        {@render breakdown(t('Страницы'), report.pages, 'page', shortUrl, ai.impressions)}
        {@render breakdown(t('Страны'), report.countries, 'country', (k) => k.toUpperCase(), ai.impressions)}
        {@render breakdown(t('Устройства'), report.devices, 'device', (k) => (DEVICE[k] ? tx(DEVICE[k]) : k), ai.impressions)}
      </div>
    {/if}
  {/if}
{/if}
