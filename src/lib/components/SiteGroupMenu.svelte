<script lang="ts">
  import { t, tx } from '$lib/i18n/index.svelte';
  import { invalidateAll } from '$app/navigation';
  import { addToGroup, createGroup, placeUnder, removeFromGroup } from './siteGroupsApi';

  // Per-site "groups" button: tick the groups this site belongs to, or start a new one.
  let {
    siteUrl,
    groups,
    memberOf
  }: { siteUrl: string; groups: { id: number; name: string }[]; memberOf: number[] } = $props();

  const uid = $props.id();
  let anchor = $state<HTMLButtonElement>();
  let popup = $state<HTMLDivElement>();
  let placement = $state('');
  let busy = $state(false);
  let err = $state<string | null>(null);
  let newName = $state('');

  function open(ev: MouseEvent) {
    ev.stopPropagation();
    if (!anchor || !popup) return;
    if (popup.matches(':popover-open')) return popup.hidePopover();
    err = null;
    placement = placeUnder(anchor);
    popup.showPopover();
  }

  async function run(fn: () => Promise<unknown>) {
    busy = true;
    err = null;
    try {
      await fn();
      await invalidateAll();
    } catch (e) {
      err = (e as Error).message;
    } finally {
      busy = false;
    }
  }

  const toggle = (id: number, on: boolean) => run(() => (on ? addToGroup(id, [siteUrl]) : removeFromGroup(id, [siteUrl])));

  function create(ev: SubmitEvent) {
    ev.preventDefault();
    const name = newName.trim();
    if (!name) return;
    run(async () => {
      const g = await createGroup(name);
      await addToGroup(g.id, [siteUrl]);
      newName = '';
    });
  }
</script>

<button
  bind:this={anchor}
  type="button"
  class="btn btn-ghost btn-sm btn-icon {memberOf.length ? 'text-acc hover:text-acc' : 'text-ink-3'}"
  onclick={open}
  title={memberOf.length ? t('Группы: {names}', { names: groups.filter((g) => memberOf.includes(g.id)).map((g) => g.name).join(', ') }) : t('Добавить в группу')}
  aria-haspopup="true"
  aria-controls="{uid}-groups"
>
  <svg viewBox="0 0 16 16" fill={memberOf.length ? 'currentColor' : 'none'} stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><path d="M1.75 4.25v8h12.5v-6.5H7.5L6 4.25z" /></svg>
</button>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div
  bind:this={popup}
  id="{uid}-groups"
  popover="auto"
  style={placement}
  class="overflow-y-auto rounded-sm border border-line bg-pane p-2 text-xs text-ink shadow-pop"
  onclick={(ev) => ev.stopPropagation()}
>
  <div class="mb-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-3">{t('Группы сайта')}</div>
  {#if groups.length === 0}
    <p class="mb-1.5 text-ink-3">{t('Групп пока нет — создайте первую.')}</p>
  {:else}
    <ul class="mb-1.5 flex flex-col">
      {#each groups as g (g.id)}
        <li>
          <label class="flex cursor-pointer items-center gap-2 rounded-xs px-1 py-1 hover:bg-sunk">
            <input type="checkbox" checked={memberOf.includes(g.id)} disabled={busy} onchange={(ev) => toggle(g.id, ev.currentTarget.checked)} />
            <span class="truncate">{g.name}</span>
          </label>
        </li>
      {/each}
    </ul>
  {/if}
  <form class="flex gap-1.5 border-t border-line-soft pt-1.5" onsubmit={create}>
    <input class="input h-6 min-w-0 flex-1 text-xs" placeholder={t('Новая группа')} maxlength="60" bind:value={newName} disabled={busy} />
    <button class="btn btn-sec btn-sm" disabled={busy || !newName.trim()}>{t('Создать')}</button>
  </form>
  {#if err}<p class="mt-1.5 text-err">{tx(err)}</p>{/if}
</div>
