import { buildListDataFull } from '@any-listen/common/tools'
import { getListDataMD5 } from '@any-listen/nodejs/tools'

import { getSettings } from '../../../../common'
import { getDeviceId } from '../../../../common/deviceId'
import { sendMusicListAction } from '../../../musicList'
import { workers } from '../../../worker'
import { runSync } from '../../shared/list'
import { mergeList } from '../../shared/list/merge'
import { SnapshotDataManage } from '../../shared/list/snapshotDataManage'
import type { SnapshotInfo } from '../../shared/shared'
import { CONSTANTS } from '../shared'
import { is404Error, WebDAV, type WebDAVClientOptions } from '../webdav'
import { decodeData, encodeData } from './shared'

const parseFile = async <T>(data?: string) => {
  if (!data) return null
  return JSON.parse(await decodeData(data)) as T
}
const buildFile = async <T>(data: T) => {
  return encodeData(JSON.stringify(data))
}
const checkDirectoryExists = async (webDAV: WebDAV) => {
  const checkDirs = [CONSTANTS.listDirectoryName, `${CONSTANTS.listDirectoryName}/${CONSTANTS.snapshotDirectoryName}`]
  for (const dir of checkDirs) {
    try {
      await webDAV.ls(dir)
    } catch (error) {
      if (!is404Error(error)) throw error
      await webDAV.mkdir(dir)
    }
  }
}

export const readWebDAVListSnapshot = async (
  options: WebDAVClientOptions
): Promise<AnyListen.List.ListDataFull | null> => {
  const webDAV = new WebDAV(options)
  const error = await webDAV.checkConnection()
  if (error) throw error
  let snapshotInfoFile: string | undefined
  try {
    snapshotInfoFile = (await webDAV.get(`${CONSTANTS.listDirectoryName}/${CONSTANTS.snapshotInfoFileName}`)).toString()
  } catch (err) {
    if (is404Error(err)) return null
    throw err
  }
  const snapshotInfo = await parseFile<SnapshotInfo>(snapshotInfoFile)
  if (!snapshotInfo?.latest) return null
  let snapshotFile: string
  try {
    snapshotFile = (
      await webDAV.get(`${CONSTANTS.listDirectoryName}/${CONSTANTS.snapshotDirectoryName}/${snapshotInfo.latest}`)
    ).toString()
  } catch (err) {
    if (is404Error(err)) throw new Error('WebDAV 远端快照缺失，无法读取歌单')
    throw err
  }
  const data = await parseFile<AnyListen.List.ListDataFull>(snapshotFile)
  if (!data) throw new Error('WebDAV 远端快照内容为空或无法读取')
  return buildListDataFull(data)
}

const acquireWebDAVLock = async (webDAV: WebDAV): Promise<void> => {
  await new Promise<void>((resolve, reject) => {
    let settled = false
    let cancelLock: (() => void) | undefined
    const timeout = setTimeout(() => {
      if (settled) return
      settled = true
      cancelLock?.()
      reject(new Error('获取 WebDAV 同步锁超时'))
    }, 60_000)
    cancelLock = webDAV.lock((locked, error) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      if (error) reject(error)
      else if (!locked) reject(new Error('无法获取 WebDAV 同步锁，请稍后重试'))
      else resolve()
    })
  })
}

export const writeWebDAVListMigration = async (
  options: WebDAVClientOptions,
  sourceData: AnyListen.List.ListDataFull,
  mode: 'merge' | 'overwrite'
): Promise<AnyListen.List.ListDataFull> => {
  const webDAV = new WebDAV(options)
  const error = await webDAV.checkConnection()
  if (error) throw error
  await acquireWebDAVLock(webDAV)
  try {
    await checkDirectoryExists(webDAV)
    let snapshotInfoFile: string | undefined
    try {
      snapshotInfoFile = (await webDAV.get(`${CONSTANTS.listDirectoryName}/${CONSTANTS.snapshotInfoFileName}`)).toString()
    } catch (err) {
      if (!is404Error(err)) throw err
    }
    const snapshotInfo: SnapshotInfo = (await parseFile<SnapshotInfo>(snapshotInfoFile)) ?? {
      version: 1,
      latest: '',
      clients: {},
    }
    let snapshotListFile: string | undefined
    try {
      snapshotListFile = (await webDAV.get(`${CONSTANTS.listDirectoryName}/${CONSTANTS.snapshotListFileName}`)).toString()
    } catch (err) {
      if (!is404Error(err)) throw err
    }
    const snapshotList = (await parseFile<string[]>(snapshotListFile)) ?? []
    let latestData: AnyListen.List.ListDataFull | null = null
    if (mode === 'merge' && snapshotInfo.latest) {
      let file: string
      try {
        file = (
          await webDAV.get(`${CONSTANTS.listDirectoryName}/${CONSTANTS.snapshotDirectoryName}/${snapshotInfo.latest}`)
        ).toString()
      } catch (err) {
        if (is404Error(err)) throw new Error('WebDAV 远端快照缺失，已中止合并迁移')
        throw err
      }
      latestData = await parseFile<AnyListen.List.ListDataFull>(file)
      if (!latestData) throw new Error('WebDAV 远端快照内容为空或无法读取，已中止合并迁移')
    }
    const target = buildListDataFull(
      mode === 'merge' && latestData
        ? mergeList(sourceData, latestData, getSettings()['list.addMusicLocationType'])
        : sourceData
    )
    const md5 = getListDataMD5(target)
    const deviceId = getDeviceId()
    const localKey = await workers.dbService.getAllListDataMD5()
    const idx = snapshotList.indexOf(md5)
    if (idx === -1) {
      await webDAV.put(`${CONSTANTS.listDirectoryName}/${CONSTANTS.snapshotDirectoryName}/${md5}`, await buildFile(target))
    } else {
      snapshotList.splice(idx, 1)
    }
    snapshotList.unshift(md5)
    snapshotInfo.latest = md5
    if (localKey === md5) {
      snapshotInfo.clients[deviceId] = {
        snapshotKey: md5,
        lastSyncTime: Date.now(),
      }
    } else {
      delete snapshotInfo.clients[deviceId]
    }
    const excludedSet = new Set(Object.values(snapshotInfo.clients).map((c) => c.snapshotKey))
    const removedKeys: string[] = []
    for (let i = snapshotList.length - 1; i > SnapshotDataManage.MAX_SNAPSHOT_NUM - 1; i--) {
      const key = snapshotList[i]
      if (!excludedSet.has(key)) {
        removedKeys.push(key)
        snapshotList.splice(i, 1)
      }
    }
    await webDAV.put(`${CONSTANTS.listDirectoryName}/${CONSTANTS.snapshotInfoFileName}`, await buildFile(snapshotInfo))
    await webDAV.put(`${CONSTANTS.listDirectoryName}/${CONSTANTS.snapshotListFileName}`, await buildFile(snapshotList))
    for (const key of removedKeys) {
      await webDAV.rm(`${CONSTANTS.listDirectoryName}/${CONSTANTS.snapshotDirectoryName}/${key}`).catch((err) => {
        if (!is404Error(err)) throw err
      })
    }
    return target
  } finally {
    await webDAV.unlock().catch(() => {})
  }
}

export const runSyncList = async (webDAV: WebDAV, getListMergeMode?: () => Promise<AnyListen.List.MergeMode>) => {
  await runSync(
    {
      async getSnapshotInfo() {
        let snapshotInfoFile: string | undefined
        try {
          snapshotInfoFile = (await webDAV.get(`${CONSTANTS.listDirectoryName}/${CONSTANTS.snapshotInfoFileName}`)).toString()
        } catch (error) {
          if (!is404Error(error)) throw error
          await checkDirectoryExists(webDAV)
        }
        return parseFile(snapshotInfoFile)
      },
      async saveSnapshotInfo(snapshotInfo) {
        const snapshotInfoFile = await buildFile(snapshotInfo)
        await webDAV.put(`${CONSTANTS.listDirectoryName}/${CONSTANTS.snapshotInfoFileName}`, snapshotInfoFile)
      },
      async getSnapshotList() {
        let file: string | undefined
        try {
          file = (await webDAV.get(`${CONSTANTS.listDirectoryName}/${CONSTANTS.snapshotListFileName}`)).toString()
        } catch (error) {
          if (!is404Error(error)) throw error
        }
        return (await parseFile(file)) ?? []
      },
      async saveSnapshotList(snapshotList) {
        const snapshotListFile = await buildFile(snapshotList)
        await webDAV.put(`${CONSTANTS.listDirectoryName}/${CONSTANTS.snapshotListFileName}`, snapshotListFile)
      },
      async getSnapshotData(key) {
        let file: string | undefined
        try {
          file = (await webDAV.get(`${CONSTANTS.listDirectoryName}/${CONSTANTS.snapshotDirectoryName}/${key}`)).toString()
        } catch (error) {
          if (!is404Error(error)) throw error
        }
        return file == null ? null : parseFile(file)
      },
      async removeSnapshot(key) {
        await webDAV.rm(`${CONSTANTS.listDirectoryName}/${CONSTANTS.snapshotDirectoryName}/${key}`).catch((error) => {
          if (!is404Error(error)) throw error
        })
      },
      async saveSnapshotData(key, data) {
        const snapshotDataFile = await buildFile(data)
        await webDAV.put(`${CONSTANTS.listDirectoryName}/${CONSTANTS.snapshotDirectoryName}/${key}`, snapshotDataFile)
      },
      async overwriteLocalList(data) {
        await sendMusicListAction({ action: 'list_data_overwrite', data })
      },
    },
    getListMergeMode
  )
}
