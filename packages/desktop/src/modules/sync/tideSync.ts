import fs from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { safeStorage } from 'electron'
import { extensionEvent } from '@any-listen/app/modules/extension'
import { LX_SOURCE_LOADER } from '@any-listen/common/command'
import {
  getSyncWebDAVState,
  readWebDAVListSnapshot,
  syncWebDAVEvent,
  writeWebDAVListMigration,
} from '@any-listen/app/modules/sync'
import { applySyncedMusicList, onMusicListAction } from '@any-listen/app/modules/musicList'
import { workers } from '@any-listen/app/modules/worker'

import { appState } from '@/app'

import { mergeLibrary, sameValue } from './mergeLibrary'

type Library = AnyListen.List.ListDataFull
type Source = AnyListen.IPCSync.TideSource
type StartMode = AnyListen.IPCSync.TideStartMode
type MigrationDirection = AnyListen.IPCSync.TideMigrationDirection
type MigrationMode = AnyListen.IPCSync.TideMigrationMode
type Kind = 'lists' | 'sources'
type Revisions = Partial<Record<Kind, number>>
interface Snapshot<T> { revision: number; data: T | null }
interface Connection {
  url: string
  token: string
  account: string
  library: string
  started: boolean
  sources: boolean
  sourcesTrusted?: boolean
  listRevision?: number
  sourceRevision?: number
  sourceHash?: string
}
interface Preview {
  id: string
  direction: MigrationDirection
  data: Library
}

let connection: Connection | undefined
let base: Library | undefined
let preview: Preview | undefined
let timer: ReturnType<typeof setTimeout> | undefined
let message = ''
let pendingSources: Array<{ name: string; enabled: boolean }> | undefined
let pendingRevision: number | undefined
let inProgress: Promise<unknown> | undefined
let watching: AbortController | undefined
const dirty = new Set<Kind>()
const retries = new Map<Kind, ReturnType<typeof setTimeout>>()

const fileName = () => join(appState.dataPath, 'tidelisten-sync.json')
const digest = (sources: Source[]) => {
  return createHash('sha256').update(JSON.stringify(sources.map(({ script, name, url, enabled }) => [script.trim(), name, url, enabled]))).digest('hex')
}
class SyncError extends Error {
  constructor(readonly status: number, text: string) { super(text) }
}

function serverUrl(text: string) {
  const url = new URL(text.trim())
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname))) ||
      url.username || url.password || url.hash || url.search || !/^\/(?:login\/?|admin\/?)?$/.test(url.pathname)) {
    throw Error('请输入同步服务的 HTTPS 地址')
  }
  return url.origin
}

async function request<T>(
  url: string, path: string, method = 'GET', token?: string, body?: unknown, signal = AbortSignal.timeout(18000)
): Promise<T> {
  const response = await fetch(url + '/api/v1/' + path, {
    method,
    redirect: 'error',
    signal,
    headers: {
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }).catch(() => { throw Error('无法连接同步服务，请检查地址和网络') })
  const result = await response.json().catch(() => {
    throw Error('同步服务响应无效')
  }) as T & { error?: string }
  if (!response.ok) throw new SyncError(response.status, result.error || '同步请求失败')
  return result
}
const get = <T>(scope: Connection, kind: string) => request<Snapshot<T>>(scope.url, kind, 'GET', scope.token)
const put = (scope: Connection, kind: string, revision: number, data: unknown) =>
  request<{ revision: number }>(scope.url, kind, 'PUT', scope.token, { revision, data, operation: randomUUID() })

async function save() {
  const path = fileName()
  const value = connection
    ? { connection: { ...connection, token: safeStorage.encryptString(connection.token).toString('base64') }, base }
    : {}
  await fs.writeFile(path + '.tmp', JSON.stringify(value), { mode: 0o600 })
  await fs.rename(path + '.tmp', path)
}

function stopWatching() {
  watching?.abort()
  watching = undefined
  if (timer) clearTimeout(timer)
}

function schedule(delay = 0) {
  stopWatching()
  if (!connection?.started || inProgress) return
  timer = setTimeout(() => { void syncInBackground() }, delay)
}

function queue(kind: Kind) {
  if (!connection?.started || (kind === 'sources' && !connection.sources)) return
  clearRetry(kind)
  dirty.add(kind)
  schedule(800)
}

function clearRetry(kind: Kind) {
  const retry = retries.get(kind)
  if (retry) clearTimeout(retry)
  retries.delete(kind)
}

function retryKind(scope: Connection, kind: Kind) {
  clearRetry(kind)
  retries.set(kind, setTimeout(() => {
    if (connection === scope) queue(kind)
  }, 15000))
}

async function syncInBackground() {
  const scope = connection
  if (!scope?.started || inProgress) return
  if (dirty.size) {
    let failed = false
    const kinds = [...dirty]
    inProgress = (async () => {
      for (const kind of kinds) {
        dirty.delete(kind)
        try {
          if (kind === 'lists') await syncLists(scope)
          else if (scope.sources) await syncSources(scope)
        } catch (error) {
          if (!dirty.has(kind)) retryKind(scope, kind)
          message = error instanceof Error ? error.message : String(error)
          failed = true
        }
      }
    })()
    try {
      await inProgress
      if (!failed) message = '同步已完成'
    } finally {
      inProgress = undefined
      schedule()
    }
    return
  }

  const since = new URLSearchParams()
  if (!retries.has('lists')) since.set('lists', String(scope.listRevision ?? -1))
  if (scope.sources && !retries.has('sources')) since.set('sources', String(pendingRevision ?? scope.sourceRevision ?? -1))
  if (!since.size) return
  const controller = new AbortController()
  watching = controller
  let delay = 0
  try {
    const latest = await request<Revisions>(scope.url, 'changes?' + since.toString(), 'GET', scope.token,
      undefined, AbortSignal.any([controller.signal, AbortSignal.timeout(28000)]))
    if (watching !== controller) return
    for (const kind of ['lists', 'sources'] as const) {
      if (typeof latest[kind] === 'number' && latest[kind] !== Number(since.get(kind))) dirty.add(kind)
    }
  } catch (error) {
    if (watching !== controller) return
    message = error instanceof SyncError && error.status === 404
      ? '请更新同步服务以接收远端变更'
      : error instanceof Error ? error.message : String(error)
    delay = 15000
  } finally {
    if (watching === controller) schedule(delay)
  }
}

export async function startTideSync() {
  try {
    const saved = JSON.parse(await fs.readFile(fileName(), 'utf8')) as { connection?: Connection; base?: Library }
    if (saved.connection) connection = {
      ...saved.connection,
      // Before first-review consent was stored, a revision was saved only after a successful sync.
      sourcesTrusted: saved.connection.sourcesTrusted ?? (saved.connection.sources && saved.connection.sourceRevision !== undefined),
      token: safeStorage.decryptString(Buffer.from(saved.connection.token, 'base64')),
    }
    base = saved.base
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') message = '读取配对凭据失败，请重新配对'
  }
  onMusicListAction(async (action, isRemote) => {
    if (!isRemote && !(action.action === 'list_update' && action.data.sync)) queue('lists')
  })
  extensionEvent.on('extensionEvent', (event) => {
    if (event.action === 'extenstionSettingUpdated' && event.data.id === LX_SOURCE_LOADER &&
        event.data.keys.some((key) => key === 'importedScriptSources' || key === 'enabledScripts')) queue('sources')
  })
  if (connection?.started) {
    if (!base || !sameValue(base, await workers.dbService.getAllListData())) dirty.add('lists')
    if (connection.sources) {
      try {
        if (connection.sourceHash !== digest(await workers.extensionService.exportTideSources())) dirty.add('sources')
      } catch { /* Keep playlist sync available while the extension is disabled. */ }
    }
    schedule()
  }
}

async function applyLocalLibrary(target: Library) {
  for (let round = 0; round < 5; round++) {
    const latest = await workers.dbService.getAllListData()
    if (sameValue(latest, target)) return
    if (await applySyncedMusicList(latest, target)) return
  }
  throw Error('本机歌单正在编辑，请稍后重试')
}

async function syncLists(scope: Connection, mode?: StartMode, migrating?: Library) {
  if (mode === 'remote_to_local') {
    const remote = await get<Library>(scope, 'lists')
    if (!remote.data) throw Error('云端暂无歌单数据，请选择「本地覆盖云端」或「合并歌单」')
    await applyLocalLibrary(remote.data)
    base = remote.data
    scope.listRevision = remote.revision
    await save()
    return
  }
  if (mode === 'local_to_remote') {
    for (let attempt = 0; attempt < 5; attempt++) {
      const remote = await get<Library>(scope, 'lists')
      const local = await workers.dbService.getAllListData()
      if (migrating && !sameValue(local, migrating)) throw Error('歌单已变更，请重新预览迁移')
      let revision = remote.revision
      if (!sameValue(local, remote.data)) {
        try { revision = (await put(scope, 'lists', revision, local)).revision }
        catch (error) {
          if (error instanceof SyncError && error.status === 409) continue
          throw error
        }
      }
      base = local
      scope.listRevision = revision
      if (!sameValue(await workers.dbService.getAllListData(), local)) dirty.add('lists')
      await save()
      return
    }
    throw Error('歌单正在被其他设备修改，请稍后重试')
  }
  const mergeBase = mode === 'merge' ? undefined : base
  for (let attempt = 0; attempt < 5; attempt++) {
    const remote = await get<Library>(scope, 'lists')
    const local = await workers.dbService.getAllListData()
    if (migrating && !sameValue(local, migrating)) throw Error('歌单已变更，请重新预览迁移')
    const merged = mergeLibrary(mergeBase, local, remote.data)
    let revision = remote.revision
    if (!sameValue(merged, remote.data)) {
      try { revision = (await put(scope, 'lists', revision, merged)).revision }
      catch (error) {
        if (error instanceof SyncError && error.status === 409) continue
        throw error
      }
    }
    // Keep edits made while the remote request was in flight.
    for (let round = 0; round < 5; round++) {
      const latest = await workers.dbService.getAllListData()
      const applied = mergeLibrary(local, latest, merged)
      if (!sameValue(latest, applied) && !(await applySyncedMusicList(latest, applied))) continue
      base = merged
      scope.listRevision = revision
      if (!sameValue(applied, merged)) dirty.add('lists')
      await save()
      return
    }
    throw Error('本机歌单正在编辑，请稍后重试')
  }
  throw Error('歌单正在被其他设备修改，请稍后重试')
}

async function syncSources(scope: Connection, approve?: number) {
  const remote = await get<Source[]>(scope, 'sources')
  if (!Number.isSafeInteger(remote.revision) || remote.revision < 0 ||
      !(Array.isArray(remote.data) || (remote.revision === 0 && remote.data === null))) {
    throw Error('服务器音源列表格式无效')
  }
  if (approve !== undefined && (scope.sourcesTrusted || approve !== pendingRevision || approve !== remote.revision)) {
    throw Error('服务器音源已变更，请重新查看')
  }
  if (!scope.sourcesTrusted && approve === undefined && remote.revision > 0 && remote.data) {
    pendingRevision = remote.revision
    pendingSources = remote.data.map(({ name, enabled }) => ({ name, enabled }))
    return
  }

  const local = await workers.extensionService.exportTideSources()
  let localHash = digest(local)
  let revision = remote.revision
  const sameSources = remote.data !== null && digest(remote.data) === localHash
  if (!sameSources) {
    if (remote.data && revision > 0 && (approve !== undefined || revision !== scope.sourceRevision)) {
      await workers.extensionService.installTideSources(remote.data)
      localHash = digest(await workers.extensionService.exportTideSources())
    } else if (scope.sourceHash !== localHash && (local.length > 0 || remote.data)) {
      revision = (await put(scope, 'sources', revision, local)).revision
    }
  }
  scope.sourceHash = localHash
  scope.sourceRevision = revision
  scope.sourcesTrusted = true
  pendingRevision = undefined
  pendingSources = undefined
  await save()
}

export const isTideSyncActive = () => Boolean(connection?.started)
const state = (): AnyListen.IPCSync.TideState => ({
  url: connection?.url, account: connection?.account, started: connection?.started ?? false,
  sources: connection?.sources ?? false, message, pendingSources, pendingRevision,
})

async function migrateToTide(scope: Connection, sourceData: Library, mode: MigrationMode) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const remote = await get<Library>(scope, 'lists')
    const target = mode === 'overwrite' || !remote.data
      ? sourceData
      : mergeLibrary(undefined, sourceData, remote.data)
    let revision = remote.revision
    if (!sameValue(target, remote.data)) {
      try { revision = (await put(scope, 'lists', revision, target)).revision }
      catch (error) {
        if (error instanceof SyncError && error.status === 409) continue
        throw error
      }
    }
    await applyLocalLibrary(target)
    base = target
    scope.listRevision = revision
    scope.started = true
    await save()
    return
  }
  throw Error('歌单正在被其他设备修改，请稍后重试')
}

function webdavConfig() {
  const url = appState.appSetting['sync.webdav.url']
  const username = appState.appSetting['sync.webdav.username']
  const password = appState.appSetting['sync.webdav.password']
  const path = appState.appSetting['sync.webdav.path']
  if (!url || !username || !path) {
    throw Error('请先在下方 WebDAV 设置中填写服务地址、用户名和存储目录')
  }
  return { url, username, password, path }
}

async function waitForWebDAVIdle() {
  const current = getSyncWebDAVState()
  if (current.status === 'idle' || current.status === 'error') return
  await new Promise<void>((resolve, reject) => {
    const done = (error?: Error) => {
      clearTimeout(timeout)
      syncWebDAVEvent.off('statusChanged', change)
      if (error) reject(error)
      else resolve()
    }
    const change = (status: AnyListen.IPCSync.SyncState['webdav']) => {
      if (status.status === 'idle' || status.status === 'error') done()
    }
    const timeout = setTimeout(() => done(Error('等待 WebDAV 同步超时')), 90000)
    syncWebDAVEvent.on('statusChanged', change)
    const latest = getSyncWebDAVState()
    if (latest.status === 'idle' || latest.status === 'error') done()
  })
}

function summarizeLists(data: Library) {
  return [data.loveList, data.defaultList, ...data.userList].map(({ id, name, list }) => ({
    name: id === 'love' ? '我喜欢' : id === 'default' ? '试听列表' : name,
    count: list.length,
  }))
}

async function writeBackup(prefix: string, data: Library) {
  const file = join(appState.dataPath, 'sync-migration-backups', `${prefix}-${Date.now()}-${randomUUID().slice(0, 8)}.json`)
  await fs.mkdir(dirname(file), { recursive: true })
  await fs.writeFile(file, JSON.stringify({ songlist: { version: 1, data } }), { flag: 'wx', mode: 0o600 })
  return file
}

async function operation(options: AnyListen.IPCSync.TideOptions): Promise<AnyListen.IPCSync.TideState> {
  const scope = connection
  switch (options.action) {
    case 'status': return state()
    case 'pair': {
      if (scope) throw Error('请先断开当前同步账号')
      if (!safeStorage.isEncryptionAvailable()) throw Error('系统凭据加密不可用')
      const url = serverUrl(options.url)
      const paired = await request<Pick<Connection, 'token' | 'account' | 'library'>>(url, 'pair', 'POST', undefined, {
        code: options.code, name: '汐听桌面 · ' + hostname(),
      })
      connection = { ...paired, url, started: false, sources: false, sourcesTrusted: false }
      base = undefined
      preview = undefined
      message = '已配对，请选择首次同步方式'
      await save()
      break
    }
    case 'disconnect':
      connection = undefined
      dirty.clear()
      clearRetry('lists')
      clearRetry('sources')
      base = undefined
      preview = undefined
      pendingSources = undefined
      pendingRevision = undefined
      message = '已断开同步服务'
      await save()
      break
    case 'preview': {
      if (!scope) throw Error('请先配对汐听同步服务')
      const direction: MigrationDirection = options.direction ?? 'webdav_to_tide'
      if (!['webdav_to_tide', 'tide_to_webdav'].includes(direction)) throw Error('迁移方向无效')
      const webdav = webdavConfig()
      if (direction === 'webdav_to_tide') {
        const data = await readWebDAVListSnapshot(webdav)
        if (!data) throw Error('WebDAV 远端暂无歌单数据')
        preview = { id: randomUUID(), direction, data }
        return { ...state(), preview: { id: preview.id, direction, lists: summarizeLists(data) } }
      }
      const remote = await get<Library>(scope, 'lists')
      if (!remote.data) throw Error('汐听同步云端暂无歌单数据')
      preview = { id: randomUUID(), direction, data: remote.data }
      return { ...state(), preview: { id: preview.id, direction, lists: summarizeLists(remote.data) } }
    }
    case 'start': {
      if (!scope || scope.started) throw Error('请先配对新的同步账号')
      const mode: StartMode = options.mode ?? 'merge'
      if (!['merge', 'remote_to_local', 'local_to_remote'].includes(mode)) throw Error('同步方式无效')
      await syncLists(scope, mode)
      scope.started = true
      preview = undefined
      message = mode === 'remote_to_local'
        ? '已从云端覆盖到本地并开启同步'
        : mode === 'local_to_remote'
          ? '已从本地覆盖到云端并开启同步'
          : '已合并歌单并开启同步'
      await save()
      break
    }
    case 'migrate': {
      if (!scope) throw Error('请先配对汐听同步服务')
      if (preview?.id !== options.preview) throw Error('请重新预览迁移')
      const mode: MigrationMode = options.mode ?? 'merge'
      if (!['merge', 'overwrite'].includes(mode)) throw Error('迁移方式无效')
      const migrating = preview
      if (migrating.direction === 'webdav_to_tide') {
        const backup = await writeBackup('webdav-to-tide', await workers.dbService.getAllListData())
        await migrateToTide(scope, migrating.data, mode)
        preview = undefined
        message = `已从 WebDAV 迁移到汐听同步。备份：${backup}`
        break
      }
      const webdav = webdavConfig()
      await waitForWebDAVIdle()
      const backup = await writeBackup('tide-to-webdav', await workers.dbService.getAllListData())
      await writeWebDAVListMigration(webdav, migrating.data, mode)
      preview = undefined
      message = `已从汐听同步迁移到 WebDAV。备份：${backup}`
      break
    }
    case 'sources':
      if (!scope?.started) throw Error('请先开启歌单同步')
      if (scope.sources === options.enabled) break
      if (options.enabled) await workers.extensionService.exportTideSources()
      scope.sources = options.enabled
      if (!options.enabled) {
        dirty.delete('sources')
        clearRetry('sources')
        scope.sourceRevision = undefined
        scope.sourceHash = undefined
        pendingSources = undefined
        pendingRevision = undefined
      }
      await save()
      if (scope.sources) await syncSources(scope)
      break
    case 'approve':
      if (!scope?.started || !scope.sources) throw Error('请先启用音源同步')
      await syncSources(scope, options.revision)
      message = '音源已更新'
      break
    case 'sync':
      if (!scope?.started) return state()
      dirty.delete('lists')
      clearRetry('lists')
      await syncLists(scope).catch((error) => { retryKind(scope, 'lists'); throw error })
      message = '歌单已同步'
      if (scope.sources) {
        dirty.delete('sources')
        clearRetry('sources')
        await syncSources(scope).catch((error) => { retryKind(scope, 'sources'); throw error })
      }
      break
  }
  return state()
}

export async function tideSync(options: AnyListen.IPCSync.TideOptions): Promise<AnyListen.IPCSync.TideState> {
  if (options.action === 'status') return state()
  if (inProgress) await inProgress.catch(() => {})
  if (inProgress) throw Error('同步正在进行，请稍后再试')
  stopWatching()
  inProgress = operation(options)
  try { return await inProgress as AnyListen.IPCSync.TideState }
  catch (error) { message = error instanceof Error ? error.message : String(error); throw error }
  finally { inProgress = undefined; schedule(dirty.size ? 800 : 0) }
}
