import { createCache } from '@any-listen/common/cache'
import type { Options } from '@any-listen/nodejs/request'

export const proxyServerState = {
  proxyHost: '',
  proxyBaseUrl: '',
  cacheDir: '',
  proxyMap: createCache<{
    requestOptions: Options
    url: string
    enabledCache?: boolean
  }>({
    max: 1000,
    ttl: 1000 * 60 * 60 * 6,
  }),
  activeTempFiles: new Set<string>(),
  cacheLimitBytes: Infinity,
  onCacheWrite: undefined as (() => void) | undefined,
  proxyUrlKey: '',
}
