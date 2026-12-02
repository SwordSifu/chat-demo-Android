import { throwIfAborted } from '../../../utils/abort.js'
import * as db from '../db.js'
import type { Session } from '../types.js'
import { fail } from './errors.js'
import { EXPORT_FORMAT_VERSION, type Manifest } from './format.js'
import { INDEX_PATH, MANIFEST_PATH, imagePath, sessionPath } from './paths.js'
import { toIndexEntry, toSessionFile } from './toArchive.js'
import { measureArchive, writeArchive, writeCheckpoint, type ArchiveWriteOptions } from './zipWriter.js'

export { ArchiveLimitError } from './archiveLimit.js'

export type ExportArchiveOptions = ArchiveWriteOptions & {
  loadFile?: (id: string) => Promise<Blob | undefined>
}

const json = (value: unknown) => new Blob([JSON.stringify(value)], { type: 'application/json' })

/**
 * 按导出格式生成 ZIP：manifest → 全部会话 JSON → index → 全部图片。没有账号信息，不写 user.json。
 * 只写出本地有原件的图片，每个会话目录各写一份；其他附件只有元数据。
 */
export const exportArchive = async (
  sessions: Iterable<Session> | AsyncIterable<Session>,
  { signal, maxBytes, loadFile = db.loadFile }: ExportArchiveOptions = {}
): Promise<Blob> => {
  throwIfAborted(signal)
  const budget = measureArchive(maxBytes)
  const entry = (name: string, blob: Blob) => ({ name: budget.add(name, blob.size).name, blob })
  const manifest: Manifest = { export_format_version: EXPORT_FORMAT_VERSION }
  const entries = [entry(MANIFEST_PATH, json(manifest))]
  const imageEntries: { name: string; blob: Blob }[] = []
  const index = budget.add(INDEX_PATH, 2) // []
  const indexParts: BlobPart[] = ['[']
  const originals = new Map<string, Blob | undefined>()
  const checkpoint = writeCheckpoint(signal)
  for await (const session of sessions) {
    await checkpoint()
    const imageOwners = new Map<string, string>()
    for (const message of session.messages) {
      if (message.role !== 'user') {
        continue
      }
      for (const file of message.files) {
        if (!file.isImage) {
          continue
        }
        throwIfAborted(signal)
        const loaded = originals.has(file.id)
        const blob = loaded ? originals.get(file.id) : await loadFile(file.id)
        throwIfAborted(signal)
        if (blob) {
          const path = imagePath(session.id, file.id, file.name)
          const owner = imageOwners.get(path)
          if (owner === undefined) {
            imageEntries.push(entry(path, blob))
            imageOwners.set(path, file.id)
          } else if (owner !== file.id) {
            fail('backupInvalidFiles')
          }
        }
        if (!loaded) {
          originals.set(file.id, blob)
        }
      }
    }
    const data = toSessionFile(session, ({ id, name, isImage }) =>
      isImage && originals.get(id) ? imagePath(session.id, id, name) : null
    )
    entries.push(entry(sessionPath(session.id), json(data)))
    const row = json(toIndexEntry(data))
    const comma = indexParts.length > 1
    index.addBytes(row.size + Number(comma))
    if (comma) {
      indexParts.push(',')
    }
    indexParts.push(row)
    throwIfAborted(signal)
  }
  entries.push({ name: index.name, blob: new Blob([...indexParts, ']'], { type: 'application/json' }) })
  return writeArchive(entries.concat(imageEntries), { signal, maxBytes })
}
