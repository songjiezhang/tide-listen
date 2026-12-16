import fs from 'node:fs/promises'

import { MEDIA_FILE_TYPES, PIC_FILE_TYPES } from '@any-listen/common/constants'
import { joinPath } from '@any-listen/nodejs'

import { proxyServerState } from './state'

const ALLOWED_EXT = [...MEDIA_FILE_TYPES, ...PIC_FILE_TYPES].map((i) => `.${i}`)
export const TEMP_FILE_EXT = '.tmp'

export const checkAllowedExt = (ext: string) => {
  return ALLOWED_EXT.includes(ext.toLowerCase())
}

const RANGE_REGEX = /bytes=(\d*)-(\d*)/
export const parseRange = (range?: string) => {
  if (!range) return null
  const matches = RANGE_REGEX.exec(range)
  if (!matches) return null
  let start: number | undefined
  if (matches[1]) {
    start = parseInt(matches[1], 10)
    if (isNaN(start) || start < 0) start = undefined
  }
  let end: number | undefined
  if (matches[2]) {
    end = parseInt(matches[2], 10)
    if (isNaN(end) || (start != null && end < start)) end = undefined
  }

  return { start, end }
}

const listCacheFiles = async () => {
  const dir = proxyServerState.cacheDir
  const files: Array<{ name: string; size: number; lastUsed: number }> = []
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile() || proxyServerState.activeTempFiles.has(entry.name)) continue
    const path = joinPath(dir, entry.name)
    const stat = await fs.stat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (stat) {
      const lastUsed = entry.name.endsWith(TEMP_FILE_EXT) ? 0 : Math.max(stat.atimeMs, stat.mtimeMs)
      files.push({ name: entry.name, size: stat.size, lastUsed })
    }
  }
  return files
}

export const getCacheSize = async () => (await listCacheFiles()).reduce((total, file) => total + file.size, 0)

export const trimProxyCache = async (budgetBytes: number) => {
  const files = await listCacheFiles()
  let total = files.reduce((size, file) => size + file.size, 0)
  if (total <= budgetBytes) return
  files.sort((a, b) => a.lastUsed - b.lastUsed)
  for (const file of files) {
    if (proxyServerState.activeTempFiles.has(file.name)) continue
    await fs.rm(joinPath(proxyServerState.cacheDir, file.name), { force: true })
    total -= file.size
    if (total <= budgetBytes) break
  }
}

export const clearCache = async () => {
  const dir = proxyServerState.cacheDir
  const files = await fs.readdir(dir)
  for (const file of files) {
    if (proxyServerState.activeTempFiles.has(file)) continue
    await fs.rm(joinPath(dir, file), { recursive: true, force: true })
  }
}
