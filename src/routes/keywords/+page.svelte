<script lang="ts">
  import { t, tx, fmtNum, fmtDec } from '$lib/i18n/index.svelte';
  import { dateTime, isoDate } from '$lib/utils/time';
  import { onMount, untrack } from 'svelte';
  import { goto, invalidate } from '$app/navigation';
  import { page } from '$app/state';
  import Pager from '$lib/components/Pager.svelte';
  import SortCaret from '$lib/components/SortCaret.svelte';
  import { SERIES } from '$lib/chart-theme';
  import { KEYWORD_DROP_REASONS, KEYWORD_RECENT_DAYS, KEYWORD_RUN_CAP, decodeKeywordFile, keywordLinesFromFile, prepareKeywords,
    type KeywordCountry, type KeywordItemStatus, type KeywordRunState, type KeywordRunSummary, type KeywordSort,
    type PreparedKeywords } from '$lib/utils/keywords';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();

  const STORE = 'gsc-hub.keywords.scope';
  type Prepared = PreparedKeywords & { recent: number; toCheck: number; batches: number; requests: number;
    locationCode: number; languageCode: string; skipRecentDays: number | null };

  // Replaced as a whole, never edited in place: no deep proxy over thousands of entries.
  let countries = $state.raw<KeywordCountry[]>(untrack(() => data.countries));
  let countriesError = $state('');
  let countriesBusy = $state(false);
  // Follow the URL (Back, a history link), while the pickers can still set them locally.
  let locationCode = $derived(data.selection.locationCode);
  let languageCode = $derived(data.selection.languageCode);
  const country = $derived(countries.find((c) => c.code === locationCode) ?? null);
  const language = $derived(country?.languages.find((l) => l.code === languageCode) ?? null);
  let text = $state('');
  let fileNote = $state('');
  let skipRecent = $state(true);
  let recentDays = $state<number | string>(KEYWORD_RECENT_DAYS);
  let prepared = $state.raw<Prepared | null>(null);
  // One id per prepared list: a start retried after a timeout returns the run it already created.
  let requestId = '';
  let destroyed = false;
  let busy = $state(false);
  let message = $state('');
  let live = $state<KeywordRunSummary | null>(untrack(() => data.current));
  let pollError = $state('');
  let clock = $state(Date.now());
  const running = $derived(live?.state === 'running');
  const lineCount = $derived(text ? text.split(/\r\n|\n|\r/).filter((l) => l.trim()).length : 0);

  const stateLabels: Record<KeywordRunState, string> = {
    running: t('Идёт проверка'), completed: t('Проверка завершена'), partial: t('Завершено частично'),
    failed: t('Проверка не удалась'), cancelled: t('Проверка остановлена'), interrupted: t('Прервана сервером')
  };
  const statusLabels: Record<KeywordItemStatus, string> = {
    pending: t('Ожидает'), checking: t('Запрос отправлен'), volume: t('Ждёт сложность'), done: t('Проверен'),
    partial: t('Без сложности'), recent: t('Проверен ранее'), error: t('Ошибка'), skipped: t('Не отправлен')
  };
  const competitionLabels: Record<string, string> = { LOW: t('Низкая'), MEDIUM: t('Средняя'), HIGH: t('Высокая') };
  const usd = (n: number) => `$${fmtDec(n, n > 0 && n < 0.01 ? 4 : 3)}`;
  const countryName = (code: number) => countries.find((c) => c.code === code)?.name ?? String(code);
  const languageName = (code: number, lang: string) => countries.find((c) => c.code === code)?.languages.find((l) => l.code === lang)?.name ?? lang;

  async function api(body: unknown, timeout = 30_000) {
    const response = await fetch('/keywords/api', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeout) });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.message ?? `HTTP ${response.status}`);
    return result;
  }

  function withParams(edit: (params: URLSearchParams) => void): string {
    const params = new URLSearchParams(page.url.searchParams);
    edit(params);
    params.delete('page');
    const query = params.toString();
    return `/keywords${query ? `?${query}` : ''}`;
  }

  function persist() {
    try { localStorage.setItem(STORE, JSON.stringify({ locationCode, languageCode })); } catch { /* storage may be off */ }
  }

  async function selectScope() {
    if (destroyed) return;
    if (country && !country.languages.some((l) => l.code === languageCode)) languageCode = country.languages[0]?.code ?? languageCode;
    prepared = null;
    persist();
    await goto(withParams((p) => { p.set('loc', String(locationCode)); p.set('lang', languageCode); }), { replaceState: true, noScroll: true, keepFocus: true });
  }

  async function loadCountries() {
    countriesBusy = true; countriesError = '';
    try {
      const response = await fetch('/keywords/api?action=countries', { cache: 'no-store', signal: AbortSignal.timeout(45_000) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.message ?? `HTTP ${response.status}`);
      if (result.countries?.length) countries = result.countries;
      countriesError = result.error ?? '';
      if (countries.length && !countries.some((c) => c.code === locationCode)) {
        locationCode = (countries.find((c) => c.code === 2840) ?? countries[0]).code;
        await selectScope();
      }
    } catch (e) { countriesError = (e as Error).message; }
    finally { countriesBusy = false; }
  }

  async function loadFile(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    message = ''; fileNote = '';
    if (file.size > 10 * 1024 * 1024) { message = t('Файл больше 10 МБ: раздели список'); return; }
    const decoded = decodeKeywordFile(await file.arrayBuffer());
    if (decoded === null) { message = t('Файл не в UTF-8: сохрани его как "CSV UTF-8" или текст UTF-8 и загрузи снова'); return; }
    const lines = keywordLinesFromFile(file.name, decoded).filter((l) => l.trim());
    text = lines.join('\n'); prepared = null;
    fileNote = t('Из файла {name}: строк {n}', { name: file.name, n: fmtNum(lines.length) });
  }

  async function prepare() {
    if (busy) return;
    message = ''; prepared = null;
    const days = Number(recentDays);
    if (skipRecent && (!Number.isInteger(days) || days < 1 || days > 365)) { message = t('Срок для недавно проверенных ключей: от 1 до 365 дней'); return; }
    if (!country || !language) { message = t('Выбери страну и язык из списка'); return; }
    const local = prepareKeywords(text.split(/\r\n|\n|\r/));
    if (!local.keywords.length) { message = t('В списке нет ключей, которые можно проверить'); return; }
    if (local.keywords.length > KEYWORD_RUN_CAP) {
      message = t('Уникальных ключей в списке: {n}. За один запуск можно не больше 20 000, раздели список', { n: fmtNum(local.keywords.length) });
      return;
    }
    busy = true;
    try {
      const skipRecentDays = skipRecent ? days : null;
      const result = await api({ action: 'preview', keywords: local.keywords, locationCode, languageCode, skipRecentDays });
      prepared = { ...local, ...result, locationCode, languageCode, skipRecentDays };
      requestId = crypto.randomUUID();
    } catch (e) { message = (e as Error).message; }
    finally { busy = false; }
  }

  async function start() {
    if (!prepared || busy || running) return;
    busy = true; message = '';
    try {
      const result = await api({ action: 'start', keywords: prepared.keywords, locationCode: prepared.locationCode, languageCode: prepared.languageCode,
        skipRecentDays: prepared.skipRecentDays, confirmed: true, expectedToCheck: prepared.toCheck, requestId }, 60_000);
      if (destroyed) return;
      live = result.run; prepared = null; pollError = '';
      await goto(withParams((p) => {
        p.set('run', result.run.id); p.set('loc', String(result.run.locationCode)); p.set('lang', result.run.languageCode);
        for (const key of ['q', 'minVol', 'kdMax', 'hideNoKd']) p.delete(key);
      }), { noScroll: true, keepFocus: true });
    } catch (e) {
      message = (e as Error).message;
      // The run may exist even though the answer was lost: show it with its Stop button.
      if (!destroyed) await adoptCurrent();
    }
    finally { busy = false; }
  }

  /** Picks up a run started elsewhere (another tab, a start whose answer was lost). */
  async function adoptCurrent() {
    try {
      const response = await fetch('/keywords/api?action=current', { cache: 'no-store', signal: AbortSignal.timeout(15_000) });
      const result = await response.json().catch(() => ({}));
      const current = response.ok ? (result.run as KeywordRunSummary | null) : null;
      if (!destroyed && current?.state === 'running' && current.id !== live?.id) {
        live = current;
        await invalidate('app:keywords');
      }
    } catch { /* the regular poll reports a lost connection */ }
  }

  async function cancel() {
    if (!live || busy) return;
    busy = true; message = '';
    try { live = (await api({ action: 'cancel', id: live.id })).run; }
    catch (e) { message = (e as Error).message; }
    finally { busy = false; }
  }

  function sortHref(field: KeywordSort) {
    const dir = data.query.sort === field ? (data.query.dir === 'desc' ? 'asc' : 'desc') : field === 'keyword' ? 'asc' : 'desc';
    return withParams((p) => { p.set('sort', field); p.set('dir', dir); });
  }
  const sortDir = (field: KeywordSort) => (data.query.sort === field ? data.query.dir : '');
  const sortAria = (field: KeywordSort) => (data.query.sort === field ? (data.query.dir === 'asc' ? 'ascending' : 'descending') : undefined);
  const scopeRunId = $derived(data.run?.id ?? live?.id ?? data.history[0]?.id ?? null);
  const filtered = $derived(!!data.query.q || data.query.minVol !== null || data.query.kdMax !== null || data.query.hideNoKd);
  const exportHref = $derived.by(() => {
    const params = new URLSearchParams();
    if (data.query.scope === 'run' && data.query.runId) params.set('run', data.query.runId);
    params.set('loc', String(data.query.locationCode)); params.set('lang', data.query.languageCode);
    if (data.query.q) params.set('q', data.query.q);
    if (data.query.minVol !== null) params.set('minVol', String(data.query.minVol));
    if (data.query.kdMax !== null) params.set('kdMax', String(data.query.kdMax));
    if (data.query.hideNoKd) params.set('hideNoKd', '1');
    params.set('sort', data.query.sort); params.set('dir', data.query.dir);
    return `/keywords/export?${params}`;
  });

  function sparkPath(values: (number | null)[], w = 64, h = 16): string {
    const max = Math.max(...values.map((v) => v ?? 0), 1);
    const step = values.length > 1 ? w / (values.length - 1) : w;
    return values.map((v, i) => `${i === 0 ? 'M' : 'L'}${(i * step).toFixed(1)},${(h - 1 - ((v ?? 0) / max) * (h - 2)).toFixed(1)}`).join(' ');
  }
  function trendTitle(monthly: [string, number | null][]) {
    const values = monthly.map(([, v]) => v ?? 0);
    return t('{from} - {to}: от {min} до {max} в месяц', { from: monthly[0][0], to: monthly[monthly.length - 1][0], min: fmtNum(Math.min(...values)), max: fmtNum(Math.max(...values)) });
  }

  onMount(() => {
    if (!page.url.searchParams.has('loc') && !page.url.searchParams.has('run')) {
      try {
        const saved = JSON.parse(localStorage.getItem(STORE) ?? 'null');
        if (saved && typeof saved.locationCode === 'number' && typeof saved.languageCode === 'string' &&
          (saved.locationCode !== locationCode || saved.languageCode !== languageCode)) {
          locationCode = saved.locationCode; languageCode = saved.languageCode;
          void goto(withParams((p) => { p.set('loc', String(locationCode)); p.set('lang', languageCode); }), { replaceState: true, noScroll: true, keepFocus: true });
        }
      } catch { /* a broken saved value is ignored */ }
    }
    if (data.configured && data.countriesStale) void loadCountries();
    const tick = setInterval(() => { clock = Date.now(); }, 1000);
    let stopped = false, timer: ReturnType<typeof setTimeout> | undefined;
    let idlePolls = 0;
    async function poll() {
      const run = live;
      if (!run || run.state !== 'running') {
        // Every 10 s while idle: a run started in another tab gets its progress and Stop button here.
        if (++idlePolls % 5 === 0) await adoptCurrent();
      } else {
        try {
          const response = await fetch(`/keywords/api?action=run&id=${encodeURIComponent(run.id)}`, { cache: 'no-store', signal: AbortSignal.timeout(15_000) });
          const result = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(result.message ?? `HTTP ${response.status}`);
          if (stopped) return;
          const next = result.run as KeywordRunSummary;
          if (live?.id === next.id) live = next;
          pollError = '';
          if (next.done !== run.done || next.batchesDone !== run.batchesDone || next.state !== run.state) await invalidate('app:keywords');
        } catch (e) { if (!stopped) pollError = (e as Error).message; }
      }
      if (!stopped) timer = setTimeout(poll, 2000);
    }
    void poll();
    return () => { stopped = true; destroyed = true; clearTimeout(timer); clearInterval(tick); };
  });
</script>

<svelte:head><title>{t('Ключи · gsc-hub')}</title></svelte:head>
<main class="page">
  <header class="app-toolbar">
    <div class="app-toolbar-left">
      <nav class="app-breadcrumbs"><span>{t('Работа')}</span><span aria-hidden="true">/</span><span>{t('Ключи')}</span></nav>
      <h1 class="app-pagetitle">{t('Ключи')}</h1>
      <p class="text-xs text-ink-3">{t('Объём поиска Google Ads и сложность ключей из DataForSEO. Ответы сохраняются в базе панели.')}</p>
    </div>
    <div class="app-toolbar-right"><a href="/settings/index-check" class="btn btn-sec">{t('Доступ к DataForSEO')}</a></div>
  </header>
  {#if !data.configured}<p class="notice mb-4">{t('DataForSEO не настроен: запуск недоступен, сохранённые результаты ниже открываются.')} <a href="/settings/index-check" class="text-acc hover:underline">{t('Добавить API Login и Password')}</a></p>{/if}
  {#if message}<p class="app-errors" role="alert">{tx(message)}</p>{/if}
  <div class="desk">
    <section class="pane" aria-label={t('Список ключей')}>
      <div class="pane-head">{t('Список ключей')} <span class="aside">{t('до 20 000 за запуск')}</span></div>
      <form class="pane-body grid gap-3 lg:grid-cols-[minmax(0,1fr)_20rem]" onsubmit={(event) => { event.preventDefault(); prepare(); }}>
        <div class="grid min-w-0 gap-2">
          <label class="grid gap-1 text-xs text-ink-2"><span>{t('Ключи, по одному в строке')}</span>
            <textarea class="input h-48 w-full resize-y py-1.5 font-mono text-[12px] leading-5" bind:value={text} oninput={() => { prepared = null; fileNote = ''; }}
              placeholder={'3 joker tricks\nbig bass trophy fishing\nstreet basket 3×3'} spellcheck="false" disabled={busy}></textarea>
          </label>
          <div class="flex flex-wrap items-center gap-3 text-xs text-ink-3">
            <label class="btn btn-sec btn-sm cursor-pointer">{t('Загрузить из файла')}<input type="file" accept=".txt,.csv,text/plain,text/csv" class="sr-only" onchange={loadFile} disabled={busy} /></label>
            <span>{t('.txt: ключ в строке; .csv: первая колонка')}</span>
            <span>{t('Строк')} <span class="app-num">{fmtNum(lineCount)}</span></span>
            {#if fileNote}<span role="status">{fileNote}</span>{/if}
          </div>
        </div>
        <div class="grid content-start gap-3">
          <label class="grid gap-1 text-xs text-ink-2"><span>{t('Страна')}</span>
            <select class="input w-full" bind:value={locationCode} onchange={selectScope} disabled={busy || !countries.length}>
              {#if !country}<option value={locationCode}>{countries.length ? t('Выбери страну') : t('Список стран не загружен')}</option>{/if}
              {#each countries as item (item.code)}<option value={item.code}>{item.name}</option>{/each}
            </select>
          </label>
          <label class="grid gap-1 text-xs text-ink-2"><span>{t('Язык')}</span>
            <select class="input w-full" bind:value={languageCode} onchange={selectScope} disabled={busy || !country}>
              {#if !language}<option value={languageCode}>{languageCode}</option>{/if}
              {#each country?.languages ?? [] as item (item.code)}<option value={item.code}>{item.name}</option>{/each}
            </select>
          </label>
          {#if countriesBusy}<p class="text-xs text-ink-3" role="status">{t('Загружаем список стран DataForSEO')}</p>{/if}
          {#if countriesError}<p class="text-xs text-dn" role="alert">{t('Список стран не обновлён:')} {tx(countriesError)} <button type="button" class="text-acc hover:underline" onclick={loadCountries} disabled={countriesBusy}>{t('Повторить')}</button></p>{/if}
          <div class="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-ink-2">
            <label class="flex cursor-pointer items-center gap-1.5"><input type="checkbox" class="accent-acc" bind:checked={skipRecent} onchange={() => { prepared = null; }} disabled={busy} />{t('Пропустить ключи, проверенные за')}</label>
            <input type="number" class="input h-6 w-14 px-1 text-right app-num" min="1" max="365" step="1" bind:value={recentDays} oninput={() => { prepared = null; }} disabled={busy || !skipRecent} aria-label={t('Число дней')} />
            <span>{t('дн.')}</span>
          </div>
          <button class="btn btn-sec justify-self-start" disabled={busy || !text.trim()}>{busy && !prepared ? t('Считаем запросы') : t('Подготовить запуск')}</button>
        </div>
      </form>
    </section>

    {#if prepared}
      <section class="pane min-w-0" aria-label={t('Перед запуском')}>
        <div class="pane-head">{t('Перед запуском')} <span class="aside">{country?.name ?? prepared.locationCode} · {language?.name ?? prepared.languageCode}</span></div>
        <div class="flex flex-wrap items-center gap-x-5 gap-y-2 border-b border-line px-3 py-2 text-xs" role="status">
          <span>{t('Строк')} <span class="app-num">{fmtNum(prepared.lines)}</span></span>
          <span>{t('Уникальных')} <span class="app-num">{fmtNum(prepared.keywords.length)}</span></span>
          <span>{t('Повторы')} <span class="app-num">{fmtNum(prepared.duplicates)}</span></span>
          <span class:text-warn={prepared.dropped.length > 0}>{t('Отброшено')} <span class="app-num">{fmtNum(prepared.dropped.length)}</span></span>
          <span>{t('Проверены недавно')} <span class="app-num">{fmtNum(prepared.recent)}</span></span>
          <span class="font-semibold">{t('К проверке')} <span class="app-num">{fmtNum(prepared.toCheck)}</span></span>
          <span class="font-semibold">{t('Платных запросов')} <span class="app-num">{fmtNum(prepared.requests)}</span> <span class="font-normal text-ink-3">({t('объём {n} + сложность {n}', { n: fmtNum(prepared.batches) })})</span></span>
        </div>
        {#if prepared.dropped.length}
          <details class="border-b border-line px-3 py-2 text-xs">
            <summary class="cursor-pointer text-ink-2">{t('Отброшенные строки и причины')}</summary>
            <div class="mt-2 max-h-60 overflow-auto">
              <table class="app-table"><caption class="sr-only">{t('Строки, которые Google Ads не примет')}</caption>
                <thead><tr><th>{t('Строка')}</th><th>{t('Причина')}</th></tr></thead>
                <tbody>{#each prepared.dropped.slice(0, 500) as item, i (i)}<tr><td class="max-w-xl break-all font-mono text-[11px]">{item.line}</td><td class="whitespace-nowrap text-ink-2">{tx(KEYWORD_DROP_REASONS[item.reason])}</td></tr>{/each}</tbody>
              </table>
              {#if prepared.dropped.length > 500}<p class="mt-2 text-ink-3">{t('Показаны первые 500 из {n}', { n: fmtNum(prepared.dropped.length) })}</p>{/if}
            </div>
          </details>
        {/if}
        <div class="pane-body flex flex-wrap items-center gap-3">
          <button class="btn btn-ghost" onclick={() => { prepared = null; }} disabled={busy}>{t('Отменить')}</button>
          <button class="btn btn-pri" onclick={start} disabled={!data.configured || busy || running}>
            {prepared.toCheck > 0 ? t('Запустить проверку: ключей {n}, запросов {r}', { n: fmtNum(prepared.toCheck), r: fmtNum(prepared.requests) }) : t('Сохранить запуск без запросов')}
          </button>
          {#if running}<span class="text-xs text-warn">{t('Дождись конца текущей проверки или останови её')}</span>{/if}
          <p class="w-full text-xs text-ink-3">{t('Пакет до 1 000 ключей стоит два платных запроса: объём из Google Ads и сложность из Labs. Google Ads принимает до 12 запросов в минуту, поэтому пакеты идут с паузой 5,5 с.')}</p>
          {#if prepared.toCheck === 0}<p class="w-full text-xs text-ink-3">{t('Все ключи уже проверены за выбранный срок: запуск только соберёт их в одну таблицу.')}</p>{/if}
        </div>
      </section>
    {/if}

    {#if live}
      <section class="pane min-w-0" aria-label={t('Ход проверки')}>
        <div class="pane-head h-auto min-h-9 flex-wrap gap-y-2 py-2">
          <span>{stateLabels[live.state]} <span class="aside">{live.locationName} · {live.languageName} · {dateTime(live.startedAt)}</span></span>
          {#if running}<button class="btn btn-ghost btn-sm normal-case tracking-normal" onclick={cancel} disabled={busy}>{t('Остановить')}</button>{/if}
        </div>
        {#if live.stopReason}<p class="border-b border-line bg-dn-t px-3 py-2 text-[12.5px] text-dn" role="status">{tx(live.stopReason)}</p>{/if}
        <div class="flex flex-wrap items-center gap-x-5 gap-y-2 px-3 py-2 text-xs" role="status" aria-live="polite">
          <span>{t('Пакеты')} <span class="app-num">{live.batchesDone}/{live.batchesTotal}</span></span>
          <span>{t('Ключи')} <span class="app-num">{fmtNum(live.done)}/{fmtNum(live.toCheck)}</span></span>
          <span>{t('Проверены недавно')} <span class="app-num">{fmtNum(live.skippedRecent)}</span></span>
          <span>{t('Запросов')} <span class="app-num">{live.requests}</span></span>
          <span>{t('Потрачено')} <span class="app-num">{usd(live.costUsd)}</span></span>
          <progress class="h-2 w-40 accent-acc" max={Math.max(1, live.toCheck)} value={live.done} aria-label={t('Обработано ключей')}></progress>
          {#if running && live.retrying}<span class="text-warn">{t('Повтор после ошибки:')} {tx(live.retrying)}</span>{/if}
          {#if running && live.nextRequestAt && live.nextRequestAt > clock}<span class="text-ink-3" aria-live="off">{t('Следующий запрос через {s} с', { s: Math.ceil((live.nextRequestAt - clock) / 1000) })}</span>{/if}
        </div>
      </section>
    {/if}

    <section class="pane min-w-0" aria-label={t('Результаты')}>
      <div class="pane-head h-auto min-h-9 flex-wrap gap-y-2 py-2">
        <span>{t('Результаты')} <span class="aside app-num">{fmtNum(data.results.total)}</span></span>
        <div class="flex flex-wrap items-center gap-2">
          <div class="app-segmented normal-case tracking-normal" role="group" aria-label={t('Что показать')}>
            {#if scopeRunId}<a class:is-active={data.query.scope === 'run'} href={withParams((p) => { p.set('run', scopeRunId ?? ''); })} data-sveltekit-noscroll>{t('Запуск')}</a>{/if}
            <a class:is-active={data.query.scope === 'all'} href={withParams((p) => { p.delete('run'); p.set('loc', String(locationCode)); p.set('lang', languageCode); })} data-sveltekit-noscroll>{t('Все ключи: {country}, {language}', { country: countryName(locationCode), language: languageName(locationCode, languageCode) })}</a>
          </div>
          <a class="btn btn-sec btn-sm normal-case tracking-normal" href={exportHref} download>{t('Скачать CSV')}</a>
        </div>
      </div>
      {#if data.missingRun}<p class="border-b border-line px-3 py-2 text-xs text-warn" role="status">{t('Запуск не найден. Показаны все ключи выбранной страны.')}</p>{/if}
      {#if data.run}
        <p class="border-b border-line px-3 py-2 text-xs text-ink-2">
          {t('Запуск')} <span class="app-num">{dateTime(data.run.startedAt)}</span> · {data.run.locationName} · {data.run.languageName} ·
          {t('ключей')} <span class="app-num">{fmtNum(data.run.total)}</span> · {usd(data.run.costUsd)} · {stateLabels[data.run.state]}
          {#if data.run.stopReason && data.run.id !== live?.id}<span class="text-dn"> · {tx(data.run.stopReason)}</span>{/if}
        </p>
      {/if}
      <form class="flex flex-wrap items-end gap-3 border-b border-line px-3 py-2 text-xs" method="GET" data-sveltekit-keepfocus data-sveltekit-noscroll data-sveltekit-replacestate>
        {#if data.query.scope === 'run' && data.query.runId}<input type="hidden" name="run" value={data.query.runId} />{/if}
        <input type="hidden" name="loc" value={locationCode} />
        <input type="hidden" name="lang" value={languageCode} />
        <input type="hidden" name="sort" value={data.query.sort} />
        <input type="hidden" name="dir" value={data.query.dir} />
        <label class="grid gap-1 text-ink-2"><span>{t('Ключ содержит')}</span><input class="input w-56 max-w-full" name="q" value={data.query.q} maxlength="200" /></label>
        <label class="grid gap-1 text-ink-2"><span>{t('Объём от')}</span><input class="input w-24 app-num" type="number" min="0" name="minVol" value={data.query.minVol ?? ''} /></label>
        <label class="grid gap-1 text-ink-2"><span>{t('Сложность до')}</span><input class="input w-20 app-num" type="number" min="0" max="100" name="kdMax" value={data.query.kdMax ?? ''} /></label>
        <label class="flex h-7 cursor-pointer items-center gap-1.5 text-ink-2" title={t('Сложности нет, когда у DataForSEO нет данных по ключу')}><input type="checkbox" class="accent-acc" name="hideNoKd" value="1" checked={data.query.hideNoKd} />{t('Скрыть без сложности')}</label>
        <button class="btn btn-sec">{t('Применить')}</button>
        {#if filtered}<a class="btn btn-ghost" href={withParams((p) => { for (const key of ['q', 'minVol', 'kdMax', 'hideNoKd']) p.delete(key); })} data-sveltekit-noscroll>{t('Сбросить фильтр')}</a>{/if}
      </form>
      <p class="border-b border-line px-3 py-1 text-[11px] text-ink-3 md:hidden">{t('Таблица прокручивается по горизонтали.')}</p>
      <div class="overflow-x-auto">
        <table class="app-table min-w-[52rem]">
          <caption class="sr-only">{t('Объём поиска, сложность, конкуренция и цена клика по ключам')}</caption>
          <thead><tr>
            <th class="sort-th" aria-sort={sortAria('keyword')}><a href={sortHref('keyword')} data-sveltekit-noscroll>{t('Ключевое слово')}<SortCaret dir={sortDir('keyword')} /></a></th>
            <th class="sort-th num" aria-sort={sortAria('volume')}><a href={sortHref('volume')} data-sveltekit-noscroll>{t('Объём')}<SortCaret dir={sortDir('volume')} /></a></th>
            <th class="sort-th num" aria-sort={sortAria('kd')}><a href={sortHref('kd')} data-sveltekit-noscroll title={t('Сложность ключа по DataForSEO Labs, 0-100')}>{t('Сложность')}<SortCaret dir={sortDir('kd')} /></a></th>
            <th class="sort-th num" aria-sort={sortAria('competition')}><a href={sortHref('competition')} data-sveltekit-noscroll title={t('Конкуренция в Google Ads, 0-100')}>{t('Конкуренция')}<SortCaret dir={sortDir('competition')} /></a></th>
            <th class="sort-th num" aria-sort={sortAria('cpc')}><a href={sortHref('cpc')} data-sveltekit-noscroll>{t('CPC, $')}<SortCaret dir={sortDir('cpc')} /></a></th>
            <th>{t('12 месяцев')}</th>
            <th class="sort-th" aria-sort={sortAria('checked')}><a href={sortHref('checked')} data-sveltekit-noscroll>{t('Проверен')}<SortCaret dir={sortDir('checked')} /></a></th>
          </tr></thead>
          <tbody>
            {#each data.results.rows as row (row.keyword)}
              <tr>
                <td class="min-w-56 max-w-md break-words">{row.keyword}</td>
                <td class="num app-num">{#if row.searchVolume === null}<span class="text-ink-4" title={row.volumeCheckedAt ? t('Google не дал объём по этому ключу') : undefined}>—</span>{:else}{fmtNum(row.searchVolume)}{/if}</td>
                <td class="num app-num">{#if row.keywordDifficulty === null}<span class="text-ink-4">—</span>{:else}{row.keywordDifficulty}{/if}</td>
                <td class="num app-num" title={row.competition ? competitionLabels[row.competition] : undefined}>{#if row.competitionIndex === null}<span class="text-ink-4">—</span>{:else}{row.competitionIndex}{/if}</td>
                <td class="num app-num">{#if row.cpc === null}<span class="text-ink-4">—</span>{:else}{fmtDec(row.cpc, 2)}{/if}</td>
                <td class="w-20">
                  {#if row.monthly.length > 1}
                    <svg viewBox="0 0 64 16" class="block h-4 w-16" preserveAspectRatio="none" role="img" aria-label={trendTitle(row.monthly.slice(-12))}>
                      <title>{trendTitle(row.monthly.slice(-12))}</title>
                      <path d={sparkPath(row.monthly.slice(-12).map(([, v]) => v))} fill="none" stroke={SERIES.impr} stroke-width="1.35" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke" />
                    </svg>
                  {:else}<span class="text-ink-4">—</span>{/if}
                </td>
                <td class="app-num whitespace-nowrap text-ink-3">
                  {#if row.volumeCheckedAt}{isoDate(row.volumeCheckedAt)}{#if row.status === 'partial'}<span class="text-warn"> · {statusLabels.partial}</span>{/if}
                  {:else if row.status}<span class:text-dn={row.status === 'error'}>{statusLabels[row.status]}</span>{:else}—{/if}
                </td>
              </tr>
            {:else}
              <tr><td colspan="7" class="py-5 text-ink-3">
                {#if filtered}{t('Под фильтр ничего не попало. Ослабь условия или сбрось фильтр.')}
                {:else if data.query.scope === 'run'}{t('В этом запуске нет ключей.')}
                {:else}{t('Для этой страны и языка ещё нет сохранённых ключей. Вставь список выше и запусти проверку.')}{/if}
              </td></tr>
            {/each}
          </tbody>
        </table>
      </div>
      <div class="px-3 pb-3"><Pager page={data.results.page} pageCount={data.results.pageCount} total={data.results.total} /></div>
    </section>

    <section class="pane min-w-0" aria-label={t('История запусков')}>
      <div class="pane-head">{t('История запусков')} <span class="aside app-num">{data.history.length}</span></div>
      <p class="border-b border-line px-3 py-1 text-[11px] text-ink-3 md:hidden">{t('Таблица прокручивается по горизонтали.')}</p>
      <div class="overflow-x-auto">
        <table class="app-table min-w-[56rem]">
          <caption class="sr-only">{t('Запуски проверки ключей: страна, язык, число ключей, стоимость и состояние')}</caption>
          <thead><tr><th>{t('Начало')}</th><th>{t('Страна')}</th><th>{t('Язык')}</th><th class="num">{t('Ключей')}</th><th class="num" title={t('С ответом или с ошибкой')}>{t('Обработано')}</th><th class="num">{t('Недавние')}</th><th class="num">{t('Запросов')}</th><th class="num">{t('Стоимость')}</th><th>{t('Состояние')}</th></tr></thead>
          <tbody>
            {#each data.history as entry (entry.id)}
              <tr class:is-selected={data.query.runId === entry.id}>
                <td class="app-num whitespace-nowrap"><a class="text-acc hover:underline" href={withParams((p) => { p.set('run', entry.id); p.set('loc', String(entry.locationCode)); p.set('lang', entry.languageCode); })} data-sveltekit-noscroll aria-label={t('Открыть запуск {time}', { time: dateTime(entry.startedAt) })}>{dateTime(entry.startedAt)}</a></td>
                <td class="whitespace-nowrap">{entry.locationName}</td>
                <td class="whitespace-nowrap">{entry.languageName}</td>
                <td class="num app-num">{fmtNum(entry.total)}</td>
                <td class="num app-num">{fmtNum(entry.done)}/{fmtNum(entry.toCheck)}</td>
                <td class="num app-num">{fmtNum(entry.skippedRecent)}</td>
                <td class="num app-num">{entry.requests}</td>
                <td class="num app-num">{usd(entry.costUsd)}</td>
                <td class="whitespace-nowrap"><span class="badge {entry.state === 'failed' || entry.state === 'interrupted' ? 'badge-bad' : entry.state === 'completed' ? 'badge-ok' : 'badge-muted'}">{stateLabels[entry.state]}</span></td>
              </tr>
            {:else}
              <tr><td colspan="9" class="py-5 text-ink-3">{t('Запусков пока не было. Первый появится здесь после старта проверки.')}</td></tr>
            {/each}
          </tbody>
        </table>
      </div>
    </section>
  </div>
  {#if pollError}<p class="app-errors mt-3" role="alert">{t('Нет связи с сервером:')} {tx(pollError)}{t('. Показаны последние полученные данные.')}</p>{/if}
  <p class="mt-3 text-xs text-ink-3">{t('Ответы DataForSEO хранятся в базе панели: повторный запуск по тем же ключам за выбранный срок их не оплачивает. Прерванная перезапуском проверка не возобновляется сама; при остановке уже отправленный запрос может быть оплачен.')}</p>
</main>

<style>
  progress { appearance: none; border: 0; border-radius: 2px; overflow: hidden; background: rgb(var(--line)); }
  progress::-webkit-progress-bar { background: rgb(var(--line)); }
  progress::-webkit-progress-value { background: rgb(var(--acc)); }
  progress::-moz-progress-bar { background: rgb(var(--acc)); }
</style>
