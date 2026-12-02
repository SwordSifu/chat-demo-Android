import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { test } from 'node:test'

// Exercise the real importer/canonicalization, using the same module-hook pattern as the ZIP tests.
const root = new URL('../src/', import.meta.url).href
const dbKey = Symbol.for('library-import-test-db')
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (
      context.parentURL?.startsWith(root) &&
      specifier.startsWith('.') &&
      specifier.endsWith('.js')
    ) {
      return next(specifier.replace(/\.js$/, '.ts'), context)
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url === `${root}services/chat/db.ts`) {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          const db = () => globalThis[Symbol.for('library-import-test-db')]
          export const clearStaging = (...args) => db().clearStaging(...args)
          export const loadSessionSummaries = (...args) => db().loadSessionSummaries(...args)
          export const loadSession = (...args) => db().loadSession(...args)
          export const loadFile = (...args) => db().loadFile(...args)
          export const stageArchiveSession = (...args) => db().stageArchiveSession(...args)
          export const commitAppendStaging = (...args) => db().commitAppendStaging(...args)
          export const reportStorageError = () => () => {}
        `,
      }
    }
    if (url === `${root}i18n/index.ts`) {
      return {
        format: 'module',
        shortCircuit: true,
        source: 'export const translate = key => key; export const isTranslationKey = () => false',
      }
    }
    if (url.startsWith(root) && url.endsWith('.ts')) {
      return {
        format: 'module',
        shortCircuit: true,
        source: stripTypeScriptTypes(readFileSync(new URL(url), 'utf8'), { mode: 'transform' }),
      }
    }
    return next(url, context)
  },
})
globalThis.__API_ORIGIN__ = 'https://api.example.test'
const { appendArchiveSelection } = await import('../src/services/chat/libraryImport.ts')
const { toSessionSummary } = await import('../src/services/chat/types.ts')
const { getVisibleMessages } = await import('../src/services/chat/branches.ts')
const { toSessionFile } = await import('../src/services/chat/history/toArchive.ts')
const { readSessionFile } = await import('../src/services/chat/history/schema.ts')
const { toLocalSession } = await import('../src/services/chat/history/toLocal.ts')
hook.deregister()
delete globalThis.__API_ORIGIN__

function memoryDB(initial = [], initialFiles = []) {
  const sessions = new Map(initial.map((session) => [session.id, session]))
  const files = new Map(initialFiles)
  const staged = new Map()
  const originals = new Map()
  const detailReads = []
  const fileReads = []
  const events = []
  const db = {
    sessions,
    files,
    staged,
    originals,
    detailReads,
    fileReads,
    events,
    async clearStaging() {
      staged.clear()
      originals.clear()
      events.push('clear')
    },
    async loadSessionSummaries() {
      return [...sessions.values()].map(toSessionSummary)
    },
    async loadSession(id) {
      detailReads.push(id)
      return sessions.get(id)
    },
    async loadFile(id) {
      fileReads.push(id)
      return files.get(id)
    },
    async stageArchiveSession(session, newFiles) {
      events.push('stage')
      assert.ok(!staged.has(session.id))
      staged.set(session.id, session)
      for (const { id, blob } of newFiles) {
        assert.ok(!originals.has(id))
        originals.set(id, blob)
      }
    },
    async commitAppendStaging() {
      events.push('commit')
      if (db.commitError) {
        throw db.commitError
      }
      for (const [id, session] of staged) {
        assert.ok(!sessions.has(id))
        sessions.set(id, session)
      }
      for (const [id, original] of originals) {
        assert.ok(!files.has(id))
        files.set(id, original)
      }
      const added = [...staged.values()].map(toSessionSummary)
      staged.clear()
      originals.clear()
      return added
    },
  }
  globalThis[dbKey] = db
  return db
}

const date = 1795788000000
const photo = (bytes, type = 'image/png') => new Blob([bytes], { type })
const attachment = (id, isImage = true) => ({
  id,
  isImage,
  name: isImage ? 'pic.png' : 'note.txt',
  size: 3,
  mimeType: '',
  serverId: 'local-server-reference',
  imageSizeCheckedFor: 'local-server-reference',
})

function chat(
  id,
  { fileId = 'temporary', active = 'front', hidden = 'hidden', usage, ...meta } = {}
) {
  const root = `${id}-root`
  const front = `${id}-front`
  const branch = `${id}-branch`
  const follow = `${id}-follow`
  return {
    id,
    title: 'Archive chat',
    createdAt: date,
    updatedAt: date + 10,
    rootMessageId: root,
    ...meta,
    messages: [
      {
        id: root,
        parentId: null,
        selectedChildId: active === 'front' ? front : branch,
        role: 'user',
        createdAt: date,
        content: 'Prompt',
        files: [attachment(fileId)],
      },
      {
        id: front,
        parentId: root,
        role: 'assistant',
        createdAt: date + 1,
        prefix: false,
        status: 'done',
        model: null,
        blocks: [{ type: 'text', text: 'Visible' }],
      },
      {
        id: branch,
        parentId: root,
        selectedChildId: follow,
        role: 'assistant',
        createdAt: date + 2,
        prefix: false,
        status: 'done',
        model: null,
        replyUsage: usage,
        blocks: [{ type: 'text', text: hidden }],
      },
      {
        id: follow,
        parentId: branch,
        role: 'user',
        createdAt: date + 3,
        content: 'Follow-up',
        files: [attachment(fileId)],
      },
    ],
  }
}

const zipRoundTrip = (session) =>
  toLocalSession(readSessionFile(toSessionFile(session, () => null))).session
const row = (
  session,
  blob,
  { fileSource = 'official-file', missingOriginals = 0, extraSources = [] } = {}
) => {
  const id = session.messages[0].files[0].id
  return {
    session,
    files: blob ? new Map([[id, blob]]) : new Map(),
    fileSources: new Map([[id, fileSource], ...extraSources]),
    missingOriginals,
  }
}
async function* selected(...items) {
  yield* items
}

const stats = ({ added, ...rest }) => ({ added: added.length, ...rest })

// These assertions cover fingerprint/dedup and staging orchestration. Actual DB rollback and refcount
// semantics are tested in the browser, not by attributing transactional semantics to this stand-in.
test('summary has the old shape unless library metadata is defined', () => {
  const session = chat('old', {
    pinned: undefined,
    originSessionId: undefined,
    importFingerprint: undefined,
  })
  const core = { id: session.id, title: session.title, createdAt: date, updatedAt: date + 10 }
  assert.deepEqual(toSessionSummary(session), core)
  assert.deepEqual(
    toSessionSummary({
      ...session,
      pinned: false,
      originSessionId: 'source',
      importFingerprint: 'v1:receipt',
    }),
    {
      ...core,
      pinned: false,
      originSessionId: 'source',
      importFingerprint: 'v1:receipt',
    }
  )
})

test('an existing exact v3 original is found without loading unrelated bodies', async () => {
  const existing = chat('source', { fileId: 'original-id' })
  existing.messages[1].blocks = [
    { type: 'text', text: 'Vis' },
    { type: 'text', text: 'ible' },
  ]
  existing.messages[2].status = 'pending'
  existing.messages[1].usage = {
    input_tokens: 6,
    output_tokens: 4,
    cache_read_input_tokens: 1,
    cache_creation_input_tokens: 3,
  }
  const blob = photo('abc')
  const db = memoryDB([existing, chat('unrelated')], [['original-id', blob]])
  const archived = zipRoundTrip(existing)
  archived.pinned = true
  archived.updatedAt += 2000
  archived.messages[0].files[0].id = archived.messages[3].files[0].id = 'temporary-key'
  const onItem = []
  const result = await appendArchiveSelection(selected(row(archived, photo('abc', 'image/jpeg'))), {
    onCommit: () => assert.fail('Nothing to commit'),
    onItem: (number) => onItem.push(number),
  })
  assert.deepEqual(stats(result), { added: 0, duplicates: 1, conflicts: 0, missingOriginals: 0 })
  assert.deepEqual(onItem, [1])
  assert.deepEqual(db.detailReads, ['source'])
  assert.deepEqual(db.fileReads, ['original-id'])
  assert.deepEqual(db.events, ['clear'])
  assert.equal(db.sessions.get('source'), existing)
})

test('a legacy exact export is still a duplicate when v3 normalizes partial search results', async () => {
  const existing = chat('source')
  existing.messages[1].blocks.push(
    {
      type: 'server_tool_use',
      id: 'search',
      name: 'deepseek_web_search',
      kind: 'search',
      caller: { type: 'direct' },
      input: { action: 'search', query: 'query', queries: ['query'] },
    },
    {
      type: 'web_search_tool_result',
      tool_use_id: 'search',
      kind: 'search',
      content: [
        {
          type: 'web_search_result',
          url: 'https://example.test/',
          title: 'Partial result',
          snippet: '',
          site_icon: null,
          site_name: null,
          page_age: null,
          encrypted_content: '',
        },
        { type: 'web_search_tool_result_error', error_code: 'unavailable' },
      ],
    }
  )
  memoryDB([existing])
  const result = await appendArchiveSelection(selected(row(zipRoundTrip(existing))))
  assert.deepEqual(stats(result), { added: 0, duplicates: 1, conflicts: 0, missingOriginals: 0 })
})

test('receipt survives local rename and identifies reimports across local IDs', async () => {
  const db = memoryDB()
  const source = chat('first-zip-id', { originSessionId: 'canonical-origin', pinned: true })
  const items = [row(source, photo('pic'))]
  const result = await appendArchiveSelection(selected(...items), {
    onCommit: () => db.events.push('saving'),
    onItem: (number) => db.events.push(`row:${number}`),
  })
  assert.deepEqual(db.events, ['clear', 'stage', 'row:1', 'saving', 'commit'])
  assert.equal(result.added.length, 1)
  const [summary] = result.added
  assert.notEqual(summary.id, source.id)
  assert.notEqual(summary.id, source.originSessionId)
  assert.equal(summary.pinned, true)
  assert.equal(summary.originSessionId, source.originSessionId)
  assert.match(summary.importFingerprint, /^v1:[a-f0-9]{64}$/)

  const firstImport = db.sessions.get(summary.id)
  const repack = zipRoundTrip(firstImport)
  repack.originSessionId = source.originSessionId
  repack.updatedAt += 2000
  repack.pinned = false
  db.sessions.set(summary.id, { ...firstImport, title: 'My renamed chat', pinned: false })
  const again = await appendArchiveSelection(selected(...items, row(repack, photo('pic'))))
  assert.deepEqual(stats(again), { added: 0, duplicates: 2, conflicts: 0, missingOriginals: 0 })
  assert.deepEqual(db.detailReads, [])
  assert.deepEqual(db.fileReads, [])
  assert.equal(db.sessions.get(summary.id).title, 'My renamed chat')
})

test('same-source changes to the full tree, active branch, usage or image bytes are separate versions', async () => {
  const db = memoryDB()
  const originSessionId = 'common-origin'
  const same = photo('abc')
  const receipt = { hit: 1, miss: 2, output: 3, contextLimit: 1_000_000 }
  const version = (id, details, original = same) =>
    row(
      chat(id, {
        originSessionId,
        usage: receipt,
        ...details,
      }),
      original
    )
  const result = await appendArchiveSelection(
    selected(
      version('base'),
      version('repack', { fileId: 'other-temp-key', pinned: true, updatedAt: date + 999 }),
      version('branch-changed', { active: 'branch' }),
      version('text-changed', { hidden: 'Hidden branch was edited' }),
      version('usage-changed', { usage: { ...receipt, hit: 2, miss: 1 } }),
      version('bytes-changed', {}, photo('abd')),
      version('different-source', { originSessionId: 'different' })
    )
  )
  assert.deepEqual(stats(result), { added: 6, duplicates: 1, conflicts: 4, missingOriginals: 0 })
  assert.equal(new Set(result.added.map(({ id }) => id)).size, 6)
  assert.equal(new Set(result.added.map(({ importFingerprint }) => importFingerprint)).size, 5)
  const visible = [...db.sessions.values()].map((session) =>
    getVisibleMessages(session).map(({ id }) => id)
  )
  assert.ok(visible.some((ids) => ids.at(-1) === 'branch-changed-follow'))
})

test('all branches remap keys; sharing needs matching FILE.id and bytes, never an active original', async () => {
  const active = chat('active', { fileId: 'official-file' })
  const db = memoryDB([active], [['official-file', photo('old')]])
  const example = (id, bytes, fileSource) => {
    const session = chat(id)
    session.messages[0].files.push(attachment('missing'), attachment('non-image', false))
    const item = row(session, photo(bytes), {
      fileSource,
      missingOriginals: 1,
      extraSources: [
        ['missing', 'official-file'],
        ['non-image', 'official-file'],
      ],
    })
    item.files.set('non-image', photo('abc')) // Should never be staged for a non-image attachment.
    return item
  }
  const result = await appendArchiveSelection(
    selected(
      example('a', 'abc', 'official-file'),
      example('b', 'abc', 'official-file'),
      example('c', 'abd', 'official-file'),
      example('d', 'abc', 'other-file')
    )
  )
  assert.deepEqual(stats(result), { added: 4, duplicates: 0, conflicts: 0, missingOriginals: 4 })
  const bySource = new Map(
    result.added.map(({ id, originSessionId }) => [originSessionId, db.sessions.get(id)])
  )
  const imageKey = (id) => bySource.get(id).messages[0].files[0].id
  assert.equal(imageKey('a'), imageKey('b'))
  assert.equal(new Set([imageKey('a'), imageKey('c'), imageKey('d'), 'official-file']).size, 4)
  assert.deepEqual(db.fileReads, [])
  assert.equal(db.files.size, 4)
  const withoutOriginal = []
  for (const session of bySource.values()) {
    const [image, missing, nonImage] = session.messages[0].files
    assert.equal(session.messages[3].files[0].id, image.id)
    assert.equal(image.mimeType, 'image/png')
    assert.equal(image.serverId, null)
    assert.equal(Object.hasOwn(image, 'imageSizeCheckedFor'), false)
    assert.equal(nonImage.isImage, false)
    assert.equal(missing.isImage, true)
    withoutOriginal.push(missing.id, nonImage.id)
  }
  assert.equal(new Set(withoutOriginal).size, 8)
  assert.ok(withoutOriginal.every((id) => !db.files.has(id)))
  assert.equal(await db.files.get('official-file').text(), 'old')
})

test('a large original is hashed in bounded slices including the last chunk', async () => {
  const limit = 2 * 1024 * 1024
  class ChunkedBlob extends Blob {
    reads = []
    arrayBuffer() {
      assert.fail('Cannot load a whole large original')
    }
    slice(start, end) {
      this.reads.push([start, end])
      return super.slice(start, end)
    }
  }
  const pixels = new Uint8Array(limit + 4)
  const existing = new ChunkedBlob([pixels])
  const exact = new ChunkedBlob([pixels])
  pixels[pixels.length - 1] = 1
  const different = new ChunkedBlob([pixels])
  memoryDB([chat('source')], [['temporary', existing]])
  const result = await appendArchiveSelection(
    selected(
      row(chat('copy', { originSessionId: 'source' }), exact),
      row(chat('change', { originSessionId: 'source' }), different)
    )
  )
  assert.deepEqual(stats(result), { added: 1, duplicates: 1, conflicts: 1, missingOriginals: 0 })
  for (const { reads } of [existing, exact, different]) {
    assert.deepEqual(reads, [
      [0, limit],
      [limit, limit + 4],
    ])
  }
})

test('abort during staging cleans staged rows and does not request the next archive row', async () => {
  const existing = chat('kept')
  const db = memoryDB([existing])
  const controller = new AbortController()
  async function* rows() {
    yield row(chat('cancelled'), photo('abc'))
    assert.fail('Cancellation should close the iterator')
  }
  await assert.rejects(
    appendArchiveSelection(rows(), {
      signal: controller.signal,
      onItem: () => controller.abort(),
      onCommit: () => assert.fail('Cancelled work cannot commit'),
    }),
    { name: 'AbortError' }
  )
  assert.deepEqual(db.events, ['clear', 'stage', 'clear'])
  assert.deepEqual([...db.sessions.values()], [existing])
  assert.equal(db.files.size + db.staged.size + db.originals.size, 0)
})

test('late ZIP and commit errors clean staging and keep their original error', async () => {
  const db = memoryDB()
  const input = row(chat('incoming'), photo('abc'))
  const corrupt = new Error('Synthetic archive failure')
  async function* broken() {
    yield input
    throw corrupt
  }
  await assert.rejects(appendArchiveSelection(broken()), (error) => error === corrupt)
  assert.deepEqual(db.events, ['clear', 'stage', 'clear'])
  db.events.length = 0
  const quota = new DOMException('Synthetic commit failure', 'QuotaExceededError')
  db.commitError = quota
  await assert.rejects(appendArchiveSelection(selected(input)), (error) => error === quota)
  assert.deepEqual(db.events, ['clear', 'stage', 'commit', 'clear'])
  assert.equal(db.sessions.size + db.files.size + db.staged.size + db.originals.size, 0)
})
