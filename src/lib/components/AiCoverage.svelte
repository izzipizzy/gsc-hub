<script lang="ts">
  import { t, fmtDay } from '$lib/i18n/index.svelte';
  // What part of the chosen period has AI data. Search Console keeps it from
  // 18 May 2026; before that the API answers "no rows", which is not "no AI".
  type Win = { startDate: string; endDate: string; requestedStart: string; coverage: 'full' | 'partial' | 'none' };
  let { current, comparable }: { current: Win; comparable: boolean } = $props();
  const full = { year: 'numeric', month: 'short', day: 'numeric' } as const;
</script>

{#if current.coverage === 'none'}
  <p class="border-b border-line px-3 py-2 text-[12.5px] text-ink-2">{t('Период целиком раньше 18 мая 2026 — AI-данных за него в Search Console нет. Выберите более короткий период.')}</p>
{:else if current.coverage === 'partial'}
  <p class="border-b border-line px-3 py-2 text-[12.5px] text-ink-2">{t('AI-данные есть с 18 мая 2026, поэтому цифры — за {from} – {to}, а не за весь период.', { from: fmtDay(current.startDate, full), to: fmtDay(current.endDate, full) })}</p>
{:else if !comparable}
  <p class="border-b border-line px-3 py-2 text-[12.5px] text-ink-3">{t('Предыдущий период начинается раньше 18 мая 2026 — сравнение не показываем.')}</p>
{/if}
