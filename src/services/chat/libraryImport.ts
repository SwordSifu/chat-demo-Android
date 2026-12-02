import { throwIfAborted } from '../../utils/abort.js'
import { createId } from '../../utils/id.js'
import * as db from './db.js'
import type { SelectedArchiveSession } from './history/selection.js'
import { toSessionFile } from './history/toArchive.js'
import { toLocalSession } from './history/toLocal.js'
import type { Session, SessionSummary } from './types.js'

// 指纹投影或原图哈希格式变化时需升级版本。
const FINGERPRINT_VERSION = 'v1:'
const encoder = new TextEncoder()
const IMAGE_CHUNK = 2 * 1024 * 1024
const IMAGE_DOMAIN = encoder.encode('ds-api-chat:original-chunks/v1\0')
const SHA256_SIZE = 32

const digest = (bytes: BufferSource) => crypto.subtle.digest('SHA-256', bytes)
const sha256 = async (bytes: BufferSource): Promise<string> =>
  Array.from(new Uint8Array(await digest(bytes)), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('')

/** 固定分块；只保留当前原图的块摘要，包含域前缀和原图字节长度。 */
const hashImage = async (blob: Blob, signal?: AbortSignal): Promise<string> => {
  const headerSize = IMAGE_DOMAIN.length + 8
  const chunks = new Uint8Array(headerSize + Math.ceil(blob.size / IMAGE_CHUNK) * SHA256_SIZE)
  chunks.set(IMAGE_DOMAIN)
  new DataView(chunks.buffer).setBigUint64(IMAGE_DOMAIN.length, BigInt(blob.size))
  for (
    let offset = 0, pos = headerSize;
    offset < blob.size;
    offset += IMAGE_CHUNK, pos += SHA256_SIZE
  ) {
    throwIfAborted(signal)
    const bytes = await blob.slice(offset, Math.min(offset + IMAGE_CHUNK, blob.size)).arrayBuffer()
    throwIfAborted(signal)
    chunks.set(new Uint8Array(await digest(bytes)), pos)
  }
  throwIfAborted(signal)
  return sha256(chunks)
}

/** 附件本地键和 MIME 都不是 v3 快照的一部分。 */
const hashOriginals = async (
  session: Session,
  loadFile: (id: string) => Blob | undefined | Promise<Blob | undefined>,
  signal?: AbortSignal
): Promise<Map<string, string | null>> => {
  const hashes = new Map<string, string | null>()
  for (const message of session.messages) {
    if (message.role === 'user') {
      for (const file of message.files) {
        if (file.isImage && !hashes.has(file.id)) {
          throwIfAborted(signal)
          const blob = await loadFile(file.id)
          hashes.set(file.id, blob ? await hashImage(blob, signal) : null)
        }
      }
    }
  }
  return hashes
}

/** 比较 v3 可携带内容，不比较本地键、置顶、更新时间或 ZIP 布局。 */
const fingerprint = async (
  session: Session,
  hashes: ReadonlyMap<string, string | null>,
  signal?: AbortSignal
): Promise<string> => {
  throwIfAborted(signal)
  // 导出投影统一消息树编号、已选分支、回复片段以及有效的逐回复用量。
  const { title, inserted_at, current_message_id, messages } = toSessionFile(session, () => null)
  const snapshot = {
    title,
    inserted_at,
    current_message_id,
    messages: messages.map(({ status, fragments, ...message }) => ({
      ...message,
      // 打开未结束的历史回复时会还原为已停止。
      status: status === 'WIP' ? 'INCOMPLETE' : status,
      fragments: fragments.map((fragment) =>
        fragment.type === 'FILE'
          ? {
              type: fragment.type,
              files: fragment.files.map(({ id, file_name, file_size, is_image }) => ({
                file_name,
                file_size,
                is_image,
                original: is_image ? (hashes.get(id) ?? null) : null,
              })),
            }
          : fragment
      ),
    })),
  }
  const digest = await sha256(encoder.encode(JSON.stringify(snapshot)))
  throwIfAborted(signal)
  return FINGERPRINT_VERSION + digest
}

type Versions = { receipts: Set<string>; unchecked: string[] }

const hasVersion = async (
  versions: Versions,
  receipt: string,
  signal?: AbortSignal
): Promise<boolean> => {
  if (versions.receipts.has(receipt)) {
    return true
  }
  for (let id = versions.unchecked.pop(); id !== undefined; id = versions.unchecked.pop()) {
    throwIfAborted(signal)
    const session = await db.loadSession(id)
    if (session) {
      // ZIP 读取会规整部分状态及工具结果。旧候选先走同一转换，再与已读 ZIP 比较。
      const portable = toLocalSession(toSessionFile(session, () => null)).session
      const existing = await fingerprint(
        portable,
        await hashOriginals(portable, db.loadFile, signal),
        signal
      )
      versions.receipts.add(existing)
      if (receipt === existing) {
        return true
      }
    }
  }
  return false
}

const remapAttachments = (
  row: SelectedArchiveSession,
  hashes: ReadonlyMap<string, string | null>,
  sharedOriginals: Map<string, string>,
  allocateFileId: () => string
) => {
  const images = new Map<string, string>()
  const withoutOriginal = new Map<string, string>()
  const originals: db.StoredFile[] = []
  const messages = row.session.messages.map((message) => {
    if (message.role !== 'user') {
      return message
    }
    return {
      ...message,
      files: message.files.map((file) => {
        const blob = file.isImage ? row.files.get(file.id) : undefined
        const localIds = blob ? images : withoutOriginal
        let id = localIds.get(file.id)
        if (id === undefined) {
          const hash = blob ? hashes.get(file.id) : undefined
          const source = row.fileSources.get(file.id)
          // 只有真实字节与归档原始 FILE.id 都相同才共用原件，不查询正式库。
          const key = hash && source !== undefined ? JSON.stringify([source, hash]) : undefined
          const shared = key === undefined ? undefined : sharedOriginals.get(key)
          id = shared ?? allocateFileId()
          if (blob && shared === undefined) {
            originals.push({ id, blob })
            if (key !== undefined) {
              sharedOriginals.set(key, id)
            }
          }
          localIds.set(file.id, id)
        }
        return {
          id,
          name: file.name,
          size: file.size,
          isImage: file.isImage,
          mimeType: blob?.type ?? '',
          serverId: null,
        }
      }),
    }
  })
  return { messages, originals }
}

type AppendOptions = {
  signal?: AbortSignal
  onCommit?: () => void
  onItem?: (processed: number) => void
}

type AppendResult = {
  added: SessionSummary[]
  duplicates: number
  conflicts: number
  missingOriginals: number
}

/** 调用方须持有备份队列及跨页面锁。准备过程可取消，正式提交由一个 IndexedDB 事务完成。 */
export const appendArchiveSelection = async (
  rows: AsyncIterable<SelectedArchiveSession>,
  { signal, onCommit, onItem }: AppendOptions = {}
): Promise<AppendResult> => {
  throwIfAborted(signal)
  try {
    await db.clearStaging()
    const sources = new Map<string, Versions>()
    const versionsFor = (source: string): Versions => {
      let versions = sources.get(source)
      if (!versions) {
        versions = { receipts: new Set(), unchecked: [] }
        sources.set(source, versions)
      }
      return versions
    }
    for (const summary of await db.loadSessionSummaries()) {
      const versions = versionsFor(summary.originSessionId ?? summary.id)
      if (summary.importFingerprint?.startsWith(FINGERPRINT_VERSION)) {
        versions.receipts.add(summary.importFingerprint)
      } else {
        versions.unchecked.push(summary.id)
      }
    }

    const sharedOriginals = new Map<string, string>()
    const allocatedFiles = new Set<string>()
    const allocateFileId = () => {
      const id = createId()
      if (allocatedFiles.has(id)) {
        throw new DOMException('Archive attachment key was already allocated', 'ConstraintError')
      }
      allocatedFiles.add(id)
      return id
    }
    let processed = 0
    let staged = 0
    let duplicates = 0
    let conflicts = 0
    let missingOriginals = 0
    throwIfAborted(signal)
    for await (const row of rows) {
      throwIfAborted(signal)
      const source = row.session.originSessionId ?? row.session.id
      const versions = versionsFor(source)
      const hashes = await hashOriginals(row.session, (id) => row.files.get(id), signal)
      const receipt = await fingerprint(row.session, hashes, signal)
      missingOriginals += row.missingOriginals
      if (await hasVersion(versions, receipt, signal)) {
        duplicates++
      } else {
        throwIfAborted(signal)
        const { messages, originals } = remapAttachments(
          row,
          hashes,
          sharedOriginals,
          allocateFileId
        )
        await db.stageArchiveSession(
          {
            ...row.session,
            id: createId(),
            originSessionId: source,
            importFingerprint: receipt,
            messages,
          },
          originals
        )
        if (versions.receipts.size > 0) {
          conflicts++
        }
        versions.receipts.add(receipt)
        staged++
      }
      processed++
      onItem?.(processed)
      throwIfAborted(signal)
    }
    throwIfAborted(signal)
    let added: SessionSummary[] = []
    if (staged) {
      onCommit?.()
      throwIfAborted(signal)
      added = await db.commitAppendStaging()
    }
    return { added, duplicates, conflicts, missingOriginals }
  } catch (error) {
    await db.clearStaging().catch(db.reportStorageError('clear unfinished library append'))
    throw error
  }
}
