const SVG_MIME = 'image/svg+xml'
const PDF_MIME = 'application/pdf'
const DOWNLOAD_MIME = 'application/octet-stream'
const MAX_SVG_THUMBNAIL_BYTES = 256 * 1024

const VIEW_MIME_BY_EXT = new Map([
  ['png', 'image/png'],
  ['apng', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['jpe', 'image/jpeg'],
  ['jfif', 'image/jpeg'],
  ['pjp', 'image/jpeg'],
  ['pjpeg', 'image/jpeg'],
  ['gif', 'image/gif'],
  ['webp', 'image/webp'],
  ['bmp', 'image/bmp'],
  ['dib', 'image/bmp'],
  ['ico', 'image/x-icon'],
  ['cur', 'image/x-icon'],
  ['avif', 'image/avif'],
  ['avifs', 'image/avif'],
  ['tif', 'image/tiff'],
  ['tiff', 'image/tiff'],
  ['heic', 'image/heic'],
  ['heif', 'image/heif'],
  ['svg', SVG_MIME],
  ['pdf', PDF_MIME],
])

/** 预览与上传分类无关，仅信任文件名末尾的扩展名。 */
export const getAttachmentViewMime = (name: string) => {
  const dot = name.lastIndexOf('.')
  return (dot > 0 && VIEW_MIME_BY_EXT.get(name.slice(dot + 1).toLowerCase())) || DOWNLOAD_MIME
}

export const isAttachmentThumbnail = (mime: string) => mime.startsWith('image/')
export const isRasterAttachmentThumbnail = (mime: string) =>
  mime !== SVG_MIME && isAttachmentThumbnail(mime)

export type AttachmentView = { thumbnail: string | null } & (
  | { action: 'tab' | 'download'; url: string }
  | { action: 'preview' | 'save'; file: Blob }
)

const readSvgThumbnail = async (blob: Blob, signal: AbortSignal): Promise<string | null> => {
  const reader = new FileReader()
  const abort = () => reader.abort()
  signal.addEventListener('abort', abort, { once: true })
  try {
    return await new Promise<string | null>((resolve) => {
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null)
      reader.onerror = reader.onabort = () => resolve(null)
      reader.readAsDataURL(blob)
    })
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

const MAX_THUMBNAIL_EDGE = 256
const MAX_RASTER_EDGE = 8192
const MAX_RASTER_PIXELS = 24_000_000

// 只向浏览器查询尺寸，不挂载 img 或主动请求解码。实际加载/解码行为仍由浏览器控制。
const readRasterSize = async (blob: Blob, signal: AbortSignal) => {
  const image = new Image()
  const url = URL.createObjectURL(blob)
  let abort = () => {}
  try {
    return await new Promise<{ width: number; height: number } | null>((resolve) => {
      abort = () => resolve(null)
      signal.addEventListener('abort', abort, { once: true })
      image.decoding = 'async'
      image.onload = () => resolve({ width: image.naturalWidth, height: image.naturalHeight })
      image.onerror = abort
      image.src = url
    })
  } finally {
    signal.removeEventListener('abort', abort)
    image.onload = image.onerror = null
    image.removeAttribute('src')
    URL.revokeObjectURL(url)
  }
}

const readCompactThumbnail = async (blob: Blob, signal: AbortSignal, draft: boolean) => {
  const size = await readRasterSize(blob, signal)
  if (!size || signal.aborted) {
    return null
  }
  const { width, height } = size
  // 拒绝为超大原图主动解码缩略图；原件仍可在点击后预览或保存。
  if (!width || !height || Math.max(width, height) > MAX_RASTER_EDGE || width * height > MAX_RASTER_PIXELS) {
    return null
  }
  const maxWidth = draft ? 128 : MAX_THUMBNAIL_EDGE
  const scale = Math.min(1, maxWidth / width, MAX_THUMBNAIL_EDGE / height)
  const bitmap = await createImageBitmap(blob, {
    resizeWidth: Math.max(1, Math.round(width * scale)),
    resizeHeight: Math.max(1, Math.round(height * scale)),
  })
  let canvas: HTMLCanvasElement | undefined
  try {
    if (signal.aborted || Math.max(bitmap.width, bitmap.height) > MAX_THUMBNAIL_EDGE) {
      return null
    }
    canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const context = canvas.getContext('2d')
    if (!context) {
      return null
    }
    context.drawImage(bitmap, 0, 0)
    const output = canvas
    return await new Promise<Blob | null>((resolve) => output.toBlob(resolve, 'image/webp', 0.8))
  } finally {
    bitmap.close()
    if (canvas) {
      canvas.width = canvas.height = 0
    }
  }
}

// Android 草稿和历史共用一个任务队列，连原件读取也等到任务开始，避免同时持有待解码的原件。
let rasterThumbnailQueue = Promise.resolve()
const enqueueRasterThumbnail = <T>(run: () => Promise<T>, signal: AbortSignal) => {
  const task = rasterThumbnailQueue.then(() => signal.aborted ? null : run())
  rasterThumbnailQueue = task.then(() => {}, () => {})
  return task
}

/** 原件可能来自草稿或 IndexedDB；组件通过 signal 释放其关联的资源。 */
export const loadAttachmentView = async (
  loadOriginal: () => Blob | undefined | Promise<Blob | undefined>,
  name: string,
  android: boolean,
  signal: AbortSignal,
  draft = false
): Promise<AttachmentView | null> => {
  const mime = getAttachmentViewMime(name)
  const vector = mime === SVG_MIME
  const raster = isRasterAttachmentThumbnail(mime)
  const objectUrl = (blob: Blob) => {
    const url = URL.createObjectURL(blob)
    signal.addEventListener('abort', () => URL.revokeObjectURL(url), { once: true })
    return url
  }

  const load = async (): Promise<AttachmentView | null> => {
    if (signal.aborted) {
      return null
    }
    const original = await loadOriginal()
    if (signal.aborted || !original) {
      return null
    }
    const typed = original.slice(0, original.size, mime)
    if (android && raster) {
      const compact = await readCompactThumbnail(typed, signal, draft).catch(() => null)
      if (signal.aborted) {
        return null
      }
      return { thumbnail: compact ? objectUrl(compact) : null, action: 'preview', file: typed }
    }

    // SVG 只作为 img 的 data: 缩略图，不以应用同源的 SVG URL 暴露给导航。
    const thumbnail = raster
      ? objectUrl(typed)
      : vector && typed.size <= MAX_SVG_THUMBNAIL_BYTES
        ? await readSvgThumbnail(typed, signal).catch(() => null)
        : null
    if (signal.aborted) {
      return null
    }
    if (android) {
      return { thumbnail, action: 'save', file: typed }
    }
    if (raster || mime === PDF_MIME) {
      return { thumbnail, action: 'tab', url: thumbnail ?? objectUrl(typed) }
    }
    // 下载与 SVG 缩略图分离；原件字节不变，下载 URL 使用惰性 MIME。
    const download = vector ? original.slice(0, original.size, DOWNLOAD_MIME) : typed
    return { thumbnail, action: 'download', url: objectUrl(download) }
  }
  try {
    return await (android && raster ? enqueueRasterThumbnail(load, signal) : load())
  } catch {
    return null
  }
}
