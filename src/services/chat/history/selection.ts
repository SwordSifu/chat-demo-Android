import { throwIfAborted } from '../../../utils/abort.js'
import type { Session } from '../types.js'
import { ArchiveLimitError } from './archiveLimit.js'
import { imageType, readJson } from './entryContent.js'
import { BackupError, fail } from './errors.js'
import type { SessionIndexEntry } from './format.js'
import { INDEX_PATH, MANIFEST_PATH, USER_PATH, parseOriginalOwner, parseSessionPath, sessionPath } from './paths.js'
import { checkManifest, readSessionFile, readSessionIndex } from './schema.js'
import { toLocalSession } from './toLocal.js'
import { ArchiveError, isZipFile, openArchiveDirectory, readEntry, type ArchiveEntry } from './zipReader.js'

export { ArchiveLimitError } from './archiveLimit.js'

const MIB = 1024 * 1024
const MAX_MANIFEST_BYTES = MIB
const MAX_INDEX_BYTES = 16 * MIB
const MAX_SESSION_BYTES = 64 * MIB
const MAX_ORIGINAL_BYTES = 128 * MIB
const MAX_SELECTION_BYTES = 512 * MIB

const source = Symbol('archive selection')

export type ArchiveSelection = {
  readonly sessions: readonly SessionIndexEntry[]
  readonly [source]: {
    directory: Awaited<ReturnType<typeof openArchiveDirectory>>
    previewBytes: number
  }
}

export type SelectedArchiveSession = {
  session: Session
  files: ReadonlyMap<string, Blob>
  /** Session-scoped temporary key → FILE.id, including references without originals. */
  fileSources: ReadonlyMap<string, string>
  /** Number of distinct missing image keys, excluding non-image metadata. */
  missingOriginals: number
}

const byteBudget = (initialBytes = 0) => {
  let remaining = MAX_SELECTION_BYTES - initialBytes
  return (entry: ArchiveEntry, limit: number): ArchiveEntry => {
    if (entry.size > limit || entry.size > remaining) {
      throw new ArchiveLimitError()
    }
    const stream = async function* () {
      let bytes = 0
      for await (const chunk of entry.stream) {
        bytes += chunk.byteLength
        remaining -= chunk.byteLength
        if (bytes > limit || remaining < 0) {
          throw new ArchiveLimitError()
        }
        yield chunk
      }
    }
    return { ...entry, stream: stream() }
  }
}

/** Validate the v3 directory layout without opening any session, user record or original. */
const listSessionPaths = (paths: Iterable<string>) => {
  const ids = new Set<string>()
  let current: string | null = null
  let indexed = false
  for (const path of paths) {
    const id = parseSessionPath(path)
    if (path === USER_PATH && current === null && !indexed) {
      continue
    }
    if (id !== null && !indexed) {
      ids.add(id)
      current = id
    } else if (path === INDEX_PATH) {
      indexed = true
    } else {
      const owner = parseOriginalOwner(path)
      if (owner === undefined || !ids.has(owner) || (!indexed && owner !== current)) {
        fail('backupIncomplete')
      }
    }
  }
  return ids
}

export const prepareArchiveSelection = async (
  file: File,
  signal?: AbortSignal
): Promise<ArchiveSelection> => {
  throwIfAborted(signal)
  const zip = await isZipFile(file)
  throwIfAborted(signal)
  if (!zip) {
    fail('backupUnrecognized')
  }
  try {
    const directory = await openArchiveDirectory(file, signal)
    const paths = directory.paths()
    if (paths.next().value !== MANIFEST_PATH) {
      fail('backupUnrecognized')
    }
    const open = directory.openEntries(signal)
    const limit = byteBudget()
    const manifest = open(MANIFEST_PATH) ?? fail('backupUnrecognized')
    checkManifest(await readJson(limit(manifest, MAX_MANIFEST_BYTES)))
    const index = open(INDEX_PATH) ?? fail('backupIncomplete')
    const ids = listSessionPaths(paths)
    const sessions = readSessionIndex(await readJson(limit(index, MAX_INDEX_BYTES)))
    if (sessions.length !== ids.size || !sessions.every(({ id }) => ids.delete(id.normalize('NFC')))) {
      fail('backupIncomplete')
    }
    throwIfAborted(signal)
    return { sessions, [source]: { directory, previewBytes: manifest.size + index.size } }
  } catch (error) {
    throw error instanceof ArchiveError ? new BackupError('backupIncomplete') : error
  }
}

/** Only open chosen session JSON and its referenced originals, one complete session at a time. */
export const readArchiveSelection = async function* (
  selection: ArchiveSelection,
  ids: ReadonlySet<string>,
  signal?: AbortSignal
): AsyncGenerator<SelectedArchiveSession> {
  throwIfAborted(signal)
  const wanted = selection.sessions.filter(({ id }) => ids.has(id))
  if (wanted.length !== ids.size) {
    fail('backupIncomplete')
  }
  const { directory, previewBytes } = selection[source]
  const open = directory.openEntries(signal)
  const limit = byteBudget(previewBytes)
  try {
    for (const { id } of wanted) {
      throwIfAborted(signal)
      const entry = open(sessionPath(id).normalize('NFC')) ?? fail('backupIncomplete')
      const data = readSessionFile(await readJson(limit(entry, MAX_SESSION_BYTES)))
      if (data.id !== id) {
        fail('backupIncomplete')
      }
      const keys = new Map<string, string>()
      const fileSources = new Map<string, string>()
      const originals = new Map<string, string>()
      const missing = new Set<string>()
      const { session } = toLocalSession(data, (attachment, path) => {
        const original = path !== null && directory.has(path) ? path : null
        const pair = JSON.stringify([attachment.id, original])
        let key = keys.get(pair)
        if (key === undefined) {
          key = `archive-file-${keys.size + 1}`
          keys.set(pair, key)
          fileSources.set(key, attachment.id)
          if (original !== null) {
            originals.set(key, original)
          }
        }
        if (attachment.isImage && original === null) {
          missing.add(key)
        }
        return { ...attachment, id: key }
      })
      const files = new Map<string, Blob>()
      for (const [key, path] of originals) {
        const original = open(path) ?? fail('backupIncomplete')
        files.set(key, await readEntry(limit(original, MAX_ORIGINAL_BYTES), imageType))
      }
      for (const message of session.messages) {
        if (message.role === 'user') {
          for (const file of message.files) {
            file.mimeType = files.get(file.id)?.type ?? ''
          }
        }
      }
      throwIfAborted(signal)
      yield { session, files, fileSources, missingOriginals: missing.size }
    }
  } catch (error) {
    throw error instanceof ArchiveError ? new BackupError('backupIncomplete') : error
  }
}
