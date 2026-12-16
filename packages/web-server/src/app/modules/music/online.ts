import { isProxyUrlAvailable } from '@any-listen/app/modules/proxyServer'
import {
  getMusicLyricByExtensionSource,
  getMusicLyric as getMusicLyricResource,
  getMusicPicByExtensionSource,
  getMusicPic as getMusicPicResource,
  getMusicUrlByExtensionSource,
  getMusicUrl as getMusicUrlResource,
} from '@any-listen/app/modules/resources'
import { buildMusicCacheId, getFileType, resolveEffectiveQuality } from '@any-listen/common/tools'

import { appState } from '@/app/app'
import { workers } from '@/app/worker'

import { getCachedLyricInfo, saveLyricInfo } from './shared'

const getValidCachedUrl = async (id: string): Promise<string | null> => {
  const cachedUrl = await workers.dbService.getMusicUrl(id)
  if (!cachedUrl) return null
  if (await isProxyUrlAvailable(cachedUrl)) return cachedUrl
  void workers.dbService.musicUrlRemove([id])
  return null
}

export const getMusicUrlByExtSource = async ({
  musicInfo,
  quality,
  isRefresh = false,
  extensionId,
  source,
}: {
  musicInfo: AnyListen.Music.MusicInfoOnline
  extensionId: string
  source: string
  isRefresh?: boolean
  quality?: string
}): Promise<AnyListen.IPCMusic.MusicUrlInfo> => {
  const targetQuality = quality ?? appState.appSetting['player.playQuality']
  const cacheId = buildMusicCacheId(musicInfo, targetQuality)
  if (!isRefresh) {
    const cachedUrl = await getValidCachedUrl(cacheId)
    if (cachedUrl) return { isFromCache: true, quality: targetQuality, url: cachedUrl }
  }
  const info = await getMusicUrlByExtensionSource({
    musicInfo,
    quality: targetQuality,
    type: getFileType(targetQuality),
    extensionId,
    source,
  })
  return {
    quality: info.quality,
    url: info.url,
    isFromCache: false,
  }
}

export const getMusicUrl = async ({
  musicInfo,
  quality,
  isRefresh = false,
}: {
  musicInfo: AnyListen.Music.MusicInfo
  isRefresh?: boolean
  quality?: string
}): Promise<AnyListen.IPCMusic.MusicUrlInfo> => {
  const targetQuality = quality ?? appState.appSetting['player.playQuality']
  const effectiveQuality = resolveEffectiveQuality(targetQuality, musicInfo)
  const targetCacheId = buildMusicCacheId(musicInfo, targetQuality)
  const effectiveCacheId = buildMusicCacheId(musicInfo, effectiveQuality)
  if (isRefresh) {
    const staleIds = effectiveCacheId === targetCacheId ? [targetCacheId] : [targetCacheId, effectiveCacheId]
    await workers.dbService.musicUrlRemove(staleIds)
  } else {
    const cachedUrl = await getValidCachedUrl(targetCacheId)
    if (cachedUrl) return { isFromCache: true, quality: targetQuality, url: cachedUrl }
    if (effectiveQuality !== targetQuality) {
      const effectiveCachedUrl = await getValidCachedUrl(effectiveCacheId)
      if (effectiveCachedUrl) return { isFromCache: true, quality: effectiveQuality, url: effectiveCachedUrl }
    }
  }
  const info = await getMusicUrlResource({
    musicInfo,
    quality: targetQuality,
    type: getFileType(targetQuality),
  })
  const actualQuality = info.quality || targetQuality
  void workers.dbService.musicUrlSave([{ id: buildMusicCacheId(musicInfo, actualQuality), url: info.url }])
  return {
    quality: actualQuality,
    url: info.url,
    isFromCache: false,
  }
}

export const getMusicPicByExtSource = async ({
  musicInfo,
  isRefresh = false,
  extensionId,
  source,
}: {
  musicInfo: AnyListen.Music.MusicInfoOnline
  extensionId: string
  source: string
  isRefresh?: boolean
  quality?: string
}): Promise<AnyListen.IPCMusic.MusicPicInfo> => {
  if (musicInfo.meta.picUrl && !isRefresh) {
    return {
      isFromCache: true,
      url: musicInfo.meta.picUrl,
    }
  }
  const url = await getMusicPicByExtensionSource({
    musicInfo,
    extensionId,
    source,
  })
  return {
    url,
    isFromCache: false,
  }
}
export const getMusicPicUrl = async ({
  musicInfo,
  isRefresh = false,
}: {
  musicInfo: AnyListen.Music.MusicInfo
  isRefresh?: boolean
}): Promise<AnyListen.IPCMusic.MusicPicInfo> => {
  if (musicInfo.meta.picUrl && !isRefresh) {
    return {
      isFromCache: true,
      url: musicInfo.meta.picUrl,
    }
  }
  const url = await getMusicPicResource({ musicInfo })

  return {
    url,
    isFromCache: false,
  }
}

export const getLyricInfoByExtSource = async ({
  musicInfo,
  isRefresh = false,
  extensionId,
  source,
}: {
  musicInfo: AnyListen.Music.MusicInfoOnline
  extensionId: string
  source: string
  isRefresh?: boolean
  quality?: string
}): Promise<AnyListen.IPCMusic.MusicLyricInfo> => {
  if (!isRefresh) {
    const lyricInfo = await getCachedLyricInfo(musicInfo)
    if (lyricInfo) return { info: lyricInfo, isFromCache: false }
  }
  const info = await getMusicLyricByExtensionSource({
    musicInfo,
    extensionId,
    source,
  })
  void saveLyricInfo(musicInfo, info)
  return {
    info,
    isFromCache: false,
  }
}
export const getLyricInfo = async ({
  musicInfo,
  isRefresh = false,
}: {
  musicInfo: AnyListen.Music.MusicInfo
  listId?: string | null
  isRefresh?: boolean
}): Promise<AnyListen.IPCMusic.MusicLyricInfo> => {
  const [remote, local] = await Promise.all([
    getMusicLyricResource({ musicInfo }).catch(() => null),
    getCachedLyricInfo(musicInfo),
  ])
  if (remote) {
    let isSave = true
    if (local) {
      if (remote.lyric === local.rawlrcInfo?.lyric) {
        if (!isRefresh) return { info: local, isFromCache: true }
        isSave = false
      } else if (remote.lyric == local.lyric) {
        isSave = false
      }
    }
    if (isSave) void saveLyricInfo(musicInfo, remote)
    return {
      info: remote,
      isFromCache: false,
    }
  }
  if (!isRefresh && local) {
    return { info: local, isFromCache: true }
  }
  throw new Error('get lyric info failed')
  // if (!isRefresh) {
  //   const lyricInfo = await getCachedLyricInfo(musicInfo)
  //   if (lyricInfo) return { info: await buildLyricInfo(lyricInfo), isFromCache: false }
  // }
  // const info = await getMusicLyricResource({ musicInfo })
  // void saveLyricInfo(musicInfo, info)
  // return {
  //   info,
  //   isFromCache: false,
  // }
}
