import { throwIfAborted } from '../../utils/abort.js'
import { formatDate } from '../../utils/format.js'
import * as db from './db.js'
import { ArchiveLimitError } from './history/archiveLimit.js'
import { BackupError } from './history/errors.js'
import type { ArchiveSelection } from './history/selection.js'
import { liveRepliesSnapshot, withLiveReply } from './liveReply.js'
import { historyPendingOriginals, initChat, mergeAddedHistory, replaceHistory, useChatStore } from './store.js'
import type { Session } from './types.js'

export { BackupError } from './history/errors.js'
export type HistoryPreview = ArchiveSelection

// The staging stores are shared across windows on this origin. Preview doesn't need this lock.
let backupQueue: Promise<unknown> = Promise.resolve()
const enqueueBackup = <T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
  const task = backupQueue.then(() => {
    throwIfAborted(signal)
    const locks = globalThis.navigator?.locks
    return locks ? locks.request('chat-demo:history', { signal }, run) : run()
  })
  backupQueue = task.catch(() => {})
  return task
}

// SAF writes in small blocks, but the WebView still has to build this download Blob.
const SELECTED_EXPORT_LIMIT = 128 * 1024 * 1024

/** Take the requested IDs before loading any cold sessions. Omitting them keeps the full backup path. */
export const exportHistory = (
  ids?: ReadonlySet<string>,
  { signal }: { signal?: AbortSignal } = {},
): Promise<{ name: string; blob: Blob }> => {
  const selection = ids && new Set(ids)
  return enqueueBackup(async () => {
    throwIfAborted(signal)
    const { sessions, sessionCache } = useChatStore.getState()
    const summaries = selection ? sessions.filter(({ id }) => selection.has(id)) : sessions
    if (selection && (!selection.size || summaries.length !== selection.size)) {
      throw new BackupError('historySearchSessionUnavailable')
    }
    const liveReplies = liveRepliesSnapshot()
    const pendingOriginals = selection && historyPendingOriginals(selection)
    async function* readSessions(): AsyncGenerator<Session> {
      for (const summary of summaries) {
        throwIfAborted(signal)
        const session = Object.hasOwn(sessionCache, summary.id)
          ? sessionCache[summary.id]
          : await db.loadSession(summary.id)
        if (!session) {
          throw new BackupError('historySearchSessionUnavailable')
        }
        // Keep the title and pin from the snapshot even if the cold read raced with a later edit.
        yield { ...withLiveReply(session, liveReplies.get(summary.id)), ...summary, pinned: summary.pinned }
      }
    }
    const { exportArchive } = await import('./history/exportArchive.js')
    try {
      const blob = await exportArchive(readSessions(), {
        signal,
        maxBytes: selection ? SELECTED_EXPORT_LIMIT : undefined,
        loadFile: pendingOriginals?.size ? async (id) => await db.loadFile(id) ?? pendingOriginals.get(id) : undefined,
      })
      throwIfAborted(signal)
      const prefix = selection ? 'deepseek_chats' : 'deepseek_data'
      return { name: `${prefix}-${formatDate(new Date())}.zip`, blob }
    } catch (error) {
      if (selection && error instanceof ArchiveLimitError) {
        throw new BackupError('backupSelectionTooLarge')
      }
      throw error
    }
  }, signal)
}

export type ImportProgress =
  | { phase: 'checking' | 'saving' }
  | { phase: 'reading'; completed: number; total: number; sessionsCompleted: number; sessionsTotal: number }

type ImportOptions = { signal?: AbortSignal; onProgress?: (progress: ImportProgress) => void }

export const previewHistory = async (file: File, signal?: AbortSignal): Promise<HistoryPreview> => {
  const { prepareArchiveSelection } = await import('./history/selection.js')
  try {
    return await prepareArchiveSelection(file, signal)
  } catch (error) {
    if (error instanceof ArchiveLimitError) {
      throw new BackupError('backupSelectionTooLarge')
    }
    throw error
  }
}

export const appendHistory = (
  preview: HistoryPreview,
  ids: ReadonlySet<string>,
  { signal, onProgress }: ImportOptions = {},
): Promise<{ count: number; latestId: string | null; duplicates: number; conflicts: number; missingOriginals: number }> => {
  const selection = new Set(ids)
  onProgress?.({ phase: 'checking' })
  return enqueueBackup(async () => {
    throwIfAborted(signal)
    await initChat()
    const [{ readArchiveSelection }, { appendArchiveSelection }] = await Promise.all([
      import('./history/selection.js'), import('./libraryImport.js'),
    ])
    let reportedAt = 0
    const report = (completed: number) => {
      const now = performance.now()
      if (completed === 0 || completed === selection.size || now - reportedAt >= 100) {
        onProgress?.({
          phase: 'reading', completed, total: selection.size,
          sessionsCompleted: completed, sessionsTotal: selection.size,
        })
        reportedAt = now
      }
    }
    report(0)
    try {
      const { added, duplicates, conflicts, missingOriginals } = await appendArchiveSelection(
        readArchiveSelection(preview, selection, signal),
        { signal, onItem: report, onCommit: () => onProgress?.({ phase: 'saving' }) },
      )
      if (useChatStore.getState().ready) {
        mergeAddedHistory(added)
      } else {
        await initChat()
      }
      const latest = added.reduce<(typeof added)[number] | undefined>(
        (current, item) => !current || item.updatedAt > current.updatedAt ? item : current,
        undefined,
      )
      return { count: added.length, latestId: latest?.id ?? null, duplicates, conflicts, missingOriginals }
    } catch (error) {
      if (error instanceof ArchiveLimitError) {
        throw new BackupError('backupSelectionTooLarge')
      }
      throw error
    }
  }, signal)
}

/** The separately confirmed destructive restore keeps the legacy validation and replacement semantics. */
export const importHistory = (
  file: File,
  { signal, onProgress }: ImportOptions = {},
): Promise<{ count: number; latestId: string | null }> => {
  onProgress?.({ phase: 'checking' })
  return enqueueBackup(async () => {
    throwIfAborted(signal)
    const { checkArchiveFormat, importArchive } = await import('./history/importArchive.js')
    const archive = await checkArchiveFormat(file, signal)
    return replaceHistory(() => importArchive(archive, signal, (completed, total, sessionsCompleted, sessionsTotal) => {
      onProgress?.({ phase: 'reading', completed, total, sessionsCompleted, sessionsTotal })
    }), { signal, onCommit: () => onProgress?.({ phase: 'saving' }) })
  }, signal)
}

/** 确认删除后调用：以空历史原子替换全部本地会话与附件，保留 API Key 和其他设置。 */
export const clearHistory = (): Promise<void> =>
  enqueueBackup(async () => {
    await replaceHistory(async () => {})
  })
