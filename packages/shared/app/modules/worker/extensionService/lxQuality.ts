export const LX_QUALITIES = ['128k', '192k', '320k', 'wav', 'flac', 'flac24bit', 'dolby', 'master'] as const

type LxQuality = (typeof LX_QUALITIES)[number]

const isLxQuality = (value: string): value is LxQuality => (LX_QUALITIES as readonly string[]).includes(value)

/**
 * Builds the descending quality fallback order from the user's preferred quality,
 * filtered by the qualities declared in the track's metadata when available,
 * while always retaining 128k as a final safety fallback.
 */
export const resolveLxQualities = (
  preferred: string,
  declaredQualitys?: Record<string, unknown> | null
): string[] => {
  const index = LX_QUALITIES.indexOf(preferred as LxQuality)
  const base = index >= 0 ? LX_QUALITIES.slice(0, index + 1).reverse() : [preferred]
  if (!declaredQualitys || typeof declaredQualitys !== 'object') return base

  const declared = new Set<string>()
  for (const [key, value] of Object.entries(declaredQualitys)) {
    if (value != null && isLxQuality(key)) declared.add(key)
  }
  if (!declared.size) return base

  const ordered = base.filter((q) => declared.has(q))
  if (!ordered.includes('128k')) ordered.push('128k')
  return ordered.length ? ordered : base
}

/**
 * Converts AnyListen's online track metadata into LX Music's compatible song payload.
 * Provides both `_types` (object map) and `types` (array) as well as `meta._qualitys`
 * so custom LX source scripts across platforms (including per-quality hashes like kg)
 * resolve the requested quality accurately.
 */
export const toLxSong = ({ name, singer, interval, meta }: AnyListen.Music.MusicInfoOnline) => {
  const entries = Object.entries(meta.qualitys ?? {}).map(([quality, info]) => {
    const { sizeStr, ...rest } = info ?? { sizeStr: null }
    return [quality, sizeStr == null ? rest : { ...rest, size: sizeStr }] as const
  })
  const qualityMap = Object.fromEntries(entries)
  const typesList = entries.map(([type, info]) => ({ ...info, type }))
  const fallbackHash =
    meta.hash ??
    qualityMap['128k']?.hash ??
    entries.find(([, info]) => typeof info.hash === 'string' && info.hash)?.[1].hash
  return {
    name,
    singer,
    interval,
    source: meta.source,
    songmid: meta.musicId,
    albumName: meta.albumName,
    albumId: meta.albumId,
    albumAudioId: meta.albumAudioId,
    hash: fallbackHash,
    strMediaMid: meta.strMediaMid,
    albumMid: meta.albumMid,
    songId: meta.songId,
    copyrightId: meta.copyrightId,
    contentId: meta.contentId,
    lrcUrl: meta.lrcUrl,
    mrcUrl: meta.mrcUrl,
    trcUrl: meta.trcUrl,
    typeUrl: {},
    _types: qualityMap,
    types: typesList,
    meta: {
      ...meta,
      songId: meta.songId ?? meta.musicId,
      _qualitys: qualityMap,
      qualitys: typesList,
    },
  }
}
