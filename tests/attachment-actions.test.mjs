import assert from 'node:assert/strict'
import test from 'node:test'
import {
  getAttachmentViewMime,
  isAttachmentThumbnail,
  loadAttachmentView,
} from '../src/utils/attachmentPreview.ts'

const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>'
const mimeType = (response) => response.headers.get('content-type')

function fakeFileReader(t, read) {
  const previous = globalThis.FileReader
  globalThis.FileReader = class {
    readAsDataURL(blob) { read(this, blob) }
    abort() { this.onabort() }
  }
  t.after(() => {
    if (previous === undefined) delete globalThis.FileReader
    else globalThis.FileReader = previous
  })
}

test('attachment viewing classifies only the final allowlisted filename extension', () => {
  for (const [name, mime] of [
    ['diagram.ApNg', 'image/png'], ['photo.JFIF', 'image/jpeg'], ['capture.avif', 'image/avif'],
    ['portrait.HEIF', 'image/heif'], ['shape.SvG', 'image/svg+xml'], ['report.pdf', 'application/pdf'],
    ['report.svgz', 'application/octet-stream'], ['photo.png.txt', 'application/octet-stream'],
    ['no-extension', 'application/octet-stream'], ['reference.constructor', 'application/octet-stream'],
  ]) {
    assert.equal(getAttachmentViewMime(name), mime)
    assert.equal(isAttachmentThumbnail(mime), mime.startsWith('image/'))
  }
})

test('browser tabs get explicit raster/PDF MIME; other originals download inertly', async () => {
  for (const [name, action, mime, thumbnail] of [
    ['photo.PNG', 'tab', 'image/png', true],
    ['report.PDF', 'tab', 'application/pdf', false],
    ['document.txt', 'download', 'application/octet-stream', false],
  ]) {
    const controller = new AbortController()
    const original = new Blob(['attachment test bytes'], { type: 'text/plain' })
    const view = await loadAttachmentView(() => original, name, false, controller.signal)
    assert.equal(view.action, action)
    assert.equal(view.thumbnail, thumbnail ? view.url : null)
    try {
      const response = await fetch(view.url)
      assert.equal(mimeType(response), mime)
      assert.equal(await response.text(), await original.text())
    } finally {
      controller.abort()
    }
    await assert.rejects(fetch(view.url))
  }
})

test('SVG thumbnail is a data URL; web download has a separate inert URL and original bytes', async (t) => {
  fakeFileReader(t, (reader, blob) => {
    void blob.arrayBuffer().then((bytes) => {
      assert.equal(blob.type, 'image/svg+xml')
      reader.result = `data:${blob.type};base64,${Buffer.from(bytes).toString('base64')}`
      reader.onload()
    })
  })
  const controller = new AbortController()
  try {
    const original = new Blob([svg], { type: 'application/octet-stream' })
    const view = await loadAttachmentView(() => original, 'shape.svg', false, controller.signal)
    assert.equal(view.action, 'download')
    assert.match(view.thumbnail, /^data:image\/svg\+xml;base64,/)
    assert.match(view.url, /^blob:/)
    const response = await fetch(view.url)
    assert.equal(mimeType(response), 'application/octet-stream')
    assert.equal(await response.text(), svg)
  } finally {
    controller.abort()
  }
})

test('failed or oversized SVG thumbnail conversion leaves a download/save action', async (t) => {
  let attempts = 0
  fakeFileReader(t, (reader) => { attempts++; queueMicrotask(() => reader.onerror()) })
  const controller = new AbortController()
  try {
    const oversized = new Blob([svg, ' '.repeat(512 * 1024)])
    const native = await loadAttachmentView(() => oversized, 'big.svg', true, controller.signal)
    assert.equal(native.action, 'save')
    assert.equal(native.thumbnail, null)
    assert.equal(native.file.size, oversized.size)
    assert.equal(attempts, 0)
    const web = await loadAttachmentView(() => new Blob([svg]), 'shape.svg', false, controller.signal)
    assert.equal(web.action, 'download')
    assert.equal(web.thumbnail, null)
    assert.equal(attempts, 1)
  } finally {
    controller.abort()
  }
})

test('Android actions retain original bytes and create no navigable URL for PDFs or other files', async () => {
  const controller = new AbortController()
  try {
    const undecodable = new Blob(['not actually a raster image'], { type: 'text/plain' })
    for (const [name, action, mime] of [
      ['broken.png', 'preview', 'image/png'],
      ['report.pdf', 'save', 'application/pdf'],
      ['other.txt', 'save', 'application/octet-stream'],
    ]) {
      const view = await loadAttachmentView(() => undecodable, name, true, controller.signal)
      assert.equal(view.action, action)
      assert.equal('url' in view, false)
      assert.equal(view.file.type, mime)
      assert.equal(await view.file.text(), await undecodable.text())
      assert.equal(view.thumbnail, null)
    }
  } finally {
    controller.abort()
  }
})

function mockCompactBrowser(t, dimensions, decode) {
  const create = t.mock.method(URL, 'createObjectURL')
  const revoke = t.mock.method(URL, 'revokeObjectURL')
  const started = []
  const canvases = []
  const images = []
  const previous = Object.fromEntries(['Image', 'document', 'createImageBitmap'].map((key) => [key, globalThis[key]]))
  globalThis.Image = class {
    set src(url) {
      images.push(this)
      this.url = url
      const size = dimensions.shift()
      if (size) {
        ;[this.naturalWidth, this.naturalHeight] = size
        queueMicrotask(() => this.onload?.())
      }
    }
    removeAttribute(name) {
      assert.equal(name, 'src')
      this.removed = true
    }
  }
  globalThis.createImageBitmap = async (blob, { resizeWidth, resizeHeight }) => {
    const bitmap = { width: resizeWidth, height: resizeHeight, close() { this.closed = true } }
    started.push({ mime: blob.type, width: resizeWidth, height: resizeHeight, bitmap })
    await decode?.()
    return bitmap
  }
  globalThis.document = { createElement(tag) {
    assert.equal(tag, 'canvas')
    const canvas = {
      getContext: () => ({ drawImage: (bitmap) => assert.equal(bitmap.closed, undefined) }),
      toBlob: (encode, type) => encode(new Blob(['compact thumbnail bytes'], { type })),
    }
    canvases.push(canvas)
    return canvas
  } }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key]
      else globalThis[key] = value
    }
  })
  return { create, revoke, started, canvases, images }
}

const originalRaster = new Blob([Uint8Array.of(0x42, 0x4d, 0, 0xf2, 0xff)])

const compactView = (controller, { name = 'photo.BMP', draft = false, read = () => originalRaster } = {}) =>
  loadAttachmentView(read, name, true, controller.signal, draft)

test('Android raster thumbs bound both edges, keep aspect ratio and release preview resources', async (t) => {
  const probe = mockCompactBrowser(t, [[512, 4096], [4096, 512], [512, 384], [1, 4096]])
  const controller = new AbortController()
  try {
    for (const [index, size] of [[32, 256], [256, 32], [128, 96], [1, 256]].entries()) {
      const view = await compactView(controller, { draft: index === 2, name: index === 2 ? 'camera.jpg' : 'photo.bmp' })
      const { width, height, bitmap } = probe.started[index]
      assert.deepEqual([width, height], size)
      assert.equal(bitmap.closed, true)
      assert.equal(probe.images[index].removed, true)
      assert.ok(probe.revoke.mock.calls.some(({ arguments: [url] }) => url === probe.images[index].url))
      assert.equal(probe.canvases[index].width, 0)
      assert.equal(probe.canvases[index].height, 0)
      assert.equal(view.action, 'preview')
      assert.equal(view.file.type, index === 2 ? 'image/jpeg' : 'image/bmp')
      assert.deepEqual(await view.file.arrayBuffer(), await originalRaster.arrayBuffer())
      const response = await fetch(view.thumbnail)
      assert.equal(mimeType(response), 'image/webp')
      assert.equal(await response.text(), 'compact thumbnail bytes')
    }
  } finally {
    controller.abort()
  }
  const handles = probe.create.mock.calls.map(({ result }) => result)
  assert.deepEqual(probe.revoke.mock.calls.map(({ arguments: [url] }) => url).sort(), handles.sort())
})

test('oversized Android sources skip bitmap decode but retain original preview/save bytes', async (t) => {
  const probe = mockCompactBrowser(t, [[8193, 1], [6000, 4001]])
  const controller = new AbortController()
  try {
    for (let i = 0; i < 2; i++) {
      const view = await compactView(controller)
      assert.equal(view.action, 'preview')
      assert.equal(view.thumbnail, null)
      assert.deepEqual(await view.file.arrayBuffer(), await originalRaster.arrayBuffer())
    }
    assert.equal(probe.started.length, 0)
    assert.equal(probe.create.mock.callCount(), 2)
    assert.equal(probe.revoke.mock.callCount(), 2)
  } finally {
    controller.abort()
  }
})

test('Android draft/history share one active raster job; stale queued jobs never read the original', async (t) => {
  const decodeStarted = Promise.withResolvers()
  const decodeFinished = Promise.withResolvers()
  const probe = mockCompactBrowser(t, [[768, 768], [768, 768]], () => {
    decodeStarted.resolve()
    return decodeFinished.promise
  })
  const reads = []
  const read = (id) => () => { reads.push(id); return originalRaster }
  const [history, staleDraft, liveDraft] = Array.from({ length: 3 }, () => new AbortController())
  try {
    const first = compactView(history, { read: read('history') })
    await decodeStarted.promise
    const cancelled = compactView(staleDraft, { draft: true, read: read('stale') })
    const next = compactView(liveDraft, { draft: true, read: read('draft') })
    staleDraft.abort()
    history.abort()
    await new Promise(setImmediate)
    assert.deepEqual(reads, ['history'])
    assert.equal(probe.started.length, 1)
    decodeFinished.resolve()
    assert.equal(await first, null)
    assert.equal(await cancelled, null)
    assert.match((await next).thumbnail, /^blob:/)
    assert.deepEqual(reads, ['history', 'draft'])
    assert.equal(probe.started.length, 2)
    assert.equal(probe.started[0].bitmap.closed, true)
    assert.equal(probe.canvases.length, 1)
  } finally {
    decodeFinished.resolve()
    history.abort()
    staleDraft.abort()
    liveDraft.abort()
  }
})

test('Android metadata cancellation releases its temporary URL without starting bitmap decode', async (t) => {
  const probe = mockCompactBrowser(t, [])
  const controller = new AbortController()
  const pending = compactView(controller)
  await new Promise(setImmediate)
  assert.equal(probe.create.mock.callCount(), 1)
  controller.abort()
  assert.equal(await pending, null)
  assert.equal(probe.images[0].removed, true)
  assert.equal(probe.revoke.mock.callCount(), 1)
  assert.equal(probe.started.length, 0)
})

test('missing/failed reads fall back, stale reads and aborted thumbnail conversions never create object URLs', async (t) => {
  const createURL = t.mock.method(URL, 'createObjectURL')
  const live = new AbortController()
  assert.equal(await loadAttachmentView(() => undefined, 'fixture.png', false, live.signal), null)
  assert.equal(await loadAttachmentView(() => Promise.reject(new Error('read failed')), 'fixture.png', false, live.signal), null)

  const pending = new AbortController()
  const original = Promise.withResolvers()
  const load = loadAttachmentView(() => original.promise, 'fixture.png', false, pending.signal)
  pending.abort()
  original.resolve(new Blob(['late original']))
  assert.equal(await load, null)

  const readerStarted = Promise.withResolvers()
  const conversion = new AbortController()
  fakeFileReader(t, () => readerStarted.resolve())
  const svgView = loadAttachmentView(() => new Blob([svg]), 'shape.svg', false, conversion.signal)
  await readerStarted.promise
  conversion.abort()
  assert.equal(await svgView, null)
  assert.equal(createURL.mock.callCount(), 0)
})
