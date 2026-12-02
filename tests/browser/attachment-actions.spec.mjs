import { expect, test } from '@playwright/test'
import { unzipSync } from 'fflate'
import { readFile } from 'node:fs/promises'

const key = 'fixture-key-not-real'
const title = '附件操作样本'
const raster = { name: 'broken.PNG', mimeType: 'text/plain', buffer: Buffer.from('undecodable test image') }
const svg = {
  name: 'shape.SVG', mimeType: 'application/octet-stream',
  buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>'),
}
const pdf = { name: 'report.PDF', mimeType: 'image/png', buffer: Buffer.from('%PDF-1.4\n%%EOF\n') }
const other = { name: 'notes.txt', mimeType: 'image/jpeg', buffer: Buffer.from('local notes only') }
const fixtures = [raster, svg, pdf, other]
const missingName = 'missing.png'

async function setup(page, android) {
  await page.addInitScript(({ android, key }) => {
    const create = URL.createObjectURL
    const revoke = URL.revokeObjectURL
    window.__attachmentObjectURLs = {}
    window.__attachmentRevocations = []
    URL.createObjectURL = function (blob) {
      const url = create.call(this, blob)
      window.__attachmentObjectURLs[url] = blob.type
      return url
    }
    URL.revokeObjectURL = function (url) {
      window.__attachmentRevocations.push(url)
      return revoke.call(this, url)
    }
    if (!android) {
      localStorage.setItem('chat-demo:api-key', key)
      return
    }
    window.__attachmentSaves = []
    const probe = window.__attachmentDecodes = { reads: [], calls: [], maxActive: 0, active: 0 }
    const get = IDBObjectStore.prototype.get
    IDBObjectStore.prototype.get = function (id) {
      if (this.name === 'files') probe.reads.push(id)
      return get.call(this, id)
    }
    const decode = window.createImageBitmap
    window.createImageBitmap = async function (...args) {
      const [blob, options] = args
      if (!(blob instanceof Blob) || !options?.resizeWidth) return decode.apply(this, args)
      probe.calls.push({ width: options.resizeWidth, height: options.resizeHeight, mime: blob.type })
      probe.maxActive = Math.max(probe.maxActive, ++probe.active)
      try {
        return await decode.apply(this, args)
      } finally {
        probe.active--
      }
    }
    const bridge = {
      onmessage: null,
      postMessage(raw) {
        const { id, action, name, mime, data } = JSON.parse(raw)
        let value = null
        let current = window.__attachmentSaves.at(-1)
        if (action === 'getKey') value = key
        if (action === 'saveBegin') {
          current = { name, mime, chunks: [], done: false }
          window.__attachmentSaves.push(current)
          value = 'test-save-token'
        }
        if (action === 'saveChunk') current.chunks.push(data)
        if (action === 'saveEnd') current.done = true
        queueMicrotask(() => bridge.onmessage?.({ data: JSON.stringify({ id, ok: true, value }) }))
      },
    }
    window.DeepSeekAndroid = bridge
  }, { android, key })
  let nextId = 0
  await page.route('https://api.deepseek.com/**', (route) => {
    const headers = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': '*',
    }
    const path = new URL(route.request().url()).pathname
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers })
    if (path === '/models') return route.fulfill({ headers, json: { object: 'list', data: [{ id: 'deepseek-flash' }] } })
    if (path === '/anthropic/v1/files') return route.fulfill({ headers, json: { id: `file-fixture-${++nextId}` } })
    return route.abort()
  })
  await page.goto('/')
  await expect(page.getByPlaceholder('请输入消息')).toBeVisible()
}

async function showFiles(page, draft, { historyFixtures = fixtures, gap = 0 } = {}) {
  if (draft) {
    await page.locator('input[type=file][multiple]:not([accept="image/*"])').setInputFiles(fixtures)
    return
  }
  await page.evaluate(async ({ files, title, missingName, gap }) => {
    const open = indexedDB.open('chat-demo')
    const db = await new Promise((resolve, reject) => {
      open.onsuccess = () => resolve(open.result)
      open.onerror = () => reject(open.error)
    })
    try {
      const now = Date.now()
      const summary = { id: 'fixture-session', title, createdAt: now, updatedAt: now }
      const tx = db.transaction(['sessions', 'sessionSummaries', 'files'], 'readwrite')
      const attachments = files.map(({ name, mimeType, data }, i) => {
        const id = `fixture-file-${i}`
        const blob = new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], { type: mimeType })
        tx.objectStore('files').put({ id, blob })
        return { id, name, size: blob.size, mimeType, isImage: mimeType.startsWith('image/'), serverId: `remote-${i}` }
      })
      if (!gap) attachments.push({ id: 'missing', name: missingName, size: 12, mimeType: 'image/png', isImage: true, serverId: null })
      const body = gap ? [
        { content: '顶部原图', files: attachments.slice(0, 1) },
        ...Array.from({ length: gap }, (_, i) => ({ content: `测试间隔 ${i}`, files: [] })),
        { content: '本机附件', files: attachments.slice(1) },
      ] : [{ content: '本机附件', files: attachments }]
      const messageId = (index) => `fixture-message-${index}`
      const messages = body.map((message, i) => ({
        ...message, id: messageId(i), parentId: i > 0 ? messageId(i - 1) : null,
        selectedChildId: i + 1 < body.length ? messageId(i + 1) : undefined,
        createdAt: now + i, role: 'user',
      }))
      tx.objectStore('sessions').put({ ...summary, rootMessageId: messageId(0), messages })
      tx.objectStore('sessionSummaries').put({ ...summary, fileIds: attachments.map((attachment) => attachment.id) })
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve
        tx.onabort = () => reject(tx.error)
      })
    } finally {
      db.close()
    }
  }, {
    files: historyFixtures.map(({ name, mimeType, buffer }) => ({ name, mimeType, data: buffer.toString('base64') })),
    title, missingName, gap,
  })
  await page.reload()
  const open = page.getByRole('button', { name: '打开边栏', exact: true })
  const session = page.getByText(title, { exact: true })
  await expect(open.or(session).first()).toBeVisible()
  if (!(await session.isVisible())) await open.click()
  await session.click()
  await expect(page.getByText('本机附件', { exact: true })).toBeVisible()
}

const link = (page, { name }) => page.getByRole('link', { name, exact: true })
const button = (page, { name }) => page.getByRole('button', { name, exact: true })
const svgImage = (page) => page.getByAltText(svg.name, { exact: true })

async function expectSvgThumbnail(page) {
  await expect(svgImage(page)).toHaveAttribute('src', /^data:image\/svg\+xml;base64,/)
  await expect.poll(() => svgImage(page).evaluate((image) => image.naturalWidth)).toBe(8)
}

async function expectBlobMime(page, fixture, mime) {
  const anchor = link(page, fixture)
  await expect(anchor).toHaveAttribute('href', /^blob:/)
  const url = await anchor.getAttribute('href')
  expect(await page.evaluate((url) => window.__attachmentObjectURLs[url], url)).toBe(mime)
  return url
}

async function expectNativeSave(page, fixture, mime) {
  const { name, buffer } = fixture
  await expect.poll(() => page.evaluate((name) => {
    const entry = window.__attachmentSaves.find((item) => item.name === name && item.done)
    return entry?.mime
  }, name)).toBe(mime)
  const chunks = await page.evaluate((name) => window.__attachmentSaves.find((entry) => entry.name === name).chunks, name)
  expect(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk, 'base64'))).equals(buffer)).toBe(true)
}

for (const draft of [true, false]) {
  const area = draft ? 'draft' : 'history'
  test(`browser ${area} types previewable blobs and downloads SVG and other files by name`, async ({ page }) => {
    await setup(page, false)
    await showFiles(page, draft)
    await expectSvgThumbnail(page)
    for (const [file, mime] of [[raster, 'image/png'], [pdf, 'application/pdf']]) {
      await expectBlobMime(page, file, mime)
      await expect(link(page, file)).toHaveAttribute('target', '_blank')
      await expect(link(page, file)).toHaveAttribute('rel', /\bnoopener\b/)
      await expect(link(page, file)).not.toHaveAttribute('download')
    }
    for (const file of [svg, other]) {
      await expectBlobMime(page, file, 'application/octet-stream')
      await expect(link(page, file)).toHaveAttribute('download', file.name)
      await expect(link(page, file)).not.toHaveAttribute('target')
      const [download] = await Promise.all([page.waitForEvent('download'), link(page, file).click()])
      expect(download.suggestedFilename()).toBe(file.name)
      expect(await readFile(await download.path())).toEqual(file.buffer)
    }
    if (draft) {
      const url = await link(page, raster).getAttribute('href')
      await page.getByTitle(raster.name, { exact: true }).getByRole('button', { name: '删除', exact: true }).click()
      await expect(link(page, raster)).toHaveCount(0)
      await expect.poll(() => page.evaluate((url) => window.__attachmentRevocations.includes(url), url)).toBe(true)
    } else {
      await expect(page.getByText(missingName, { exact: true })).toBeVisible()
      await expect(link(page, { name: missingName })).toHaveCount(0)
    }
  })

  test(`simulated Android ${area} previews raster locally and saves original bytes via SAF`, async ({ page }) => {
    await setup(page, true)
    await showFiles(page, draft)
    const mainPageUrl = page.url()
    await expectSvgThumbnail(page)
    await expect(link(page, raster)).toHaveCount(0)
    await button(page, raster).click()
    const dialog = page.getByRole('dialog', { name: raster.name, exact: true })
    await expect(dialog).toBeVisible()
    await expect(dialog.locator('[role="img"]')).toHaveAccessibleName(raster.name)
    await expect(dialog.locator('a, iframe, object, embed')).toHaveCount(0)
    await dialog.getByRole('button', { name: '下载', exact: true }).click()
    await expectNativeSave(page, raster, 'image/png')
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    for (const [file, mime] of [[svg, 'image/svg+xml'], [pdf, 'application/pdf'], [other, 'application/octet-stream']]) {
      await expect(link(page, file)).toHaveCount(0)
      await button(page, file).click()
      await expectNativeSave(page, file, mime)
      await expect(page.getByRole('dialog')).toHaveCount(0)
    }
    if (!draft) {
      await expect(page.getByText(missingName, { exact: true })).toBeVisible()
      await expect(button(page, { name: missingName })).toHaveCount(0)
    }
    expect(page.url()).toBe(mainPageUrl)
    expect(page.context().pages()).toHaveLength(1)
  })
}

function bmp(name, width, height) {
  const stride = Math.ceil(width * 3 / 4) * 4
  const buffer = Buffer.alloc(54 + stride * height, 0)
  buffer.write('BM')
  buffer.writeUInt32LE(buffer.length, 2)
  buffer.writeUInt32LE(54, 10)
  buffer.writeUInt32LE(40, 14)
  buffer.writeInt32LE(width, 18)
  buffer.writeInt32LE(height, 22)
  buffer.writeUInt16LE(1, 26)
  buffer.writeUInt16LE(24, 28)
  buffer.writeUInt32LE(stride * height, 34)
  buffer[54] = 0xfd
  return { name, mimeType: 'image/bmp', buffer }
}

test('Android history admits only visible raster reads, displays compact BMPs and saves the original', async ({ page }) => {
  const original = bmp('top-original.bmp', 1536, 512)
  const portrait = bmp('tall.bmp', 128, 1536)
  const panorama = bmp('wide.bmp', 1536, 128)
  const oversized = bmp('over-budget.bmp', 9000, 2)
  await setup(page, true)
  await showFiles(page, false, { historyFixtures: [original, portrait, panorama, oversized], gap: 36 })

  const intrinsicSize = (image) => image.evaluate((img) => [img.naturalWidth, img.naturalHeight])
  for (const [file, expected] of [[portrait, [21, 256]], [panorama, [256, 21]]]) {
    const image = page.getByAltText(file.name, { exact: true })
    await expect(image).toHaveAttribute('src', /^blob:/)
    await expect.poll(() => intrinsicSize(image)).toEqual(expected)
  }
  await expect(page.getByRole('img', { name: oversized.name, exact: true })).toBeVisible()
  await expect(page.getByAltText(oversized.name, { exact: true })).toHaveCount(0)
  await expect(button(page, oversized)).toBeVisible()
  const bottomProbe = await page.evaluate(() => window.__attachmentDecodes)
  expect(bottomProbe.reads.sort()).toEqual(['fixture-file-1', 'fixture-file-2', 'fixture-file-3'])
  expect(bottomProbe.calls).toHaveLength(2)
  expect(bottomProbe.maxActive).toBe(1)
  await expect(page.getByAltText(original.name, { exact: true })).toHaveCount(0)

  await page.getByText('顶部原图', { exact: true }).evaluate((el) => el.scrollIntoView({ block: 'center' }))
  const thumbnail = page.getByAltText(original.name, { exact: true })
  await expect(thumbnail).toHaveAttribute('src', /^blob:/)
  await expect.poll(() => intrinsicSize(thumbnail)).toEqual([256, 85])
  expect(await page.evaluate(() => window.__attachmentDecodes.reads.at(-1))).toBe('fixture-file-0')

  await button(page, original).click()
  const dialog = page.getByRole('dialog', { name: original.name, exact: true })
  const full = dialog.getByAltText(original.name, { exact: true })
  await expect(full).toHaveAttribute('src', /^blob:/)
  await expect.poll(() => intrinsicSize(full)).toEqual([1536, 512])
  await dialog.getByRole('button', { name: '下载', exact: true }).click()
  await expectNativeSave(page, original, 'image/bmp')
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()

  await page.getByRole('button', { name: '打开边栏', exact: true }).click()
  await page.getByRole('button', { name: '设置', exact: true }).click()
  const settings = page.getByRole('dialog', { name: '设置', exact: true })
  await settings.getByRole('tab', { name: '数据管理', exact: true }).click()
  await settings.getByRole('button', { name: '下载', exact: true }).click()
  await expect.poll(() => page.evaluate(() => window.__attachmentSaves.find(
    ({ name, done }) => done && name.endsWith('.zip')
  )?.mime)).toBe('application/zip')
  const chunks = await page.evaluate(() => window.__attachmentSaves.find(
    ({ name, done }) => done && name.endsWith('.zip')
  ).chunks)
  const archive = unzipSync(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk, 'base64'))))
  expect(original.buffer.equals(archive[`chat_sessions/fixture-session_files/fixture-file-0_${original.name}`])).toBe(true)
})
