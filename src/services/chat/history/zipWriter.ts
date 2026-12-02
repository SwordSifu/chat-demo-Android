import { Zip, ZipPassThrough } from 'fflate'
import { throwIfAborted } from '../../../utils/abort.js'
import { ArchiveLimitError } from './archiveLimit.js'
import { isArchiveFilePath } from './paths.js'

export { ArchiveLimitError } from './archiveLimit.js'

// ZIP32 字段中的哨兵值表示需要 ZIP64；当前格式不支持 ZIP64。
const ZIP64_SIZE = 0xffffffff
const ZIP64_COUNT = 0xffff
const END_RECORD_BYTES = 22

export type ArchiveWriteOptions = { signal?: AbortSignal; maxBytes?: number }

const invalid = (): never => {
  throw new Error('Invalid history archive entry')
}

/** 与读取端保持相同路径规则，成品必须能再次导入。 */
const entryName = (name: string) => {
  const normalized = name.normalize('NFC')
  if (!isArchiveFilePath(normalized)) {
    invalid()
  }
  const bytes = new TextEncoder().encode(normalized)
  if (bytes.length > 0xffff) {
    throw new ArchiveLimitError()
  }
  // 拒绝孤立代理项，避免编码时替换成 U+FFFD 后改变附件的关联路径。
  if (new TextDecoder().decode(bytes) !== normalized) {
    invalid()
  }
  return { name: normalized, byteLength: bytes.length }
}

/** STORE 的精确大小。索引可以先登记条目，再按实际 UTF-8 字节追加各行。 */
export const measureArchive = (maxBytes = Infinity) => {
  if (!(maxBytes >= END_RECORD_BYTES)) {
    throw new ArchiveLimitError()
  }
  const names = new Set<string>()
  let dataSize = 0
  let directorySize = 0
  const size = () => dataSize + directorySize + END_RECORD_BYTES
  const add = (name: string, bytes: number) => {
    const normalized = entryName(name)
    if (names.has(normalized.name)) {
      invalid()
    }
    names.add(normalized.name)
    dataSize += 30 + normalized.byteLength + 16 // local header and data descriptor
    directorySize += 46 + normalized.byteLength
    const addBytes = (extra: number) => {
      dataSize += extra
      if (names.size >= ZIP64_COUNT || dataSize >= ZIP64_SIZE || directorySize >= ZIP64_SIZE || size() > maxBytes) {
        throw new ArchiveLimitError()
      }
    }
    addBytes(bytes)
    return { name: normalized.name, addBytes }
  }
  return { add, size }
}

export const writeCheckpoint = (signal?: AbortSignal) => {
  let lastYield = performance.now()
  return async () => {
    if (signal && performance.now() - lastYield >= 24) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      lastYield = performance.now()
    }
    throwIfAborted(signal)
  }
}

/** STORE 流式写入；成品必须能再次导入。 */
export const writeArchive = async (
  entries: { name: string; blob: Blob }[],
  { maxBytes, signal }: ArchiveWriteOptions = {}
): Promise<Blob> => {
  throwIfAborted(signal)
  const measure = measureArchive(maxBytes)
  const prepared = entries.map(({ name, blob }) => ({ name: measure.add(name, blob.size).name, blob }))
  const expectedSize = measure.size()
  const checkpoint = writeCheckpoint(signal)
  const chunks: Blob[] = []
  let size = 0
  let completed = false
  const zip = new Zip((error, chunk, final) => {
    if (error) {
      throw error
    }
    size += chunk.byteLength
    if (size > expectedSize) {
      invalid()
    }
    chunks.push(new Blob([chunk]))
    completed = final
  })
  try {
    for (const { name, blob } of prepared) {
      await checkpoint()
      const entry = new ZipPassThrough(name)
      entry.mtime = new Date(1980, 0, 1)
      zip.add(entry)
      const reader = blob.stream().getReader()
      const cancel = () => { void reader.cancel().catch(() => {}) }
      signal?.addEventListener('abort', cancel, { once: true })
      let written = 0
      try {
        while (true) {
          throwIfAborted(signal)
          const { done, value } = await reader.read()
          await checkpoint()
          if (done) {
            break
          }
          written += value.byteLength
          if (written > blob.size) {
            invalid()
          }
          entry.push(value)
        }
        if (written !== blob.size) {
          invalid()
        }
        entry.push(new Uint8Array(), true)
      } finally {
        signal?.removeEventListener('abort', cancel)
        await reader.cancel().catch(() => {})
        reader.releaseLock()
      }
    }
    throwIfAborted(signal)
    zip.end()
    if (!completed || size !== expectedSize) {
      invalid()
    }
    return new Blob(chunks, { type: 'application/zip' })
  } finally {
    zip.terminate()
  }
}
