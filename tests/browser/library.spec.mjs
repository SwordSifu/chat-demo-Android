import { readFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import { strFromU8, unzipSync } from 'fflate'
import { historyFixture } from './history-fixture.mjs'

const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const checkbox = (scope, name) => scope.getByRole('checkbox', { name, exact: true })
const settings = (page) => page.getByRole('dialog', { name: '设置', exact: true })
const preview = (page) => page.getByRole('dialog', { name: '导入对话', exact: true })
const drawer = (page) => page.getByRole('dialog', { name: '对话', exact: true })
const search = (page) => page.getByRole('searchbox', { name: '搜索本机对话', exact: true })
const searchResults = (page) => page.getByRole('list', { name: '对话搜索结果', exact: true })
const pinned = (page) => page.getByRole('group', { name: '置顶', exact: true })
const title = (i) => `合成会话 ${i}`
const fixture = (count) => ({ name: 'library-fixture.zip', mimeType: 'application/zip', buffer: historyFixture({ count }) })
const zipRows = (bytes) => JSON.parse(strFromU8(unzipSync(bytes)['chat_session_index.json']))

async function launch(page, baseURL, android = false) {
  const origin = new URL(baseURL).origin
  await page.route(/^https?:\/\//, (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await page.addInitScript((android) => {
    const key = 'sk-synthetic-library-ui'
    if (!android) {
      localStorage.setItem('chat-demo:api-key', key)
      return
    }
    window.__librarySave = { chunks: [], done: false }
    const bridge = {
      onmessage: null,
      postMessage(raw) {
        const { id, action, name, mime, data } = JSON.parse(raw)
        const saved = window.__librarySave
        let value = null
        if (action === 'getKey') value = key
        if (action === 'saveBegin') {
          Object.assign(saved, { name, mime })
          value = 'ui-test-token'
        }
        if (action === 'saveChunk') saved.chunks.push(data)
        if (action === 'saveEnd') saved.done = true
        queueMicrotask(() => bridge.onmessage?.({ data: JSON.stringify({ id, ok: true, value }) }))
      },
    }
    window.DeepSeekAndroid = bridge
  }, android)
  await page.goto('/')
}

async function showSidebar(page) {
  const trigger = button(page, '打开边栏')
  await expect(search(page).or(trigger).first()).toBeVisible()
  if (!(await search(page).isVisible())) await trigger.click()
  await expect(search(page)).toBeVisible()
}

async function openData(page) {
  await showSidebar(page)
  await button(page, '设置').click()
  await settings(page).getByRole('tab', { name: '数据管理', exact: true }).click()
}

async function seed(page) {
  await openData(page)
  await page.getByTestId('replace-history-input').setInputFiles(fixture(3))
  await button(page.getByRole('dialog', { name: '确认导入历史对话？', exact: true }), '确认导入').click()
  await expect(settings(page).getByText('已导入 3 个对话', { exact: true })).toBeVisible()
  await button(settings(page), '关闭').click()
  await showSidebar(page)
}

async function setPin(page, i, pin) {
  const row = button(page, title(i))
  await row.hover()
  await button(row.locator('..'), '更多').click()
  await page.getByRole('menuitem', { name: pin ? '置顶' : '取消置顶', exact: true }).click()
}

test('the default ZIP picker opens a cancellable, paginated selection preview', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 1000, height: 700 })
  await launch(page, baseURL)
  await openData(page)
  const importButton = button(settings(page), '导入对话')
  await expect(button(settings(page), '覆盖恢复全部')).toBeVisible()
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), importButton.press('Enter')])
  await chooser.setFiles(fixture(103))
  await expect(preview(page).getByRole('checkbox')).toHaveCount(100)
  await expect(preview(page).getByText('已选 103 个', { exact: true })).toBeVisible()
  await expect(checkbox(preview(page), title(0))).toBeChecked()
  await button(preview(page), '取消全选').click()
  await expect(button(preview(page), '追加')).toBeDisabled()
  await expect(preview(page).getByText('已选 0 个', { exact: true })).toBeVisible()
  await button(preview(page), '加载更多对话').click()
  await expect(preview(page).getByRole('checkbox')).toHaveCount(103)
  await expect(checkbox(preview(page), title(102))).not.toBeChecked()
  await button(preview(page), '全选').click()
  await expect(checkbox(preview(page), title(102))).toBeChecked()
  await expect(button(preview(page), '追加')).toBeEnabled()
  await expect(page.getByRole('dialog', { name: '确认导入历史对话？', exact: true })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(preview(page)).toHaveCount(0)
  await expect(importButton).toBeFocused()
  await button(settings(page), '关闭').click()
  await expect(button(page, title(0))).toHaveCount(0)
})

test('pin persists through reload and management exports selected IDs across search and grouping', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 1000, height: 700 })
  await launch(page, baseURL)
  await seed(page)
  await setPin(page, 1, true)
  await expect(button(pinned(page), title(1))).toBeVisible()
  await page.reload()
  await expect(button(pinned(page), title(1))).toBeVisible()

  await search(page).fill('合成回答 1-0')
  await searchResults(page).getByRole('button', { name: /合成会话 1/ }).click()
  const activeChat = page.locator('main').getByText('合成回答 1-0', { exact: true })
  await expect(activeChat).toBeVisible()
  await button(page, '清空对话搜索').click()
  await button(page, '管理对话').click()
  await expect(button(page, '导出')).toBeDisabled()
  await checkbox(page, title(1)).check()
  await search(page).fill('合成回答 2-0')
  await checkbox(searchResults(page), title(2)).check()
  await expect(activeChat).toBeVisible()
  await expect(page.getByText('已选 2 个', { exact: true })).toBeVisible()
  await button(page, '清空对话搜索').click()
  await expect(checkbox(pinned(page), title(1))).toBeChecked()
  await expect(checkbox(page, title(2))).toBeChecked()

  const [download] = await Promise.all([page.waitForEvent('download'), button(page, '导出').click()])
  expect(download.suggestedFilename()).toMatch(/\.zip$/)
  const rows = zipRows(await readFile(await download.path()))
  expect(rows.map(({ id, pinned }) => ({ id, pinned }))).toEqual([
    { id: 'bench-1', pinned: true }, { id: 'bench-2', pinned: false },
  ])
  await button(page, '完成').click()
  await expect(button(page, '管理对话')).toBeFocused()
  await expect(button(page, title(1))).toHaveAttribute('aria-current', 'true')
  await setPin(page, 1, false)
  await expect(pinned(page)).toHaveCount(0)
  await page.reload()
  await expect(button(page, title(1))).toBeVisible()
  await expect(pinned(page)).toHaveCount(0)
})

test('Android bridge saves the selected ZIP and Back exits management before closing the drawer', async ({ page, baseURL }) => {
  await launch(page, baseURL, true)
  await seed(page)
  await button(drawer(page), title(0)).click()
  await expect(page.locator('main').getByText('合成回答 0-0', { exact: true })).toBeVisible()
  await showSidebar(page)
  await button(drawer(page), '管理对话').click()
  await checkbox(drawer(page), title(2)).check()
  await expect(drawer(page)).toBeVisible()
  await button(drawer(page), '导出').click()
  await expect.poll(() => page.evaluate(() => window.__librarySave.done)).toBe(true)
  const saved = await page.evaluate(() => window.__librarySave)
  expect(saved.name).toMatch(/\.zip$/)
  expect(saved.mime).toBe('application/zip')
  expect(zipRows(Buffer.concat(saved.chunks.map((chunk) => Buffer.from(chunk, 'base64')))).map(({ id }) => id))
    .toEqual(['bench-2'])

  expect(await page.evaluate(() => window.__deepseekAndroidBack())).toBe(true)
  await expect(button(drawer(page), '管理对话')).toBeFocused()
  await expect(drawer(page).getByRole('checkbox')).toHaveCount(0)
  await expect(button(drawer(page), title(0))).toHaveAttribute('aria-current', 'true')
  expect(await page.evaluate(() => window.__deepseekAndroidBack())).toBe(true)
  await expect(drawer(page)).toHaveCount(0)
  await expect(button(page, '打开边栏')).toBeFocused()
})
