<script lang="ts">
  import { t } from '$lib/i18n/index.svelte';
  import type { MessageKey } from '$lib/i18n/messages';

  export type AiType = 'web' | 'webMultimodal' | 'discover';
  let { value, onpick }: { value: AiType; onpick: (v: AiType) => void } = $props();
  const TYPES: { id: AiType; label: MessageKey; title: MessageKey }[] = [
    { id: 'web', label: 'Поиск', title: 'AI Overviews и AI Mode в обычном поиске' },
    { id: 'webMultimodal', label: 'Мультимодальный', title: 'AI в поиске по картинке и с камеры' },
    { id: 'discover', label: 'Discover', title: 'Генеративные блоки в Discover' }
  ];
</script>

<div class="app-segmented" role="group" aria-label={t('Тип AI-данных')}>
  {#each TYPES as it (it.id)}
    <a
      href="?type={it.id}"
      class:is-active={value === it.id}
      aria-current={value === it.id ? 'true' : undefined}
      title={t(it.title)}
      onclick={(e) => { e.preventDefault(); onpick(it.id); }}
    >{t(it.label)}</a>
  {/each}
</div>
