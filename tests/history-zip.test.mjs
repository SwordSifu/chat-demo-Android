import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { readFileSync } from 'node:fs'
import { zipSync, strToU8, strFromU8, unzipSync } from 'fflate'
import { historyFixture } from './browser/history-fixture.mjs'

// Exercise the real format/CRC/path readers. Substitute only the persistence and UI boundaries.
const root = new URL('../src/', import.meta.url).href
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(root) && specifier.startsWith('.') && specifier.endsWith('.js')) {
      return next(specifier.replace(/\.js$/, '.ts'), context)
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url === `${root}services/chat/db.ts`) return { format: 'module', shortCircuit: true, source: `
      export const addStagingSessions = (...args) => globalThis.archiveStaging.sessions(...args)
      export const saveStagingFiles = (...args) => globalThis.archiveStaging.files(...args)
      export const updateStagingFileTypes = (...args) => globalThis.archiveStaging.types(...args)
      export const loadFile = async () => undefined
    ` }
    if (url === `${root}i18n/index.ts`) return { format: 'module', shortCircuit: true, source: 'export const translate = key => key; export const isTranslationKey = () => false' }
    if (url.startsWith(root) && url.endsWith('.ts')) return {
      format: 'module', shortCircuit: true,
      source: stripTypeScriptTypes(readFileSync(new URL(url), 'utf8'), { mode: 'transform' }),
    }
    return next(url, context)
  },
})
const { ArchiveError, openArchive, readEntry } = await import('../src/services/chat/history/zipReader.ts')
const { checkArchiveFormat, importArchive } = await import('../src/services/chat/history/importArchive.ts')
const { writeArchive } = await import('../src/services/chat/history/zipWriter.ts')
const { readSessionFile } = await import('../src/services/chat/history/schema.ts')
const { toLocalSession } = await import('../src/services/chat/history/toLocal.ts')
globalThis.__API_ORIGIN__ = 'https://api.deepseek.com'
const { toSessionFile } = await import('../src/services/chat/history/toArchive.ts')
const { exportArchive } = await import('../src/services/chat/history/exportArchive.ts')
const { ArchiveLimitError, prepareArchiveSelection, readArchiveSelection } = await import('../src/services/chat/history/selection.ts')
hook.deregister()

test('usage ZIP extension round-trips rate snapshots and keeps legacy context-only totals', () => {
  const usage = { model: 'deepseek-flash', hit: 8, miss: 21, output: 7, contextLimit: 1000000,
    price: { period: 'offPeak', hit: 2, miss: 100, output: 400 } }
  const createdAt = 1795788000000
  const session = { id: 'usage-fixture', title: '', createdAt, updatedAt: createdAt,
    messages: [
      { id: 'q', role: 'user', content: 'q', files: [], createdAt },
      { id: 'a', role: 'assistant', status: 'done', stopReason: 'max_tokens', model: 'deepseek-flash',
        createdAt, blocks: [{ type: 'text', text: 'a' }], prefix: false, replyUsage: usage },
    ] }
  const archive = toSessionFile(session, () => null)
  const row = archive.messages[1]
  assert.equal(row.accumulated_token_usage, 36)
  assert.deepEqual(row.ds_api_chat_usage_v1, usage)
  const back = toLocalSession(readSessionFile(JSON.parse(JSON.stringify(archive)))).session.messages[1]
  assert.equal(back.status, 'done')
  assert.equal(back.stopReason, 'max_tokens')
  assert.deepEqual(back.replyUsage, usage)
  row.status = 'FINISHED'
  row.ds_api_chat_usage_v1 = { hit: -8 }
  const legacy = toLocalSession(readSessionFile(archive)).session
  assert.equal(legacy.messages[1].archiveContextTokens, 36)
  assert.equal(legacy.messages[1].replyUsage, undefined)
  assert.equal(toSessionFile(legacy, () => null).messages[1].accumulated_token_usage, 36)
})

const encoder = new TextEncoder()

test('ZIP directory spans bounded blocks, and continuing the same iterator does not reread it', async () => {
  const prefix = '目录/'.repeat(1300)
  const source = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [
    `${prefix}file-${i}.json`, encoder.encode(`内容 ${i}`),
  ]))
  const zip = zipSync(source, { level: 0 })
  const end = new DataView(zip.buffer, zip.byteOffset + zip.byteLength - 22, 22)
  const directory = end.getUint32(16, true)
  const reads = []
  class CountedFile extends File {
    slice(start, end) {
      reads.push([start, end])
      return super.slice(start, end)
    }
  }
  const archive = await openArchive(new CountedFile([zip], 'fixture.zip'))
  assert.equal(archive.total, 40)
  const preflightScans = reads.filter(([start]) => start >= directory).length
  assert.ok(preflightScans >= 2 && preflightScans <= 5)
  assert.ok(reads.every(([start, end]) => end - start <= 256 * 1024))
  let index = 0
  for await (const entry of archive.entries) {
    assert.equal(entry.path, `${prefix}file-${index}.json`)
    assert.equal(await (await readEntry(entry)).text(), `内容 ${index++}`)
  }
  assert.equal(index, 40)
  assert.equal(reads.filter(([start]) => start >= directory).length, preflightScans)
})

test('ZIP payload still checks CRC after opening the reusable directory', async () => {
  const zip = zipSync({ 'sample.txt': encoder.encode('synthetic') }, { level: 0 })
  zip[30 + 'sample.txt'.length] ^= 1
  const { entries } = await openArchive(new File([zip], 'fixture.zip'))
  const { value } = await entries.next()
  await assert.rejects(readEntry(value), ArchiveError)
})

test('ZIP cancellation stops the shared reader between entries', async () => {
  const zip = zipSync({ 'first.txt': encoder.encode('1'), 'second.txt': encoder.encode('2') })
  const controller = new AbortController()
  const { entries } = await openArchive(new File([zip], 'fixture.zip'), controller.signal)
  const { value } = await entries.next()
  assert.equal(await (await readEntry(value)).text(), '1')
  controller.abort()
  await assert.rejects(entries.next(), { name: 'AbortError' })
})

const session = (n) => `chat_sessions/bench-${n}.json`
const original = (n, suffix = 'pic') => `chat_sessions/bench-${n}_files/${suffix}`
const json = (value) => strToU8(JSON.stringify(value))
const base = (count) => unzipSync(historyFixture({ count }))
const zipAttachment = (data, id, path, isImage = true) => ({
  id, file_name: 'photo', file_size: 3, token_usage: null, inserted_at: data.inserted_at,
  export_path: path, is_image: isImage, width: null, height: null,
})
const attach = (entries, n, id, path) => {
  const data = JSON.parse(strFromU8(entries[session(n)]))
  data.messages[0].fragments.push({ type: 'FILE', files: [zipAttachment(data, id, path)] })
  entries[session(n)] = json(data)
}
const fixture = (entries, level = 0) => new File([zipSync(entries, { level })], 'synthetic.zip')
const staging = () => {
  const result = { batches: [], fileBatches: [], stored: new Map(), targeted: [] }
  globalThis.archiveStaging = {
    sessions: (sessions) => { result.batches.push(sessions) },
    files(files) {
      result.fileBatches.push(files.length)
      for (const file of files) result.stored.set(file.id, file.blob)
    },
    types(types, ids) { result.targeted.push([new Map(types), new Set(ids)]) },
  }
  return result
}

test('large archive batches sessions and images, reports real counts, and targets only referenced MIME', async () => {
  const entries = base(70)
  for (let i = 0; i < 17; i++) {
    attach(entries, i, `id-${i}`, original(i))
    entries[original(i)] = Uint8Array.of(0xff, 0xd8, 0xff)
  }
  // A single original larger than the 4 MiB budget is written by itself.
  attach(entries, 17, 'large', original(17))
  entries[original(17)] = new Uint8Array(5 * 1024 * 1024)
  entries[original(17)].set(strToU8('GIF89a'))
  // No original: metadata must survive, but no MIME backfill is needed.
  attach(entries, 18, 'absent', null)
  const result = staging()
  const progress = []
  const zip = fixture(entries)
  await importArchive(await checkArchiveFormat(zip), undefined, (...counts) => progress.push(counts))
  assert.deepEqual(result.batches.map((batch) => batch.length), [32, 32, 6])
  assert.deepEqual(result.fileBatches, [16, 1, 1])
  assert.equal(result.stored.get('large').size, 5 * 1024 * 1024)
  assert.equal(result.stored.get('large').type, 'image/gif')
  assert.deepEqual(result.targeted[0][1], new Set(Array.from({ length: 18 }, (_, i) => `bench-${i}`)))
  assert.equal(result.batches.flat()[18].messages[0].files[0].isImage, true)
  assert.deepEqual(progress[0], [1, 90, 0, 70])
  assert.deepEqual(progress.at(-1), [90, 90, 70, 70])
  assert.ok(progress.every(([read, , staged], i) => !i || (read >= progress[i-1][0] && staged >= progress[i-1][2])))
})

test('duplicate image IDs use the earliest physical payload even when grouped reads reverse the order', async () => {
  const entries = base(4)
  attach(entries, 0, 'shared', original(0))
  attach(entries, 1, 'shared', original(1))
  attach(entries, 2, 'shared', null)
  entries[original(1)] = strToU8('GIF89a physical winner')
  entries[original(0)] = Uint8Array.of(0xff, 0xd8, 0xff)
  // The first central-directory record need not describe the first physical file.
  const zip = zipSync(entries, { level: 1 })
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength)
  const start = view.getUint32(zip.length - 22 + 16, true)
  const records = []
  for (let pos = start; pos < zip.length - 22;) {
    const length = 46 + [28, 30, 32].reduce((sum, field) => sum + view.getUint16(pos + field, true), 0)
    records.push(zip.slice(pos, pos + length))
    pos += length
  }
  let cursor = start
  for (const record of records.reverse()) { zip.set(record, cursor); cursor += record.length }
  const result = staging()
  await importArchive(await checkArchiveFormat(new File([zip], 'reordered.zip')))
  assert.equal(result.stored.size, 1)
  assert.equal(await result.stored.get('shared').text(), 'GIF89a physical winner')
  assert.deepEqual(result.targeted, [[new Map([['shared', 'image/gif']]), new Set(['bench-0', 'bench-1', 'bench-2'])]])
})

test('pre-index image must follow its owning session; foreign export_path is rejected', async () => {
  const entries = base(2)
  const idx = entries['chat_session_index.json']
  delete entries['chat_session_index.json']
  entries[original(0)] = Uint8Array.of(1)
  entries['chat_session_index.json'] = idx
  staging()
  await assert.rejects(importArchive(await checkArchiveFormat(fixture(entries))), { key: 'backupIncomplete' })
  const foreign = base(2)
  attach(foreign, 0, 'borrowed', original(1))
  foreign[original(1)] = Uint8Array.of(0xff, 0xd8, 0xff)
  await assert.rejects(importArchive(await checkArchiveFormat(fixture(foreign))), { key: 'backupInvalidFiles' })
  const valid = base(2)
  attach(valid, 0, 'own', original(0))
  const interleaved = { 'manifest.json': valid['manifest.json'], [session(0)]: valid[session(0)], [original(0)]: Uint8Array.of(0x42, 0x4d), ...valid }
  const result = staging()
  await importArchive(await checkArchiveFormat(fixture(interleaved)))
  assert.equal(result.stored.get('own').type, 'image/bmp')
})

test('even an unreferenced attachment with corrupt CRC rejects the import', async () => {
  const entries = base(1)
  entries[original(0)] = strToU8('unique ignored payload')
  const zip = Buffer.from(zipSync(entries, { level: 0 }))
  const pos = zip.indexOf('unique ignored payload')
  assert.ok(pos > 0)
  zip[pos] ^= 1
  staging()
  await assert.rejects(importArchive(await checkArchiveFormat(new File([zip], 'ignored.zip'))), { key: 'backupIncomplete' })
})

test('legacy signal cancels a large payload inside its next 512 KiB window', async () => {
  const entries = base(1)
  attach(entries, 0, 'large', original(0))
  entries[original(0)] = new Uint8Array(3 * 1024 * 1024)
  const signal = { aborted: false }
  let reads = 0
  class CancelFile extends File {
    slice(start, end) {
      if (start === 512 * 1024) { signal.aborted = true; reads++ }
      return super.slice(start, end)
    }
  }
  const file = new CancelFile([zipSync(entries, { level: 0 })], 'cancel.zip')
  const result = staging()
  await assert.rejects(importArchive(await checkArchiveFormat(file, signal), signal), { name: 'AbortError' })
  assert.equal(reads, 1)
  assert.deepEqual(result.fileBatches, [])
})

test('many small entries share bounded payload windows instead of a File.slice per header', async () => {
  const files = Object.fromEntries(Array.from({ length: 4000 }, (_, i) => [`items/${i}`, new Uint8Array(256)]))
  const zip = zipSync(files, { level: 0 })
  const directory = new DataView(zip.buffer, zip.byteOffset + zip.length - 22, 22).getUint32(16, true)
  const reads = []
  class CountedFile extends File {
    slice(start, end) { reads.push([start, end]); return super.slice(start, end) }
  }
  const { entries } = await openArchive(new CountedFile([zip], 'small-entries.zip'))
  const preflightReads = reads.length
  for await (const entry of entries) for await (const chunk of entry.stream) assert.equal(chunk.byteLength, 256)
  assert.equal(reads.length - preflightReads, Math.ceil(directory / (512 * 1024)))
  assert.ok(reads.every(([start, end]) => end - start <= 512 * 1024))
})

test('streamed ZIP validates data descriptors even for a skipped original', async () => {
  const entries = base(1)
  entries[original(0)] = strToU8('ignored original')
  const blob = await writeArchive(Object.entries(entries).map(([name, bytes]) => ({ name, blob: new Blob([bytes]) })))
  staging()
  await importArchive(await checkArchiveFormat(new File([blob], 'valid-stream.zip')))
  const zip = Buffer.from(await blob.arrayBuffer())
  const descriptor = zip.indexOf('ignored original') + 'ignored original'.length
  assert.equal(zip.readUInt32LE(descriptor), 0x08074b50)
  zip[descriptor + 4] ^= 1
  await assert.rejects(importArchive(await checkArchiveFormat(new File([zip], 'bad-stream.zip'))), { key: 'backupIncomplete' })
})

const zipLayout = (zip) => {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength)
  const end = zip.length - 22
  const directory = view.getUint32(end + 16, true)
  const entries = new Map()
  for (let record = directory; record < end;) {
    const nameLength = view.getUint16(record + 28, true)
    const name = strFromU8(zip.subarray(record + 46, record + 46 + nameLength))
    const offset = view.getUint32(record + 42, true)
    const data = offset + 30 + view.getUint16(offset + 26, true) + view.getUint16(offset + 28, true)
    entries.set(name, { record, offset, data, end: data + view.getUint32(record + 20, true) })
    record += 46 + nameLength + view.getUint16(record + 30, true) + view.getUint16(record + 32, true)
  }
  return { directory, entries, view }
}
const selected = (selection, ...ids) => Array.fromAsync(readArchiveSelection(selection, new Set(ids)))
const overlaps = ([a, b], { offset, end }) => a < end && b > offset

test('preview opens only manifest and index; selection reuses the directory and ignores unselected corruption', async () => {
  const entries = base(3)
  for (let i = 0; i < 3; i++) {
    attach(entries, i, `photo-${i}`, original(i))
    entries[original(i)] = strToU8('GIF89a sample image')
  }
  const zip = zipSync({ 'manifest.json': entries['manifest.json'], 'user.json': strToU8('not read'), ...entries }, { level: 0 })
  const layout = zipLayout(zip)
  zip[layout.entries.get(session(1)).data] ^= 1
  zip[layout.entries.get(original(2)).data] ^= 1
  const reads = []
  class CountedFile extends File {
    slice(start, end) { reads.push([start, end]); return super.slice(start, end) }
  }
  const preview = new AbortController()
  const selection = await prepareArchiveSelection(new CountedFile([zip], 'selected.zip'), preview.signal)
  const first = JSON.parse(strFromU8(entries['chat_session_index.json']))[0]
  assert.deepEqual(selection.sessions[0], first)
  assert.equal(selection.sessions.length, 3)
  for (const [path, range] of layout.entries) {
    if (path !== 'manifest.json' && path !== 'chat_session_index.json') {
      assert.ok(!reads.some((read) => overlaps(read, range)), `preview touched ${path}`)
    }
  }
  const previewReadCount = reads.length
  preview.abort() // the directory is shared, not the preview's AbortSignal
  const [row] = await selected(selection, 'bench-0')
  assert.equal(row.session.id, 'bench-0')
  assert.equal(row.files.values().next().value.type, 'image/gif')
  assert.ok(reads.slice(previewReadCount).every(([, end]) => end <= layout.directory))
  for (const path of [session(1), session(2), original(1), original(2)]) {
    assert.ok(!reads.some((read) => overlaps(read, layout.entries.get(path))), `selection touched ${path}`)
  }
  await assert.rejects(selected(selection, 'bench-1'), { key: 'backupIncomplete' })
  await assert.rejects(selected(selection, 'bench-2'), { key: 'backupIncomplete' })
})

test('selected attachments use session-scoped keys for each source ID and actual path, including hidden branches', async () => {
  const entries = base(2)
  const first = original(0, 'café')
  const second = original(0, 'alternate')
  entries[first] = Uint8Array.of(0xff, 0xd8, 0xff)
  entries[second] = strToU8('GIF89a branch')
  const data = JSON.parse(strFromU8(entries[session(0)]))
  const attachment = (path, isImage) => zipAttachment(data, 'shared', path, isImage)
  const root = data.messages[0]
  root.fragments.push({ type: 'FILE', files: [
    attachment(first, false), attachment(null), attachment(original(0, 'missing')), attachment(first),
    attachment(first.normalize('NFD')), zipAttachment(data, 'non-image-only', null, false),
  ] })
  data.messages.push({ ...root, id: 4, parent_id: 3, fragments: [{ type: 'FILE', files: [attachment(second)] }] })
  entries[session(0)] = json(data)
  attach(entries, 1, 'shared', original(1))
  entries[original(1)] = strToU8('BM other session')
  const index = JSON.parse(strFromU8(entries['chat_session_index.json']))
  index[0].message_count = data.messages.length
  entries['chat_session_index.json'] = json(index)
  const [a, b] = await selected(await prepareArchiveSelection(fixture(entries, 1)), 'bench-0', 'bench-1')
  const [nonImage, absent, notFound, jpeg, repeated, nonImageOnly] = a.session.messages[0].files
  const alternate = a.session.messages.find(({ id }) => id === '4').files[0]
  assert.equal(a.session.messages[0].selectedChildId, '2')
  assert.equal(a.session.messages.find(({ id }) => id === '4').parentId, '3')
  assert.equal(jpeg.id, repeated.id)
  assert.equal(absent.id, notFound.id)
  assert.equal(absent.id, nonImage.id)
  assert.equal(new Set([absent.id, jpeg.id, alternate.id, nonImageOnly.id]).size, 4)
  assert.equal(a.fileSources.size, 4)
  assert.equal(a.fileSources.get(nonImageOnly.id), 'non-image-only')
  for (const ref of [nonImage, absent, notFound, jpeg, alternate]) {
    assert.equal(a.fileSources.get(ref.id), 'shared')
  }
  assert.equal(a.files.size, 2)
  assert.equal(a.files.get(jpeg.id).type, 'image/jpeg')
  assert.equal(await a.files.get(alternate.id).text(), 'GIF89a branch')
  assert.equal(alternate.mimeType, 'image/gif')
  assert.equal(a.files.has(nonImage.id), false)
  assert.equal(a.files.has(nonImageOnly.id), false)
  assert.equal(a.missingOriginals, 1)
  const other = b.session.messages[0].files[0]
  assert.equal(b.fileSources.get(other.id), 'shared')
  assert.equal(await b.files.get(other.id).text(), 'BM other session')
})

test('selection validates trees and image ownership of selected session JSON, not index previews', async () => {
  const run = async (edit, key) => {
    const entries = base(2)
    const data = JSON.parse(strFromU8(entries[session(0)]))
    edit(data)
    entries[session(0)] = json(data)
    const selection = await prepareArchiveSelection(fixture(entries))
    assert.equal((await selected(selection, 'bench-1')).length, 1)
    await assert.rejects(selected(selection, 'bench-0'), { key })
  }
  await run((data) => { data.messages[2].parent_id = 99 }, 'backupInvalidBranches')
  await run((data) => { data.current_message_id = 99 }, 'backupInvalidBranches')
  await run((data) => { data.id = 'bench-1' }, 'backupIncomplete')
  for (const path of [original(1), original(0, '../bench-1_files/pic')]) {
    await run((data) => {
      data.messages.push({ ...data.messages[0], id: 4, parent_id: 3,
        fragments: [{ type: 'FILE', files: [zipAttachment(data, 'foreign', path)] }],
      })
    }, 'backupInvalidFiles')
  }
})

test('empty v3 previews work and missing, malformed, and inconsistent indexes are rejected', async () => {
  const empty = await prepareArchiveSelection(fixture(base(0)))
  assert.deepEqual(empty.sessions, [])
  assert.deepEqual(await selected(empty), [])
  await assert.rejects(selected(empty, 'stale'), { key: 'backupIncomplete' })
  const entries = base(2)
  const originalIndex = JSON.parse(strFromU8(entries['chat_session_index.json']))
  for (const value of [[], [originalIndex[0], originalIndex[0]], [originalIndex[0], { ...originalIndex[1], id: 'absent' }]]) {
    entries['chat_session_index.json'] = json(value)
    await assert.rejects(prepareArchiveSelection(fixture(entries)), { key: 'backupIncomplete' })
  }
  entries['chat_session_index.json'] = strToU8('not JSON')
  await assert.rejects(prepareArchiveSelection(fixture(entries)), { key: 'backupInvalidJson' })
  delete entries['chat_session_index.json']
  await assert.rejects(prepareArchiveSelection(fixture(entries)), { key: 'backupIncomplete' })
})

test('selection accepts interleaved v3 originals with an optional user record and omitted pins', async () => {
  const entries = base(2)
  attach(entries, 0, 'inside', original(0))
  const data = JSON.parse(strFromU8(entries[session(0)]))
  const index = JSON.parse(strFromU8(entries['chat_session_index.json']))
  delete data.pinned
  delete index[0].pinned
  const file = fixture({
    'manifest.json': entries['manifest.json'], 'user.json': json({}),
    [session(0)]: json(data), [original(0)]: Uint8Array.of(0x42, 0x4d),
    [session(1)]: entries[session(1)], 'chat_session_index.json': json(index),
  }, 1)
  const selection = await prepareArchiveSelection(file)
  assert.equal(selection.sessions[0].pinned, false)
  const [row] = await selected(selection, 'bench-0')
  assert.equal(row.session.pinned, undefined)
  assert.equal(row.files.values().next().value.type, 'image/bmp')
})

test('selection rejects oversized manifest/index/session/original entries without reading them', async () => {
  const MIB = 1024 * 1024
  const entries = base(1)
  attach(entries, 0, 'large', original(0))
  entries[original(0)] = strToU8('GIF89a example')
  const oversized = (path, limit) => {
    const zip = zipSync(entries, { level: 1 })
    const { view, entries: records } = zipLayout(zip)
    const range = records.get(path)
    assert.equal(view.getUint16(range.record + 10, true), 8)
    view.setUint32(range.record + 24, limit + 1, true)
    class MeasuredFile extends File {
      slice(start, end) {
        // The format magic can read the first four bytes of the manifest's local header.
        if (start !== 0 || end !== 4) assert.ok(!overlaps([start, end], range), `read oversized ${path}`)
        return super.slice(start, end)
      }
    }
    return new MeasuredFile([zip], 'too-large.zip')
  }
  await assert.rejects(prepareArchiveSelection(oversized('manifest.json', MIB)), ArchiveLimitError)
  await assert.rejects(prepareArchiveSelection(oversized('chat_session_index.json', 16 * MIB)), ArchiveLimitError)
  for (const [path, limit] of [[session(0), 64 * MIB], [original(0), 128 * MIB]]) {
    const selection = await prepareArchiveSelection(oversized(path, limit))
    await assert.rejects(selected(selection, 'bench-0'), ArchiveLimitError)
  }
})

test('selection accepts a 64 MiB original and can abort inside an original between bounded reads', async () => {
  const entries = base(1)
  attach(entries, 0, 'large', original(0))
  const size = 64 * 1024 * 1024
  entries[original(0)] = new Uint8Array(size)
  entries[original(0)].set(strToU8('GIF89a'))
  const [row] = await selected(await prepareArchiveSelection(fixture(entries, 1)), 'bench-0')
  assert.equal(row.files.values().next().value.size, size)

  entries[original(0)] = entries[original(0)].slice(0, 768 * 1024)
  const zip = zipSync(entries, { level: 0 })
  const { data } = zipLayout(zip).entries.get(original(0))
  const controller = new AbortController()
  const imageReads = []
  class CancelFile extends File {
    slice(start, end) {
      if (start >= data && start < data + entries[original(0)].length) {
        imageReads.push(end - start)
        if (imageReads.length === 2) controller.abort()
      }
      return super.slice(start, end)
    }
  }
  const selection = await prepareArchiveSelection(new CancelFile([zip], 'cancel.zip'))
  await assert.rejects(Array.fromAsync(readArchiveSelection(selection, new Set(['bench-0']), controller.signal)), { name: 'AbortError' })
  assert.deepEqual(imageReads, [256 * 1024, 256 * 1024])
})

const localSession = (id = '会话-é', attachments = []) => ({
  id, title: '标题🌿', pinned: true, originSessionId: 'older-source',
  createdAt: 1795788000000, updatedAt: 1795788001000,
  messages: [{ id: 'q', role: 'user', content: '提问', createdAt: 1795788000000, files: attachments }],
})
const localImage = (id) => ({ id, name: '图片-é.png', serverId: null, size: 3, isImage: true, mimeType: 'image/jpeg' })

test('export preserves pins/source and applies exact ZIP size, including multibyte names and index', async () => {
  const session = localSession(undefined, [localImage('source-file')])
  let loads = 0
  const loadFile = async (id) => {
    assert.equal(id, 'source-file')
    loads++
    return new Blob([Uint8Array.of(0xff, 0xd8, 0xff)])
  }
  const { size } = await exportArchive([session], { loadFile })
  const blob = await exportArchive([session], { loadFile, maxBytes: size })
  assert.equal(blob.size, size)
  await assert.rejects(exportArchive([session], { loadFile, maxBytes: size - 1 }), ArchiveLimitError)
  assert.equal(loads, 3)
  const entries = unzipSync(new Uint8Array(await blob.arrayBuffer()))
  const raw = JSON.parse(strFromU8(entries[`chat_sessions/${session.id}.json`]))
  const index = JSON.parse(strFromU8(entries['chat_session_index.json']))
  assert.equal(raw.pinned, true)
  assert.deepEqual(raw.ds_api_chat_origin_v1, { origin_session_id: 'older-source' })
  assert.equal(index[0].pinned, true)
  assert.equal(index[0].ds_api_chat_origin_v1, undefined)
  raw.ds_api_chat_origin_v1.fingerprint = 'external-claim'
  assert.deepEqual(readSessionFile(raw).ds_api_chat_origin_v1, { origin_session_id: 'older-source' })
  const selection = await prepareArchiveSelection(new File([blob], 'roundtrip.zip'))
  assert.equal(selection.sessions[0].pinned, true)
  const [row] = await selected(selection, session.id)
  assert.equal(row.session.pinned, true)
  assert.equal(row.session.originSessionId, 'older-source')
  assert.equal(row.files.values().next().value.type, 'image/jpeg')
})

test('export exits before reading the rest of a session list or streaming an over-budget image', async () => {
  const first = localSession('first')
  const { size } = await exportArchive([first])
  let yielded = 0
  let closed = false
  async function* sessions(start) {
    try {
      yielded++
      yield start
      yielded++
      yield localSession('second')
    } finally {
      closed = true
    }
  }
  await assert.rejects(exportArchive(sessions(first), { maxBytes: size - 1 }), ArchiveLimitError)
  assert.equal(yielded, 1)
  assert.equal(closed, true)
  const loaded = []
  class NoReadBlob extends Blob {
    stream() { assert.fail('attempted to stream an over-budget original') }
  }
  await assert.rejects(exportArchive([localSession('with-files', [localImage('one'), localImage('two')])], {
    maxBytes: size,
    loadFile: async (id) => {
      loaded.push(id)
      return new NoReadBlob([new Uint8Array(size)])
    },
  }), ArchiveLimitError)
  assert.deepEqual(loaded, ['one'])
})

test('aborting an active export cancels the original stream', { timeout: 3000 }, async () => {
  const controller = new AbortController()
  const { promise: started, resolve: start } = Promise.withResolvers()
  let canceled = false
  class DelayedBlob extends Blob {
    stream() {
      return new ReadableStream({
        pull() { start(); return new Promise(() => {}) },
        cancel() { canceled = true },
      })
    }
  }
  const exporting = exportArchive([localSession('cancel', [localImage('pending')])], {
    signal: controller.signal,
    loadFile: async () => new DelayedBlob(['never read']),
  })
  await started
  controller.abort()
  await assert.rejects(exporting, { name: 'AbortError' })
  assert.equal(canceled, true)
})

test('a referenced zero-byte original is present and must still pass CRC', async () => {
  const entries = base(1)
  const path = original(0)
  attach(entries, 0, 'zero', path)
  entries[path] = new Uint8Array()
  const zip = zipSync(entries, { level: 0 })
  const [row] = await selected(await prepareArchiveSelection(new File([zip], 'empty-image.zip')), 'bench-0')
  assert.equal(row.missingOriginals, 0)
  assert.equal(row.files.values().next().value.size, 0)
  const { entries: records, view } = zipLayout(zip)
  const { record, offset } = records.get(path)
  view.setUint32(record + 16, 1, true)
  view.setUint32(offset + 14, 1, true)
  await assert.rejects(selected(await prepareArchiveSelection(new File([zip], 'bad-crc.zip')), 'bench-0'), { key: 'backupIncomplete' })
})
