import { useEffect, useMemo, useState } from 'react'
import { isAndroid } from '../../platform/android.js'
import { loadFile } from '../../services/chat/db.js'
import {
  getAttachmentViewMime,
  isAttachmentThumbnail,
  isRasterAttachmentThumbnail,
  loadAttachmentView,
  type AttachmentView,
} from '../../utils/attachmentPreview.js'

// Implicit root also clips by the nested message scroller, at either layout breakpoint.
let viewportObserver: IntersectionObserver | undefined
const admissions = new WeakMap<Element, () => void>()
const observeAttachment = (element: Element, admit: () => void) => {
  const observer = (viewportObserver ??= new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) {
        admissions.get(entry.target)?.()
      }
    }
  }))
  const stop = () => {
    observer.unobserve(element)
    admissions.delete(element)
  }
  admissions.set(element, () => {
    stop()
    admit()
  })
  observer.observe(element)
  return stop
}

/** 草稿传 File，消息传 IndexedDB 原件 ID。undefined 为等待视口或加载中，null 为原件不可用。 */
export const useAttachmentView = (source: File | string, name: string) => {
  const android = isAndroid()
  const mime = getAttachmentViewMime(name)
  const lazy = android && typeof source === 'string' && isRasterAttachmentThumbnail(mime) &&
    typeof IntersectionObserver !== 'undefined'
  // 用请求对象区分 A → B → A，不复用上一轮已释放的地址。
  const request = useMemo(() => ({ source, name, android }), [source, name, android])
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const [admitted, setAdmitted] = useState<typeof request>()
  const [state, setState] = useState<{ request: typeof request; view: AttachmentView | null }>()
  const ready = !lazy || admitted === request
  useEffect(
    () => !ready && anchor ? observeAttachment(anchor, () => setAdmitted(request)) : undefined,
    [anchor, ready, request]
  )

  useEffect(() => {
    if (!ready) {
      return
    }
    const controller = new AbortController()
    const { source, name, android } = request
    const draft = typeof source !== 'string'
    const loadOriginal = () => (draft ? source : loadFile(source))
    void loadAttachmentView(loadOriginal, name, android, controller.signal, draft).then((view) => {
      if (!controller.signal.aborted) {
        setState({ request, view })
      }
    })
    return () => controller.abort()
  }, [request, ready])

  return {
    view: state?.request === request ? state.view : undefined,
    image: isAttachmentThumbnail(mime),
    imageRef: lazy ? setAnchor : undefined,
  }
}
