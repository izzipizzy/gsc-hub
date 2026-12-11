<script lang="ts">
  import { fmtPct } from '$lib/i18n/index.svelte';
  // One figure of the AI summary: value, optional change against the previous
  // period, optional note underneath.
  let { label, value, prev = null, cur = null, note = '' }: {
    label: string; value: string; prev?: number | null; cur?: number | null; note?: string;
  } = $props();
  const delta = $derived(prev !== null && cur !== null && prev > 0 ? (cur - prev) / prev : null);
</script>

<div class="bg-pane p-3">
  <div class="text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-3">{label}</div>
  <div class="mt-0.5 flex items-baseline gap-2">
    <span class="app-num pii text-[18px] font-semibold text-ink">{value}</span>
    {#if delta !== null}
      <span class="chip {delta > 0 ? 'chip-up' : delta < 0 ? 'chip-dn' : 'chip-flat'}">{delta > 0 ? '+' : delta < 0 ? '−' : ''}{fmtPct(Math.abs(delta))}</span>
    {/if}
  </div>
  {#if note}<div class="mt-0.5 text-[11.5px] text-ink-3">{note}</div>{/if}
</div>
