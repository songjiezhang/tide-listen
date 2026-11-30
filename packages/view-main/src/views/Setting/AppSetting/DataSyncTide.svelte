<script lang="ts">
  import { onMount } from 'svelte'
  import { t } from '@/plugins/i18n'
  import TitleContent from '../components/TitleContent.svelte'
  import { showSimpleConfirmModal } from '@/components/apis/dialog'
  import { ipc } from '@/shared/ipc/ipc'

  let info = $state<AnyListen.IPCSync.TideState>()
  let url = $state('')
  let code = $state('')
  let working = $state(false)
  let feedback = $state('')
  let migration = $state<NonNullable<AnyListen.IPCSync.TideState['preview']>>()

  onMount(() => {
    const refresh = async () => {
      if (working) return
      try { info = await ipc.tideSync({ action: 'status' }) }
      catch { /* The desktop IPC may still be connecting. */ }
    }
    void refresh()
    const timer = setInterval(refresh, 3000)
    return () => clearInterval(timer)
  })

  async function apply(options: AnyListen.IPCSync.TideOptions) {
    if (working) return
    working = true
    feedback = ''
    try {
      const next = await ipc.tideSync(options)
      info = next
      if (options.action === 'pair') code = ''
      if (options.action === 'preview') migration = next.preview
      if (options.action === 'start' || options.action === 'migrate' || options.action === 'disconnect') migration = undefined
    } catch (error) {
      feedback = error instanceof Error ? error.message : String(error)
    } finally {
      working = false
    }
  }

  async function startWith(mode: AnyListen.IPCSync.TideStartMode, confirmText: string) {
    if (await showSimpleConfirmModal(confirmText)) {
      await apply({ action: 'start', mode })
    }
  }

  async function runMigration(mode: AnyListen.IPCSync.TideMigrationMode) {
    if (!migration) return
    const target = migration.direction === 'webdav_to_tide' ? '汐听同步' : 'WebDAV'
    const tip = mode === 'overwrite'
      ? `先保存本机备份，再用预览中的歌单覆盖「${target}」？`
      : `先保存本机备份，并将预览中的歌单合并到「${target}」？`
    if (await showSimpleConfirmModal(tip)) {
      await apply({ action: 'migrate', preview: migration.id, mode })
    }
  }
</script>

<TitleContent name="汐听同步服务">
  <div class="sync-controls">
    {#if !info?.account}
      <form onsubmit={(event) => { event.preventDefault(); void apply({ action: 'pair', url, code }) }}>
        <label>服务器地址 <input type="url" placeholder="https://sync.example.com" bind:value={url} required /></label>
        <label>一次性配对码 <input type="text" autocomplete="off" spellcheck="false" bind:value={code} required /></label>
        <button disabled={working}>配对</button>
      </form>
    {:else}
      <p>{info.account} · {info.url}</p>
      {#if !info.started}
        <p class="hint">请选择首次同步方式（与下方 WebDAV 同步相互独立）：</p>
        <div class="actions">
          <button disabled={working} onclick={() => void startWith('remote_to_local', '用云端歌单覆盖本机歌单，并开启汐听同步？本机现有歌单将被替换。')}>从云端覆盖到本地</button>
          <button disabled={working} onclick={() => void startWith('local_to_remote', '用本机歌单覆盖云端歌单，并开启汐听同步？云端现有歌单将被替换。')}>本地覆盖云端</button>
          <button disabled={working} onclick={() => void startWith('merge', '将本机歌单与云端歌单合并，并开启汐听同步？')}>合并歌单</button>
          <button disabled={working} onclick={async () => {
            if (await showSimpleConfirmModal('断开此设备的汐听同步？')) void apply({ action: 'disconnect' })
          }}>断开连接</button>
        </div>
      {:else}
        <div class="actions">
          <button disabled={working} onclick={() => apply({ action: 'sync' })}>立即同步</button>
          <button disabled={working} onclick={async () => {
            if (await showSimpleConfirmModal('断开此设备的汐听同步？')) void apply({ action: 'disconnect' })
          }}>断开连接</button>
        </div>
      {/if}
      <div class="actions">
        <button disabled={working} onclick={() => apply({ action: 'preview', direction: 'webdav_to_tide' })}>从 WebDAV 迁移到汐听同步</button>
        <button disabled={working} onclick={() => apply({ action: 'preview', direction: 'tide_to_webdav' })}>从汐听同步迁移到 WebDAV</button>
      </div>
      {#if migration}
        <div class="preview">
          <strong>{migration.direction === 'webdav_to_tide' ? '迁移预览（WebDAV → 汐听同步）' : '迁移预览（汐听同步 → WebDAV）'}</strong>
          <ul>{#each migration.lists as list}<li>{list.name} · {list.count} 首</li>{/each}</ul>
          <div class="actions">
            <button disabled={working} onclick={() => void runMigration('merge')}>备份并合并迁移</button>
            <button disabled={working} onclick={() => void runMigration('overwrite')}>备份并覆盖目标</button>
            <button disabled={working} onclick={() => { migration = undefined }}>取消</button>
          </div>
        </div>
      {/if}
      {#if info.started}
        <label class="check">
          <input type="checkbox" checked={info.sources} disabled={working} onchange={(event) => void apply({ action: 'sources', enabled: event.currentTarget.checked })} />
          {$t('settings.dataSync.tide_sources_enable')}
        </label>
      {/if}
      {#if info.pendingSources && info.pendingRevision !== undefined}
        <div class="preview">
          <strong>服务器音源待确认</strong>
          <p>{$t('settings.dataSync.tide_sources_review')}</p>
          <ul>{#each info.pendingSources as source}<li>{source.name} · {source.enabled ? '启用' : '停用'}</li>{/each}</ul>
          <button disabled={working} onclick={async () => {
            const revision = info?.pendingRevision
            if (revision !== undefined && await showSimpleConfirmModal('信任此配对账号并应用服务器音源？后续音源变更会自动同步。')) {
              void apply({ action: 'approve', revision })
            }
          }}>确认并应用音源</button>
        </div>
      {/if}
    {/if}
    <p role="status">{working ? '正在处理…' : feedback || info?.message || ''}</p>
  </div>
</TitleContent>

<style>
  .sync-controls, form { display: grid; gap: 10px; justify-items: start; }
  label { display: grid; gap: 5px; }
  label.check, .actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
  input:not([type='checkbox']), button { font: inherit; color: inherit; background: transparent; border: 1px solid currentColor; border-radius: 8px; padding: 6px 10px; }
  input[type='url'] { width: min(32rem, 68vw); }
  button:disabled { opacity: .55; }
  .preview { padding: 12px; border: 1px solid #8274aa70; border-radius: 8px; display: grid; gap: 8px; }
  .preview ul { max-height: 15rem; overflow: auto; }
  .hint { margin: 0; opacity: .8; font-size: .92em; }
</style>
