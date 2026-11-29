<script lang="ts">
  import { t } from '@/plugins/i18n'
  import TitleContent from '../components/TitleContent.svelte'
  import Btn from '@/components/base/Btn.svelte'
  import { onMount } from 'svelte'
  import { clearCache, getCacheSize } from '@/shared/ipc/app'
  import { sizeFormate } from '@/shared'
  import { showNotify } from '@/components/apis/notify'
  import { useSettingValue } from '@/modules/setting/reactive.svelte'
  import { updateSetting } from '@/modules/setting/store/action'

  let resourceCacheSize = $state('0 B')
  let clearing = $state(false)
  const limit = useSettingValue('common.cacheLimitMb')
  let draft = $derived(limit.val)
  let limitLabel = $derived(draft % 1024 === 0 ? `${draft / 1024} GB` : `${draft} MB`)

  const saveLimit = async (mb: number) => {
    try {
      await updateSetting({ 'common.cacheLimitMb': mb })
      resourceCacheSize = sizeFormate(await getCacheSize())
    } catch (error) {
      draft = limit.val
      showNotify((error as Error).message)
    }
  }

  onMount(() => {
    let mounted = true
    void getCacheSize().then((size) => {
      if (!mounted) return
      resourceCacheSize = sizeFormate(size)
    })

    return () => {
      mounted = false
    }
  })
</script>

<TitleContent name={$t('settings.other.resource_cache')}>
  <div class="settings-item-content">
    <div class="gap-top">
      {#if import.meta.env.VITE_IS_DESKTOP}
        <label class="cache-limit">
          <span>{$t('settings.other.resource_cache_limit')} · {limitLabel}</span>
          <input type="range" min="246" max="5120" step="1" bind:value={draft} aria-valuetext={limitLabel}
            onchange={(event) => void saveLimit(event.currentTarget.valueAsNumber)} />
          <small>246 MB – 5 GB</small>
        </label>
      {/if}
      <p class="p">{$t('settings.other.resource_cache_label')}{resourceCacheSize}</p>
      <p class="p">
        <Btn
          min
          disabled={clearing}
          onclick={async () => {
            clearing = true
            try {
              await clearCache()
              resourceCacheSize = sizeFormate(await getCacheSize())
              showNotify($t('settings.other.clear_cache_success'))
            } catch (err) {
              showNotify($t('settings.other.clear_cache_failed', { msg: (err as Error).message }))
            } finally {
              clearing = false
            }
          }}
        >
          {$t('settings.other.clear_cache')}
        </Btn>
      </p>
    </div>
  </div>
</TitleContent>

<style>
  .cache-limit {
    display: grid;
    max-width: 20rem;
    gap: 0.4rem;
    margin-bottom: 0.75rem;
  }
  .cache-limit input { width: 100%; accent-color: var(--color-primary); }
</style>
