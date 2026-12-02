import { expect, test } from '@playwright/test'
import { strToU8, zipSync } from 'fflate'
import { pickHistoryFixture } from './history-fixture.mjs'

const shared = 'shared-picture'
const stamp = '2026-01-01T12:00:00.000Z'
const originalBytes = (marker) => [0xff, 0xd8, 0xff, marker, 0xff, 0xd9]
const usage = { model: 'deepseek-flash', hit: 8, miss: 21, output: 7, contextLimit: 1000000,
  price: { period: 'offPeak', hit: 2, miss: 100, output: 400 } }

function archive(rows) {
  const json = (value) => strToU8(JSON.stringify(value))
  const entries = { 'manifest.json': json({ export_format_version: 3 }) }
  const summaries = []
  for (const { id, title, marker, alternative = '另一个回答' } of rows) {
    const path = marker === undefined ? null : `chat_sessions/${id}_files/${shared}_photo.jpg`
    const msg = (id, parent_id, role, fragments, extra = {}) => ({
      id, parent_id, role, fragments, inserted_at: stamp, status: 'FINISHED',
      thinking_enabled: false, search_enabled: false, accumulated_token_usage: 0, ...extra,
    })
    const messages = [
      msg(1, null, 'USER', [{ type: 'REQUEST', content: '备份中的提问' }, { type: 'FILE', files: [{
        id: shared, file_name: 'photo.jpg', file_size: 6, token_usage: null, inserted_at: stamp,
        export_path: path, is_image: true, width: null, height: null,
      }] }]),
      msg(2, 1, 'ASSISTANT', [{ type: 'RESPONSE', content: '备份中的回答' }], {
        accumulated_token_usage: 36, ds_api_chat_usage_v1: usage,
      }),
      msg(3, 1, 'ASSISTANT', [{ type: 'RESPONSE', content: alternative }]),
    ]
    const summary = { id, title, pinned: false, inserted_at: stamp, updated_at: stamp, message_count: messages.length }
    summaries.push(summary)
    entries[`chat_sessions/${id}.json`] = json({ ...summary, current_message_id: 2, messages })
    if (path) entries[path] = Uint8Array.from(originalBytes(marker))
  }
  entries['chat_session_index.json'] = json(summaries)
  return Buffer.from(zipSync(entries))
}

function installFaultProbe() {
  const add = IDBObjectStore.prototype.add
  IDBObjectStore.prototype.add = function (...args) {
    const state = window.__libraryWriteProbe
    if (state?.quota && this.name === 'sessionSummaries') {
      state.quota = false
      state.hit = true
      throw new DOMException('SYNTHETIC_LIBRARY_STORAGE_ERROR', 'QuotaExceededError')
    }
    const request = Reflect.apply(add, this, args)
    if (state?.pause && this.name === 'sessionsStaging' && !state.hit) {
      state.hit = true
      const store = this
      request.addEventListener('success', () => {
        state.holding = true
        const keep = () => { if (state.holding) store.count().onsuccess = keep }
        keep()
      }, { once: true })
    }
    return request
  }
}

async function snapshot(page) {
  return page.evaluate(async () => {
    const read = (request) => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const db = await read(indexedDB.open('chat-demo'))
    const stores = ['sessions', 'sessionSummaries', 'files', 'sessionsStaging', 'filesStaging']
    try {
      const tx = db.transaction(stores)
      const [sessions, summaries, originals, stagedSessions, stagedFiles] = await Promise.all([
        ...stores.slice(0, 3).map((name) => read(tx.objectStore(name).getAll())),
        ...stores.slice(3).map((name) => read(tx.objectStore(name).count())),
      ])
      return { sessions, summaries, stagedSessions, stagedFiles, files: await Promise.all(originals.map(async ({ id, blob }) => ({
        id, bytes: [...new Uint8Array(await blob.arrayBuffer())],
      }))) }
    } finally {
      db.close()
    }
  })
}

const settings = (page) => page.getByRole('dialog', { name: '设置', exact: true })
const preview = (page) => page.getByRole('dialog', { name: '导入对话', exact: true })
const commitAppend = (page) => preview(page).getByRole('button', { name: /^追加/ }).click()

async function openSidebar(page) {
  const open = page.getByRole('button', { name: '打开边栏', exact: true })
  const button = page.getByRole('button', { name: '设置', exact: true })
  await expect(open.or(button).first()).toBeVisible()
  if (!(await button.isVisible())) await open.click()
}

async function openData(page) {
  await openSidebar(page)
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await settings(page).getByRole('tab', { name: '数据管理', exact: true }).click()
}

async function seed(page) {
  await pickHistoryFixture(page, archive([{ id: 'prior', title: '原有对话', marker: 1 }]))
  await page.getByRole('button', { name: '确认导入', exact: true }).click()
  await expect(settings(page).getByText('已导入 1 个对话', { exact: true })).toBeVisible()
  return snapshot(page)
}

async function choose(page, rows) {
  await pickHistoryFixture(page, archive(rows), 'append')
  await expect(preview(page)).toBeVisible()
}

test.beforeEach(async ({ page, baseURL }) => {
  const origin = new URL(baseURL).origin
  await page.route(/^https?:\/\//, (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await page.addInitScript(() => localStorage.setItem('chat-demo:api-key', 'sk-synthetic-library-only'))
  await page.addInitScript(installFaultProbe)
  await page.goto('/')
  await openData(page)
})

test('an exact match with an older local session needs no receipt or data write', async ({ page }) => {
  const before = await seed(page)
  await choose(page, [{ id: 'prior', title: '原有对话', marker: 1 }])
  await commitAppend(page)
  await expect(settings(page).getByText('跳过 1 个重复对话', { exact: true })).toBeVisible()
  expect(await snapshot(page)).toEqual(before)
})

test('selected append preserves a draft, forks a changed tree, isolates images and skips a repeat', async ({ page }) => {
  const before = await seed(page)
  await settings(page).getByRole('button', { name: '查看导入的对话', exact: true }).click()
  const draft = page.getByPlaceholder('请输入消息')
  await draft.fill('这段草稿还没发送')
  await openData(page)
  const rows = [
    { id: 'prior', title: '原有对话', marker: 2, alternative: '归档中的另一个回答' },
    { id: 'missing', title: '缺原图的对话' },
    { id: 'unselected', title: '不选的对话', marker: 3 },
  ]
  await choose(page, rows)
  expect(await snapshot(page)).toEqual(before)
  await preview(page).getByRole('checkbox', { name: /不选的对话/ }).uncheck()
  await commitAppend(page)
  await expect.poll(async () => (await snapshot(page)).sessions.length).toBe(3)
  await expect(preview(page)).toHaveCount(0)

  const after = await snapshot(page)
  expect(after.sessions.find(({ id }) => id === 'prior')).toEqual(before.sessions[0])
  const copy = after.sessions.find(({ id, title }) => id !== 'prior' && title === '原有对话')
  expect(copy.messages[2].blocks[0].text).toBe('归档中的另一个回答')
  expect(copy.messages[0].selectedChildId).toBe(copy.messages[1].id)
  expect(copy.messages[1].replyUsage).toEqual(usage)
  const copyFile = copy.messages[0].files[0].id
  const missing = after.sessions.find(({ title }) => title === '缺原图的对话')
  expect(copyFile).not.toBe(shared)
  expect(missing.messages[0].files[0].id).not.toBe(shared)
  expect(missing.messages[0].files[0].id).not.toBe(copyFile)
  expect(after.files).toEqual(expect.arrayContaining([
    { id: shared, bytes: originalBytes(1) }, { id: copyFile, bytes: originalBytes(2) },
  ]))
  expect(after.files).toHaveLength(2)
  expect(after.stagedSessions + after.stagedFiles).toBe(0)
  await settings(page).getByRole('button', { name: '关闭', exact: true }).click()
  await expect(draft).toHaveValue('这段草稿还没发送')
  await openData(page)
  await choose(page, rows)
  await preview(page).getByRole('checkbox', { name: /不选的对话/ }).uncheck()
  await commitAppend(page)
  await expect(settings(page).getByText(/跳过.*2/)).toBeVisible()
  expect(await snapshot(page)).toEqual(after)
})

test('two windows appending the same version stage and commit it only once', async ({ page, context, baseURL }) => {
  await seed(page)
  const other = await context.newPage()
  const origin = new URL(baseURL).origin
  await other.route(/^https?:\/\//, (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await other.goto('/')
  await openData(other)
  const rows = [{ id: 'same', title: '两个窗口选到的对话', marker: 7 }]
  await Promise.all([choose(page, rows), choose(other, rows)])
  await Promise.all([commitAppend(page), commitAppend(other)])
  await Promise.all([page, other].map((window) => expect(settings(window).getByText(/已追加 [01] 个对话/)).toBeVisible()))
  const result = await snapshot(page)
  expect(result.sessions.filter(({ title }) => title === rows[0].title)).toHaveLength(1)
  expect(result.files).toHaveLength(2)
  expect(result.stagedFiles + result.stagedSessions).toBe(0)
})

test('append rolls back an injected quota failure without changing any old row or original', async ({ page }) => {
  const before = await seed(page)
  await choose(page, [{ id: 'new', title: '单独的新对话', marker: 2 }])
  await page.evaluate(() => { window.__libraryWriteProbe = { quota: true } })
  await commitAppend(page)
  await expect(settings(page).getByText(/存储空间不足/)).toBeVisible()
  expect(await page.evaluate(() => window.__libraryWriteProbe.hit)).toBe(true)
  expect(await snapshot(page)).toEqual(before)
})

test('cancel after staging removes temporary data and leaves the prior library intact', async ({ page }) => {
  const before = await seed(page)
  await choose(page, [{ id: 'cancel', title: '应取消的对话', marker: 4 }])
  await page.evaluate(() => { window.__libraryWriteProbe = { pause: true } })
  try {
    await commitAppend(page)
    await expect.poll(() => page.evaluate(() => window.__libraryWriteProbe.holding)).toBe(true)
    await page.getByRole('button', { name: '取消导入', exact: true }).click()
  } finally {
    await page.evaluate(() => { window.__libraryWriteProbe.holding = false })
  }
  await expect(settings(page).getByText(/已取消导入/)).toBeVisible()
  expect(await snapshot(page)).toEqual(before)
})
