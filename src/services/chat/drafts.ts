import { create } from 'zustand'
import { releaseCapturedPhoto } from '../../platform/android.js'
import type { TranslationMessage } from '../../i18n/index.js'
import { createId } from '../../utils/id.js'
import {
  cancelUpload,
  isImage,
  resolveMimeType,
  uploadAttachment,
  validateFiles,
  type UploadTask,
} from '../attachments.js'
import type { FileAttachment } from './types.js'

export type DraftAttachment = {
  /** 本地标识，也是 IndexedDB 原件与上传任务的 key */
  id: string
  file: File
  isImage: boolean
  capturedPhoto?: string
}

type Draft = { text: string; attachments: DraftAttachment[] }

export const EMPTY_DRAFT: Draft = { text: '', attachments: [] }

/** 附件只留在内存；文字独立于会话详情缓存。null 是新对话。 */
export const useDrafts = create<{ drafts: Map<string | null, Draft> }>(() => ({
  drafts: new Map(),
}))

export const getDraft = (sessionId: string | null): Draft =>
  useDrafts.getState().drafts.get(sessionId) ?? EMPTY_DRAFT

const updateDraft = (sessionId: string | null, update: (draft: Draft) => Draft) =>
  useDrafts.setState((state) => {
    const draft = update(state.drafts.get(sessionId) ?? EMPTY_DRAFT)
    const drafts = new Map(state.drafts)
    if (draft.text || draft.attachments.length > 0) {
      drafts.set(sessionId, draft)
    } else {
      drafts.delete(sessionId)
    }
    return { drafts }
  })

const prefix = 'chat-demo:draft:v1:'
const draftKey = (id: string | null) => prefix + JSON.stringify(id)
const timers = new Map<string | null, ReturnType<typeof setTimeout>>()
// Only retire a revision this editor actually wrote or restored, never another tab's draft.
const knownSnapshots = new Map<string, string>()
const submitted = new Map<string, { key: string; snapshot: string }[]>()

const cancelWrite = (id: string | null) => {
  clearTimeout(timers.get(id))
  timers.delete(id)
}

// Separate keys avoid rewriting all conversations on every keystroke. Never store File or upload state.
const writeText = (id: string | null) => {
  cancelWrite(id)
  const text = getDraft(id).text
  const key = draftKey(id)
  try {
    if (!text) {
      localStorage.removeItem(key)
      knownSnapshots.delete(key)
      return
    }
    const snapshot = JSON.stringify({ text, revision: createId() })
    localStorage.setItem(key, snapshot)
    knownSnapshots.set(key, snapshot)
    return { key, snapshot }
  } catch {
    // A full store can still contain our previous revision. Retire it only after IDB commits.
    const snapshot = knownSnapshots.get(key)
    return snapshot ? { key, snapshot } : undefined
  }
}

export const flushDrafts = () => {
  for (const id of timers.keys()) { writeText(id) }
}

export const restoreDrafts = (sessions: { id: string }[]) => {
  const drafts = new Map(useDrafts.getState().drafts)
  const ids = new Set(sessions.map(({ id }) => id))
  try {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(prefix)) { continue }
      try {
        const id = JSON.parse(key.slice(prefix.length))
        if (id !== null && !ids.has(id)) { continue }
        if (drafts.has(id) || timers.has(id)) { continue }
        const snapshot = localStorage.getItem(key)
        if (!snapshot) { continue }
        const value = JSON.parse(snapshot)
        if (typeof value?.text === 'string' && value.text) {
          knownSnapshots.set(key, snapshot)
          drafts.set(id, { text: value.text, attachments: [] })
        }
      } catch { /* Ignore one malformed entry without losing other drafts. */ }
    }
  } catch { return }
  useDrafts.setState({ drafts })
}

export const setDraftText = (sessionId: string | null, text: string) => {
  updateDraft(sessionId, (draft) => ({ ...draft, text }))
  cancelWrite(sessionId)
  if (!text) {
    writeText(sessionId)
  } else {
    timers.set(sessionId, setTimeout(() => writeText(sessionId), 500))
  }
}

const upload = (attachment: DraftAttachment, apiKey: string) => {
  // 上传任务负责记录错误，输入框的附件卡片展示失败及重试入口。
  void uploadAttachment(
    apiKey,
    attachment.id,
    attachment.file,
    attachment.file.name,
    attachment.isImage
  ).catch(() => {})
}

/** 整批校验通过后才加入草稿并开始上传。 */
export const addDraftFiles = (
  sessionId: string | null,
  files: File[],
  apiKey: string,
  capturedPhoto?: string
): TranslationMessage | null => {
  if (files.length === 0) {
    return null
  }
  const error = validateFiles(files, getDraft(sessionId).attachments.length)
  if (error) {
    return error
  }
  const added = files.map(
    (file): DraftAttachment => ({
      id: createId(),
      file,
      isImage: isImage(resolveMimeType(file)),
      capturedPhoto: capturedPhoto === file.name ? capturedPhoto : undefined,
    })
  )
  updateDraft(sessionId, (draft) => ({ ...draft, attachments: [...draft.attachments, ...added] }))
  added.forEach((attachment) => upload(attachment, apiKey))
  return null
}

export const retryDraftAttachment = (
  sessionId: string | null,
  attachmentId: string,
  apiKey: string
) => {
  const attachment = getDraft(sessionId).attachments.find((item) => item.id === attachmentId)
  if (attachment) {
    upload(attachment, apiKey)
  }
}

/** 发送按钮和实际提交共用规则：有内容，且全部附件已上传成功。 */
export const prepareDraftMessage = (draft: Draft, tasks: Record<string, UploadTask>) => {
  const text = draft.text.trim()
  if (!text && draft.attachments.length === 0) {
    return null
  }
  const files: (FileAttachment & { serverId: string; blob: Blob; capturedPhoto?: string })[] = []
  for (const attachment of draft.attachments) {
    const task = tasks[attachment.id]
    if (task?.status !== 'done' || !task.serverId) {
      return null
    }
    files.push({
      id: attachment.id,
      serverId: task.serverId,
      imageSizeCheckedFor: task.imageSizeCheckedFor,
      name: attachment.file.name,
      size: attachment.file.size,
      isImage: attachment.isImage,
      mimeType: resolveMimeType(attachment.file),
      blob: attachment.file,
      capturedPhoto: attachment.capturedPhoto,
    })
  }
  return { text, files }
}

const discardAttachment = (attachment: DraftAttachment) => {
  cancelUpload(attachment.id)
  releaseCapturedPhoto(attachment.capturedPhoto)
}

export const removeDraftAttachment = (sessionId: string | null, attachmentId: string) => {
  const attachment = getDraft(sessionId).attachments.find((item) => item.id === attachmentId)
  if (!attachment) {
    return
  }
  discardAttachment(attachment)
  updateDraft(sessionId, (draft) => ({
    ...draft,
    attachments: draft.attachments.filter((item) => item.id !== attachmentId),
  }))
}

/** 发送成功后原件与 serverId 已交给会话，保留上传完成态。 */
export const clearSentDraft = (sessionId: string | null, destination: string) => {
  const entry = writeText(sessionId)
  if (entry) {
    const entries = submitted.get(destination) ?? []
    submitted.set(destination, [...entries.filter(item => item.key !== entry.key), entry])
  }
  updateDraft(sessionId, () => EMPTY_DRAFT)
}

/** Capture only sends included in this save. A late commit cannot clear later edits, even identical text. */
export const onDraftCommit = (id: string) => {
  const pending = submitted.get(id)
  return () => {
    if (!pending) { return }
    for (const { key, snapshot } of pending) {
      try {
        if (localStorage.getItem(key) === snapshot) { localStorage.removeItem(key) }
        if (knownSnapshots.get(key) === snapshot) { knownSnapshots.delete(key) }
      } catch { /* A failed cleanup must not turn a committed session into a failed save. */ }
    }
    if (submitted.get(id) === pending) { submitted.delete(id) }
  }
}

/** 删除会话或替换历史成功后，释放尚未发送的草稿及上传任务。 */
export const clearDraft = (sessionId: string | null) => {
  if (sessionId !== null) { onDraftCommit(sessionId)() }
  cancelWrite(sessionId)
  knownSnapshots.delete(draftKey(sessionId))
  try { localStorage.removeItem(draftKey(sessionId)) } catch { /* storage unavailable */ }
  getDraft(sessionId).attachments.forEach(discardAttachment)
  updateDraft(sessionId, () => EMPTY_DRAFT)
}

export const clearAllDrafts = () => {
  for (const id of timers.keys()) { cancelWrite(id) }
  submitted.clear()
  knownSnapshots.clear()
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(prefix)) { localStorage.removeItem(key) }
    }
  } catch { /* storage unavailable */ }
  for (const draft of useDrafts.getState().drafts.values()) {
    draft.attachments.forEach(discardAttachment)
  }
  useDrafts.setState({ drafts: new Map() })
}
