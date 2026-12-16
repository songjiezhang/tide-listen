import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'

import { buildVirtualPublicPath, VIRTUAL_PROTOCOL } from '@any-listen/common/tools'
import { checkAndCreateDir, checkFile, extname, joinPath, randomBytes, toMD5, toSha256 } from '@any-listen/nodejs'
import { verifyResource, type Options } from '@any-listen/nodejs/request'

// import { logs } from '../logs'
import { checkAllowedExt, TEMP_FILE_EXT } from './shared'
import { proxyServerState } from './state'

export const generateName = (url: string) => {
  if (url.length > 2048) throw new Error('URL too long')

  const ext = extname(url)
  if (ext && !checkAllowedExt(ext)) throw new Error('Not allowed file type')

  return (toSha256(`${url}.${Date.now()}`) + ext).toLowerCase()
}

export const createProxy = async (url: string, reqOptions: Options = {}, enabledCache?: boolean, skipVerify = false) => {
  // logs.ProxyService.logcat.info('createProxy', url, reqOptions, enabledCache)
  if (!skipVerify) await verifyResource(url, reqOptions)

  const name = generateName(url)
  proxyServerState.proxyMap.set(name, {
    requestOptions: reqOptions,
    url,
    enabledCache,
  })
  return buildVirtualPublicPath(proxyServerState.proxyBaseUrl, name)
}

export const extractProxyName = (url: string): string | null => {
  if (!url.startsWith(VIRTUAL_PROTOCOL) || !proxyServerState.proxyBaseUrl) return null
  const prefix = `${VIRTUAL_PROTOCOL}${proxyServerState.proxyBaseUrl}/`
  if (!url.startsWith(prefix)) return null
  let name: string
  try {
    name = decodeURIComponent(url.slice(prefix.length).split('?')[0])
  } catch {
    return null
  }
  if (!name || name.length > 128 || !/^[\w.]+$/.test(name)) return null
  return name
}

export const isProxyUrlAvailable = async (url: string): Promise<boolean> => {
  if (!url.startsWith(VIRTUAL_PROTOCOL)) return true
  const name = extractProxyName(url)
  if (!name) return false
  if (proxyServerState.proxyMap.has(name)) return true
  if (!proxyServerState.cacheDir) return false
  return checkFile(joinPath(proxyServerState.cacheDir, name))
}

export const checkProxyCache = async (url: string) => {
  const name = generateName(url)
  return checkFile(joinPath(proxyServerState.cacheDir, name))
}

export const writeProxyCache = async (fileName: string, data: Uint8Array) => {
  const name = generateName(fileName)
  const filePath = joinPath(proxyServerState.cacheDir, name)
  const tempName = randomUUID() + TEMP_FILE_EXT
  const tempPath = joinPath(proxyServerState.cacheDir, tempName)
  proxyServerState.activeTempFiles.add(tempName)
  try {
    await fs.writeFile(tempPath, data)
    await fs.rename(tempPath, filePath)
    proxyServerState.onCacheWrite?.()
  } finally {
    proxyServerState.activeTempFiles.delete(tempName)
    await fs.rm(tempPath, { force: true })
  }
  return buildVirtualPublicPath(proxyServerState.proxyBaseUrl, name)
}

export const initProxyServer = async (proxyHost: string, proxyBaseUrl: string, cacheDir: string) => {
  // server ||= http.createServer()
  proxyServerState.proxyHost = proxyHost
  proxyServerState.proxyBaseUrl = proxyBaseUrl
  proxyServerState.cacheDir = `${cacheDir}/proxy`
  await checkAndCreateDir(proxyServerState.cacheDir)
}

export const getProxyUrlKey = async () => {
  if (proxyServerState.proxyUrlKey) return proxyServerState.proxyUrlKey
  const key = toMD5(randomBytes(16))
  proxyServerState.proxyUrlKey = key
  return key
}

export { proxyRequest, proxyRequestByUrl } from './proxy'
export { proxyServerState } from './state'
