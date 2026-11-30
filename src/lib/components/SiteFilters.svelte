<script lang="ts">
  import { t, tx, plural } from '$lib/i18n/index.svelte';
  import { page } from '$app/state';
  import { goto, invalidateAll } from '$app/navigation';
  import { createGroup, deleteGroup, placeUnder, renameGroup } from './siteGroupsApi';

  // Account and group filters. Like the search they run on the server and live in
  // the URL (?account=, ?group=); changing one starts again from page 1.
  let {
    accounts,
    groups,
    filter
  }: {
    accounts: { id: string; label: string; sites: number }[];
    groups: { id: number; name: string; sites: number }[];
    filter: { account: string | null; group: number | null };
  } = $props();

  function setParam(name: 'account' | 'group', value: string) {
    const url = new URL(page.url);
    if (value) url.searchParams.set(name, value);
    else url.searchParams.delete(name);
    url.searchParams.delete('page');
    goto(url, { keepFocus: true, noScroll: true });
  }

  const uid = $props.id();
  let anchor = $state<HTMLButtonElement>();
  let popup = $state<HTMLDivElement>();
  let placement = $state('');
  let busy = $state(false);
  let err = $state<string | null>(null);
  let newName = $state('');
  let editing = $state<number | null>(null);
  let editName = $state('');

  function openManage() {
    if (!anchor || !popup) return;
    if (popup.matches(':popover-open')) return popup.hidePopover();
    err = null;
    editing = null;
    placement = placeUnder(anchor, 280);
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

  function create(ev: SubmitEvent) {
    ev.preventDefault();
    const name = newName.trim();
    if (name) run(async () => { await createGroup(name); newName = ''; });
  }
  function saveRename(ev: SubmitEvent, id: number) {
    ev.preventDefault();
    run(async () => { await renameGroup(id, editName); editing = null; });
  }
  function remove(g: { id: number; name: string }) {
    if (!confirm(t('Удалить группу «{name}»? Сайты останутся, пропадёт только группа.', { name: g.name }))) return;
    run(async () => {
      await deleteGroup(g.id);
      if (filter.group === g.id) setParam('group', '');
    });
  }
</script>

<div class="flex flex-wrap items-center gap-2">
  {#if accounts.length > 1 || filter.account}
    <label class="flex items-center gap-1.5">
      <span class="text-xs text-ink-3">{t('Аккаунт')}</span>
      <select class="input pii h-7 max-w-56 text-xs" value={filter.account ?? ''} onchange={(ev) => setParam('account', ev.currentTarget.value)}>
        <option value="">{t('Все аккаунты')}</option>
        {#each accounts as a (a.id)}
          <option value={a.id}>{a.label} · {a.sites}</option>
        {/each}
      </select>
    </label>
  {/if}
  <label class="flex items-center gap-1.5">
    <span class="text-xs text-ink-3">{t('Группа')}</span>
    <select class="input h-7 max-w-56 text-xs" value={filter.group ? String(filter.group) : ''} onchange={(ev) => setParam('group', ev.currentTarget.value)}>
      <option value="">{t('Все сайты')}</option>
      {#each groups as g (g.id)}
        <option value={String(g.id)}>{g.name} · {g.sites}</option>
      {/each}
    </select>
  </label>
  <button bind:this={anchor} type="button" class="btn btn-ghost btn-sm" onclick={openManage} aria-haspopup="true" aria-controls="{uid}-manage">
    {t('Группы…')}
  </button>
</div>

<div bind:this={popup} id="{uid}-manage" popover="auto" style={placement} class="overflow-y-auto rounded-sm border border-line bg-pane p-2 text-xs text-ink shadow-pop">
  <div class="mb-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-3">{t('Группы сайтов')}</div>
  {#if groups.length === 0}
    <p class="mb-1.5 text-ink-3">{t('Групп пока нет. Создайте группу здесь, а сайты добавляйте кнопкой с папкой у сайта.')}</p>
  {:else}
    <ul class="mb-1.5 flex flex-col gap-0.5">
      {#each groups as g (g.id)}
        <li class="flex items-center gap-1.5 rounded-xs px-1 py-0.5 hover:bg-sunk">
          {#if editing === g.id}
            <form class="flex min-w-0 flex-1 gap-1" onsubmit={(ev) => saveRename(ev, g.id)}>
              <input class="input h-6 min-w-0 flex-1 text-xs" maxlength="60" bind:value={editName} disabled={busy} />
              <button class="btn btn-sec btn-sm" disabled={busy || !editName.trim()}>{t('Сохранить')}</button>
              <button type="button" class="btn btn-ghost btn-sm" onclick={() => (editing = null)}>{t('Отмена')}</button>
            </form>
          {:else}
            <span class="min-w-0 flex-1 truncate">{g.name}</span>
            <span class="font-mono text-[11px] text-ink-3">{plural('сайт', g.sites)}</span>
            <button type="button" class="btn btn-ghost btn-sm" disabled={busy} onclick={() => { editing = g.id; editName = g.name; }}>{t('Переименовать')}</button>
            <button type="button" class="btn btn-ghost btn-sm text-dn" disabled={busy} onclick={() => remove(g)}>{t('Удалить')}</button>
          {/if}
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
