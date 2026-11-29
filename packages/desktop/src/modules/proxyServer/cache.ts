import { clearCache, getCacheSize, trimProxyCache } from '@any-listen/app/modules/proxyServer/shared'
import { proxyServerState } from '@any-listen/app/modules/proxyServer/state'
import { logs } from '@any-listen/app/modules/logs'
import { session } from 'electron'

import { appEvent, appState } from '@/app'

const playerSession = () => session.fromPartition('persist:view-main')
let maintenance = Promise.resolve()

const enqueue = (action: () => Promise<void>) => {
  const result = maintenance.then(action)
  maintenance = result.catch((error: Error) => logs.ProxyService.logcat.warn('Resource cache maintenance failed', error))
  return result
}

export const getResourceCacheSize = async () => {
  await maintenance
  const [http, proxy] = await Promise.all([playerSession().getCacheSize(), getCacheSize()])
  return http + proxy
}

export const clearResourceCache = () => enqueue(async () => {
  await playerSession().clearCache()
  await clearCache()
})

const enforceLimit = () => enqueue(async () => {
  const limit = appState.appSetting['common.cacheLimitMb'] * 1024 ** 2
  proxyServerState.cacheLimitBytes = limit
  const httpCache = playerSession()
  let httpBytes = await httpCache.getCacheSize()
  // Electron exposes the HTTP cache as a single pool. Evict proxy files individually
  // while that pool fits, and reset the HTTP cache if it alone exceeds the budget.
  if (httpBytes > limit) {
    await httpCache.clearCache()
    httpBytes = await httpCache.getCacheSize()
  }
  await trimProxyCache(Math.max(0, limit - httpBytes))
})

export const initResourceCache = () => {
  let timer: NodeJS.Timeout | undefined
  const scheduleTrim = () => {
    if (timer) return
    timer = setTimeout(() => {
      timer = undefined
      void enforceLimit()
    }, 5000)
    timer.unref()
  }
  proxyServerState.onCacheWrite = scheduleTrim
  playerSession().webRequest.onCompleted({ urls: ['http://*/*', 'https://*/*'] }, (request) => {
    if (!request.fromCache) scheduleTrim()
  })
  appEvent.on('updated_config', (keys) => {
    if (keys.includes('common.cacheLimitMb')) void enforceLimit()
  })
  void enforceLimit()
}
