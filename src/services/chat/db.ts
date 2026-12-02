import { openDB, type DBSchema, type IDBPDatabase } from 'idb'
import { throwIfAborted } from '../../utils/abort.js'
import { toSessionSummary, type Session, type SessionSummary } from './types.js'

/** IndexedDB 存储结构版本；新增或调整存储、索引时递增。 */
const DB_VERSION = 11

/** 文件原件按附件的本地 id 存储，所有引用同一 id 的消息共用一份；用于缩略图、打开查看，以及没有 serverId 时补传。 */
export type StoredFile = {
  id: string
  blob: Blob
}

/** 文件引用留在摘要中，删除会话时通过索引判断原件是否仍被引用。 */
type StoredSessionSummary = SessionSummary & { fileIds: string[] }

interface ChatDB extends DBSchema {
  /** 当前使用的会话，界面读写都在这里 */
  sessions: { key: string; value: Session }
  sessionSummaries: {
    key: string
    value: StoredSessionSummary
    indexes: { fileIds: string }
  }
  /** 当前使用的文件原件 */
  files: { key: string; value: StoredFile }
  /**
   * 历史导入的暂存：导入过程中会话与原件只写入这两个存储，`sessions` / `files` 保持不变；
   * 全部校验通过后在一个事务中追加或替换正式数据并清空暂存，失败时只清空暂存。
   */
  sessionsStaging: { key: string; value: Session }
  filesStaging: { key: string; value: StoredFile }
}

let dbPromise: Promise<IDBPDatabase<ChatDB>> | null = null

const storedSummary = (session: Session): StoredSessionSummary => ({
  ...toSessionSummary(session),
  fileIds: [
    ...new Set(
      session.messages.flatMap((message) =>
        message.role === 'user' ? message.files.map((file) => file.id) : []
      )
    ),
  ],
})

const abortTransaction = (tx: { abort(): void }) => {
  try {
    tx.abort()
  } catch {
    // 事务已因请求失败中止。
  }
}

// 每个操作拿到连接后立即创建事务；IndexedDB 按创建顺序执行范围重叠的事务，读取总能看到之前发起的写入。
const getDB = () =>
  (dbPromise ??= openDB<ChatDB>('chat-demo', DB_VERSION, {
    upgrade(db, _oldVersion, _newVersion, tx) {
      // 初始化当前格式需要的存储与索引，不迁移旧消息。
      for (const name of ['sessions', 'files', 'sessionsStaging', 'filesStaging'] as const) {
        if (!db.objectStoreNames.contains(name)) {
          db.createObjectStore(name, { keyPath: 'id' })
        }
      }
      const summaries = db.objectStoreNames.contains('sessionSummaries')
        ? tx.objectStore('sessionSummaries')
        : db.createObjectStore('sessionSummaries', { keyPath: 'id' })
      if (!summaries.indexNames.contains('fileIds')) {
        summaries.createIndex('fileIds', 'fileIds', { multiEntry: true })
      }
    },
  }).catch((error: unknown) => {
    // 打开失败后允许界面重试，避免一直复用已拒绝的 Promise。
    dbPromise = null
    throw error
  }))

export const loadSessionSummaries = async (): Promise<SessionSummary[]> =>
  (await (await getDB()).getAll('sessionSummaries')).map(toSessionSummary)

export const loadSession = async (id: string): Promise<Session | undefined> =>
  (await getDB()).get('sessions', id)

export const saveSession = async (session: Session, files: StoredFile[] = []): Promise<void> => {
  const tx = (await getDB()).transaction(['sessions', 'sessionSummaries', 'files'], 'readwrite')
  await Promise.all([
    (async () => {
      try {
        const summaries = tx.objectStore('sessionSummaries')
        const previous = await summaries.get(session.id)
        // 普通保存可能携带旧缓存；库元数据以同一事务中读到的记录为准。
        const saved =
          previous &&
          (previous.pinned !== session.pinned ||
            previous.originSessionId !== session.originSessionId ||
            previous.importFingerprint !== session.importFingerprint)
            ? {
                ...session,
                pinned: previous.pinned,
                originSessionId: previous.originSessionId,
                importFingerprint: previous.importFingerprint,
              }
            : session
        const store = tx.objectStore('files')
        for (const { id, blob } of files) {
          // Original IDs are immutable. A queued save must not reread a camera URI
          // that an earlier successful transaction has already made safe to release.
          if ((await store.getKey(id)) === undefined) {
            await store.put({ id, blob })
          }
        }
        await tx.objectStore('sessions').put(saved)
        await summaries.put(storedSummary(saved))
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

/** 为已存在的会话设置置顶；只有实际变更时才更新详情和摘要。 */
export const setSessionPinned = async (id: string, pinned: boolean): Promise<boolean> => {
  const tx = (await getDB()).transaction(['sessions', 'sessionSummaries'], 'readwrite')
  const [found] = await Promise.all([
    (async () => {
      try {
        const sessions = tx.objectStore('sessions')
        const session = await sessions.get(id)
        if (!session) {
          return false
        }
        if ((session.pinned ?? false) !== pinned) {
          session.pinned = pinned
          await sessions.put(session)
          await tx.objectStore('sessionSummaries').put(storedSummary(session))
        }
        return true
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
  return found
}

/** 未打开的会话也可重命名，只读取该会话，原子更新详情和列表。 */
export const renameSession = async (id: string, title: string): Promise<void> => {
  const tx = (await getDB()).transaction(['sessions', 'sessionSummaries'], 'readwrite')
  await Promise.all([
    (async () => {
      try {
        const sessions = tx.objectStore('sessions')
        const session = await sessions.get(id)
        if (session) {
          session.title = title
          await sessions.put(session)
          await tx.objectStore('sessionSummaries').put(storedSummary(session))
        }
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

/** 删除会话，仅清理已无会话引用的本地原件；远端文件不删。 */
export const deleteSession = async (sessionId: string): Promise<void> => {
  const tx = (await getDB()).transaction(['sessions', 'sessionSummaries', 'files'], 'readwrite')
  await Promise.all([
    (async () => {
      try {
        const summaries = tx.objectStore('sessionSummaries')
        const summary = await summaries.get(sessionId)
        await tx.objectStore('sessions').delete(sessionId)
        await summaries.delete(sessionId)
        for (const id of summary?.fileIds ?? []) {
          if ((await summaries.index('fileIds').count(id)) === 0) {
            await tx.objectStore('files').delete(id)
          }
        }
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

const putFiles = async (store: 'files' | 'filesStaging', files: StoredFile[]) => {
  if (!files.length) {
    return
  }
  const tx = (await getDB()).transaction(store, 'readwrite')
  await Promise.all([...files.map((file) => tx.store.put(file)), tx.done])
}

export const saveFiles = (files: StoredFile[]): Promise<void> => putFiles('files', files)

export const loadFile = async (id: string): Promise<Blob | undefined> =>
  (await (await getDB()).get('files', id))?.blob

/** 清空导入暂存：开始导入前清除上次中断（如关闭页面）遗留的数据，导入失败后清除本次写入。 */
export const clearStaging = async (): Promise<void> => {
  const tx = (await getDB()).transaction(['sessionsStaging', 'filesStaging'], 'readwrite')
  await Promise.all([
    tx.objectStore('sessionsStaging').clear(),
    tx.objectStore('filesStaging').clear(),
    tx.done,
  ])
}

export const addStagingSessions = async (sessions: Session[]): Promise<void> => {
  if (!sessions.length) {
    return
  }
  const tx = (await getDB()).transaction('sessionsStaging', 'readwrite')
  await Promise.all([...sessions.map((session) => tx.store.add(session)), tx.done])
}

export const saveStagingFiles = (files: StoredFile[]): Promise<void> =>
  putFiles('filesStaging', files)

/** 追加导入不会复用已分配的原件键；会话和新原件一起暂存。 */
export const stageArchiveSession = async (session: Session, files: StoredFile[]): Promise<void> => {
  const tx = (await getDB()).transaction(['sessionsStaging', 'filesStaging'], 'readwrite')
  await Promise.all([
    (async () => {
      try {
        const originals = tx.objectStore('filesStaging')
        for (const file of files) {
          await originals.add(file)
        }
        await tx.objectStore('sessionsStaging').add(session)
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

/** 图片位于会话 JSON 之后；全部读完后回填具体 MIME，保留归档给出的 isImage 标识。 */
export const updateStagingFileTypes = async (
  types: ReadonlyMap<string, string>,
  sessionIds: ReadonlySet<string>,
  signal?: AbortSignal
): Promise<void> => {
  throwIfAborted(signal)
  if (!sessionIds.size) {
    return
  }
  const tx = (await getDB()).transaction('sessionsStaging', 'readwrite')
  const done = tx.done
  try {
    await Promise.all([
      (async () => {
        for (const id of sessionIds) {
          throwIfAborted(signal)
          const session = await tx.store.get(id)
          throwIfAborted(signal)
          if (!session) {
            continue
          }
          let changed = false
          for (const message of session.messages) {
            if (message.role !== 'user') {
              continue
            }
            for (const file of message.files) {
              const type = types.get(file.id) ?? ''
              if (file.mimeType !== type) {
                file.mimeType = type
                changed = true
              }
            }
          }
          if (changed) {
            await tx.store.put(session)
          }
        }
      })(),
      done,
    ])
  } catch (error) {
    abortTransaction(tx)
    await done.catch(() => {})
    throw error
  }
}

/**
 * 导入完成后用暂存替换正式数据：同一事务中替换会话、摘要和原件，并清空暂存。
 * 逐条游标复制，同一时间只读取一条记录；事务失败时整体回滚，正式数据不变。
 */
export const commitStaging = async (): Promise<SessionSummary[]> => {
  const summaries: SessionSummary[] = []
  const tx = (await getDB()).transaction(
    ['sessions', 'sessionSummaries', 'files', 'sessionsStaging', 'filesStaging'],
    'readwrite'
  )
  const move = async (from: 'sessionsStaging' | 'filesStaging', to: 'sessions' | 'files') => {
    try {
      const target = tx.objectStore(to)
      await target.clear()
      if (to === 'sessions') {
        await tx.objectStore('sessionSummaries').clear()
      }
      for (
        let cursor = await tx.objectStore(from).openCursor();
        cursor;
        cursor = await cursor.continue()
      ) {
        await target.put(cursor.value)
        if (to === 'sessions') {
          const summary = storedSummary(cursor.value as Session)
          await tx.objectStore('sessionSummaries').put(summary)
          summaries.push(toSessionSummary(summary))
        }
      }
      await tx.objectStore(from).clear()
    } catch (error) {
      // 同步抛出的错误不会让事务自动回滚，需显式中止，避免只提交清空和部分移入。
      abortTransaction(tx)
      throw error
    }
  }
  await Promise.all([move('sessionsStaging', 'sessions'), move('filesStaging', 'files'), tx.done])
  // 直接返回本次提交的列表，调用方无需在替换成功后再发起可能失败的读取。
  return summaries
}

/** 备份队列负责独占暂存。正式库在单一事务中只新增，不覆盖旧记录。 */
export const commitAppendStaging = async (): Promise<SessionSummary[]> => {
  const tx = (await getDB()).transaction(
    ['sessions', 'sessionSummaries', 'files', 'sessionsStaging', 'filesStaging'],
    'readwrite'
  )
  const done = tx.done
  try {
    const [added] = await Promise.all([
      (async () => {
        const sessions = tx.objectStore('sessions')
        const summaries = tx.objectStore('sessionSummaries')
        const files = tx.objectStore('files')
        const stagingSessions = tx.objectStore('sessionsStaging')
        const stagingFiles = tx.objectStore('filesStaging')
        const references = summaries.index('fileIds')
        const newKeys = new Set<string>()
        for (
          let cursor = await stagingFiles.openCursor();
          cursor;
          cursor = await cursor.continue()
        ) {
          // A missing original can already have an active reference, even with no file record.
          const { id } = cursor.value
          if ((await references.getKey(id)) !== undefined) {
            throw new DOMException(
              'Archive attachment key is already referenced',
              'ConstraintError'
            )
          }
          await files.add(cursor.value)
          newKeys.add(id)
        }

        const added: SessionSummary[] = []
        const receipts = new Set<string>()
        for (
          let cursor = await stagingSessions.openCursor();
          cursor;
          cursor = await cursor.continue()
        ) {
          const session = cursor.value
          const summary = storedSummary(session)
          // Existing receipts were checked under the same exclusive backup lock.
          const receipt = JSON.stringify([session.originSessionId, session.importFingerprint])
          if (receipts.has(receipt)) {
            throw new DOMException('Archive receipt is already staged', 'ConstraintError')
          }
          receipts.add(receipt)
          for (const id of summary.fileIds) {
            if (!newKeys.has(id)) {
              // Missing/non-image entries reserve their own local key without borrowing an original.
              if (
                (await files.getKey(id)) !== undefined ||
                (await references.getKey(id)) !== undefined
              ) {
                throw new DOMException(
                  'Archive attachment key is already occupied',
                  'ConstraintError'
                )
              }
              newKeys.add(id)
            }
          }
          await sessions.add(session)
          await summaries.add(summary)
          added.push(toSessionSummary(summary))
        }
        await Promise.all([stagingSessions.clear(), stagingFiles.clear()])
        return added
      })(),
      done,
    ])
    return added
  } catch (error) {
    abortTransaction(tx)
    await done.catch(() => {})
    throw error
  }
}

/** 本地存储失败不打断对话，只在控制台留痕 */
export const reportStorageError = (action: string) => (error: unknown) => {
  // eslint-disable-next-line no-console
  console.error(`[storage] ${action} failed`, error)
}
