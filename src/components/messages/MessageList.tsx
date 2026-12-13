import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useTranslate } from '../../i18n/index.js'
import { matchesHistorySearchMessage } from '../../services/chat/historySearch.js'
import { Button } from '../base/Button.js'
import { showToast } from '../base/toastState.js'
import { HistorySearchNavigation } from './historySearchNavigation.js'
import { useIsMobile } from '../../app/viewport.js'
import {
  buildMessageVersions,
  getVisibleMessages,
  type MessageVersions,
} from '../../services/chat/branches.js'
import { selectMessageVersion, useChatStore } from '../../services/chat/store.js'
import type { Session } from '../../services/chat/types.js'
import { closeSearchPanel } from '../search/searchPanelState.js'
import { AssistantMessage } from './AssistantMessage.js'
import { ScrollToBottomContext } from './scrollContext.js'
import { UserMessage } from './UserMessage.js'
import type { Message } from '../../services/chat/types.js'

/**
 * 会话共用可重试的附件上传失败入口，覆盖当前提问与历史消息中的附件。
 * 点击后按失败的回答重新补传附件并请求。
 */
const getUploadRetryId = (messages: Message[], streaming: boolean) => {
  const last = messages.at(-1)
  return !streaming &&
    last?.role === 'assistant' &&
    last.status === 'error' &&
    last.error?.kind === 'upload' &&
    last.error.retryable
    ? last.id
    : null
}
import styles from './MessageList.module.css'

/** 距底部小于该值时视为在底部，流式内容增长时跟随 */
const STICKY_THRESHOLD = 40
const HISTORY_PAGE_SIZE = 50
const MAX_ROWS = HISTORY_PAGE_SIZE * 2
const findMessageNode = (root: HTMLElement | null, id: string) =>
  root?.querySelector<HTMLElement>(`[data-history-message-id="${CSS.escape(id)}"]`)
const EMPTY_VERSIONS: MessageVersions = { ids: [], index: -1 }

export const MessageList = ({
  session,
  streaming,
  footer,
}: {
  session: Session
  streaming: boolean
  footer: React.ReactNode
}) => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const historyNavigation = useContext(HistorySearchNavigation)
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const stickyRef = useRef(true)
  const scrollTopRef = useRef(0)
  const restoreScrollRef = useRef<{ messageId: string; top: number } | null>(null)
  const streamingReplyId = useChatStore((state) =>
    Object.hasOwn(state.streaming, session.id) ? state.streaming[session.id].replyId : undefined
  )
  const messages = useMemo(() => getVisibleMessages(session), [session])
  const latestStart = Math.max(0, messages.length - HISTORY_PAGE_SIZE)
  const lastMessageId = messages.at(-1)?.id
  const windowAt = useCallback((start: number, end: number) => ({
    id: session.id, lastMessageId, start, end,
  }), [session.id, lastMessageId])
  const [historyWindow, setHistoryWindow] = useState(() => windowAt(latestStart, messages.length))
  const { start, end } = historyWindow
  const pageAnchor = useRef<{ sessionId: string; messageId: string; top: number } | null>(null)
  const jumpToTail = useRef(false)
  if (historyWindow.id !== session.id || historyWindow.lastMessageId !== lastMessageId) {
    // A branch switch should keep its switcher mounted even when the new branch is long.
    const branch = restoreScrollRef.current
    const index = branch && historyWindow.id === session.id
      ? messages.findIndex(message => message.id === branch.messageId) : -1
    const next = index >= 0 ? Math.max(0, index - HISTORY_PAGE_SIZE) : latestStart
    setHistoryWindow(windowAt(next, Math.min(next + MAX_ROWS, messages.length)))
  }
  const turnPage = (earlier: boolean) => {
    const anchor = messages[earlier ? start : end - 1]
    const row = anchor && findMessageNode(scrollRef.current, anchor.id)
    if (row) {
      pageAnchor.current = { sessionId: session.id, messageId: anchor.id, top: row.getBoundingClientRect().top }
    }
    stickyRef.current = false
    const nextStart = Math.max(0, start - HISTORY_PAGE_SIZE)
    const nextEnd = Math.min(messages.length, end + HISTORY_PAGE_SIZE)
    setHistoryWindow(earlier
      ? windowAt(nextStart, Math.min(end, nextStart + MAX_ROWS))
      : windowAt(Math.max(start, nextEnd - MAX_ROWS), nextEnd))
  }
  const showLatest = () => {
    jumpToTail.current = true
    setHistoryWindow(windowAt(latestStart, messages.length))
  }
  const [previousVersions, setPreviousVersions] = useState(() =>
    buildMessageVersions(session, new Map())
  )
  const versions = useMemo(
    () => buildMessageVersions(session, previousVersions),
    [session, previousVersions]
  )
  if (versions !== previousVersions) {
    setPreviousVersions(versions)
  }
  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current
    if (el && stickyRef.current) {
      el.scrollTop = el.scrollHeight
      scrollTopRef.current = el.scrollTop
    }
  }, [])

  // 内容、键盘和输入框高度变化时，继续遵循当前跟随状态。
  useLayoutEffect(() => {
    const content = contentRef.current
    const scroll = scrollRef.current
    if (!content || !scroll) {
      return
    }
    const observer = new ResizeObserver(scrollToBottom)
    observer.observe(content)
    observer.observe(scroll)
    return () => observer.disconnect()
  }, [isMobile, scrollToBottom])

  // 切换版本后将选择器留在原位置，避免回答长短变化导致操作区跳出视口。
  useLayoutEffect(() => {
    const anchor = restoreScrollRef.current
    const scroll = scrollRef.current
    if (anchor && scroll) {
      const switcher = scroll.querySelector<HTMLElement>(
        `[data-message-version="${CSS.escape(anchor.messageId)}"]`
      )
      if (switcher) {
        scroll.scrollTop += switcher.getBoundingClientRect().top - anchor.top
      }
      restoreScrollRef.current = null
      return
    }
    stickyRef.current = true
    scrollToBottom()
  }, [session.id, lastMessageId, scrollToBottom])

  useLayoutEffect(() => {
    if (jumpToTail.current) {
      jumpToTail.current = false
      stickyRef.current = true
      scrollToBottom()
    }
    const anchor = pageAnchor.current
    pageAnchor.current = null
    const scroll = scrollRef.current
    if (anchor?.sessionId === session.id && scroll) {
      const row = findMessageNode(scroll, anchor.messageId)
      if (row) {
        scroll.scrollTop += row.getBoundingClientRect().top - anchor.top
        scrollTopRef.current = scroll.scrollTop
      }
    }
  }, [start, end, session.id, scrollToBottom])

  useEffect(closeSearchPanel, [session.id, lastMessageId])

  const selectVersion = useCallback(
    (messageId: string, anchorTop: number) => {
      if (streaming) {
        return
      }
      restoreScrollRef.current = { messageId, top: anchorTop }
      stickyRef.current = false
      closeSearchPanel()
      selectMessageVersion(session.id, messageId)
    },
    [session.id, streaming]
  )

  // 跨移动端断点时切换滚动层，并保持输入框及当前阅读位置。
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) {
      return
    }
    if (stickyRef.current) {
      scrollToBottom()
    } else {
      el.scrollTop = scrollTopRef.current
    }
    const onScroll = () => {
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < STICKY_THRESHOLD
      // 仅在用户向上滚动时停止跟随底部，布局或内容增高时保持跟随状态。
      if (nearBottom) {
        stickyRef.current = true
      } else if (el.scrollTop < scrollTopRef.current) {
        stickyRef.current = false
      }
      scrollTopRef.current = el.scrollTop
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [isMobile, scrollToBottom])

  useLayoutEffect(() => {
    const target = historyNavigation?.target
    if (!target || target.sessionId !== session.id) {
      return
    }
    const state = useChatStore.getState()
    if (
      state.importingHistory ||
      state.activeId !== session.id ||
      !Object.hasOwn(state.sessionCache, session.id) ||
      state.sessionCache[session.id] !== session
    ) {
      return
    }

    const index = messages.findIndex(({ id }) => id === target.messageId)
    const valid = index >= 0 &&
      matchesHistorySearchMessage(messages[index], target.query, streamingReplyId)
    if (valid && (index < start || index >= end)) {
      // Render the match and a little preceding context before locating its DOM anchor.
      const next = Math.min(latestStart, Math.max(0, index - 4))
      stickyRef.current = false
      setHistoryWindow(windowAt(next, next + HISTORY_PAGE_SIZE))
      return
    }
    const scroll = scrollRef.current
    const anchor = valid && findMessageNode(scroll, target.messageId)
    if (scroll && anchor) {
      stickyRef.current = false
      scroll.scrollTop +=
        anchor.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 12
      scrollTopRef.current = scroll.scrollTop
    } else {
      showToast({ key: 'historySearchMessageUnavailable', type: 'error' })
    }
    historyNavigation.finish(target)
  }, [historyNavigation, isMobile, messages, session, start, end, streamingReplyId, windowAt, latestStart])

  const lastIndex = messages.length - 1
  const uploadRetryId = getUploadRetryId(messages, streaming)
  return (
    <ScrollToBottomContext.Provider value={scrollToBottom}>
      <div ref={isMobile ? undefined : scrollRef} className={styles.container}>
        <div ref={isMobile ? scrollRef : undefined} className={styles.scroll}>
          <div ref={contentRef} className={styles.column}>
            {start > 0 ? (
              <div className={styles.historyLoader}>
                <Button size="s" variant="outlined" onClick={() => turnPage(true)}>
                  {t('loadEarlierMessages')}
                </Button>
              </div>
            ) : null}
            {messages.slice(start, end).map((message, offset) =>
              message.role === 'user' ? (
                <UserMessage
                  key={message.id}
                  sessionId={session.id}
                  message={message}
                  retryUploadId={uploadRetryId}
                  isFirst={offset + start === 0}
                  isLast={offset + start >= lastIndex - 1}
                  busy={streaming}
                  versions={versions.get(message.id) ?? EMPTY_VERSIONS}
                  onSelectVersion={selectVersion}
                />
              ) : (
                <AssistantMessage
                  key={message.id}
                  sessionId={session.id}
                  message={message}
                  isLast={offset + start === lastIndex}
                  streaming={message.id === streamingReplyId}
                  busy={streaming}
                  versions={versions.get(message.id) ?? EMPTY_VERSIONS}
                  onSelectVersion={selectVersion}
                />
              )
            )}
            {end < messages.length && (
              <div className={styles.historyLoader}>
                <Button size="s" variant="outlined" onClick={() => turnPage(false)}>
                  {t('loadLaterMessages')}
                </Button>
                <Button size="s" variant="outlined" onClick={showLatest}>{t('jumpToLatest')}</Button>
              </div>
            )}
          </div>
        </div>
        {footer}
      </div>
    </ScrollToBottomContext.Provider>
  )
}
