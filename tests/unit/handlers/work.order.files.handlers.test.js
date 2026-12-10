'use strict'

const test = require('brittle')
const handlers = require('../../../workers/lib/server/handlers/work.order.files.handlers')
const { createMockCtxWithOrks, requireWithFastActionPolling } = require('../helpers/mockHelpers')

const RACK = 'inventory-work_order-rack-x'
const OPEN_WO = {
  id: 'wo-1',
  code: 'IVI-2-0001',
  type: 'inventory-work_order',
  info: { status: 'open', files: [] }
}
const CLOSED_WO = {
  id: 'wo-1',
  code: 'IVI-2-0001',
  type: 'inventory-work_order',
  info: { status: 'closed', files: [] }
}

const mockAuthLib = {
  getTokenPerms: async () => ({ permissions: ['inventory:rw', 'work_order:rw', 'actions:rw'] })
}
const userMeta = (email = 'op@test') => ({
  _info: { authToken: 'tok', user: { metadata: { email } } }
})

const MiB = 1024 * 1024
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04])
const RAR5 = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00])
const MZ = Buffer.from([0x4d, 0x5a, 0x90, 0x00])

// A multipart file part as @fastify/multipart hands it over: the content
// arrives as a stream of pieces. pulled counts the bytes read so far.
function mockFile (mimetype, content, filename = 'file.bin', { pieceBytes = 64 * 1024, truncated = false } = {}) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content)
  const part = { filename, mimetype, pulled: 0 }
  part.file = {
    truncated: false,
    async * [Symbol.asyncIterator] () {
      for (let i = 0; i < buf.length; i += pieceBytes) {
        const piece = buf.subarray(i, i + pieceBytes)
        part.pulled += piece.length
        yield piece
      }
      if (truncated) this.truncated = true
    }
  }
  return part
}

function archive (head, bytes) {
  const buf = Buffer.alloc(bytes)
  for (let i = 0; i < bytes; i++) buf[i] = (i * 31 + 7) & 0xff
  head.copy(buf)
  return buf
}

// A WO rack with chunk mode and ranged reads. storeFails maps a call number
// (1-based) to the error the rack throws on that call. An updateThing push is
// applied to the WO, as the instant action is, unless pushResult overrides
// its answer; setWo swaps the WO a later read returns.
function buildCtx ({ wo = OPEN_WO, conf = {}, orks = [{ rpcPublicKey: 'k' }], storeFails = {}, blob, onStore = () => {}, pushResult, confirms = true } = {}) {
  const pushed = []
  const fileCalls = []
  const uploads = new Map()
  let storeCalls = 0
  const handler = async (key, method, params) => {
    if (method === 'listThings') return key === 'k' && wo ? [wo] : []
    if (key !== 'k') return null
    if (method === 'storeFile' || method === 'loadFile' || method === 'removeFile') {
      fileCalls.push({ method, params })
    }
    if (method === 'storeFile') {
      onStore(params)
      storeCalls++
      if (storeFails[storeCalls]) throw new Error(storeFails[storeCalls])
      const chunk = Buffer.from(params.contentBase64, 'base64')
      let up
      if (params.chunkIndex === 0) {
        up = { id: `up-${uploads.size + 1}`, n: uploads.size + 1, parts: [] }
        uploads.set(up.id, up)
      } else {
        up = uploads.get(params.uploadId)
        if (!up) throw new Error('[HRPC_ERR]=[HRPC_ERR]=ERR_FILE_UPLOAD_NOT_FOUND')
      }
      up.parts.push(chunk)
      const size = up.parts.reduce((n, b) => n + b.length, 0)
      if (!params.lastChunk) return { uploadId: up.id, chunkIndex: params.chunkIndex, size }
      up.content = Buffer.concat(up.parts)
      return { id: `file-${up.n}`, name: params.name, mime: params.mime, size, blobRef: { blockMap: true }, ts: 100, user: params.user }
    }
    if (method === 'loadFile') {
      const content = blob ?? Buffer.from('hello')
      if (params.offset === undefined) return { contentBase64: content.toString('base64') }
      const buf = content.subarray(params.offset, params.offset + params.length)
      return { contentBase64: buf.toString('base64'), offset: params.offset, length: buf.length, size: content.length }
    }
    if (method === 'removeFile') return { cleared: true }
    if (method === 'pushAction') {
      pushed.push(params)
      if (pushResult) return pushResult
      if (wo && params.action === 'updateThing') wo = { ...wo, info: { ...wo.info, ...params.params[0].info } }
      return { id: 'act-1', errors: [] }
    }
    if (method === 'getActionsBatch') return confirms ? params.ids.map(() => ({ type: 'done', action: { targets: {} } })) : []
    return null
  }
  const ctx = createMockCtxWithOrks(orks, handler)
  ctx.authLib = mockAuthLib
  ctx.conf = { ...ctx.conf, workOrderFileChunkRetryDelayMs: 0, ...conf }
  ctx._workOrderRackId = RACK
  const stored = () => [...uploads.values()].find(u => u.content)?.content
  return { ctx, pushed, fileCalls, stored, getWo: () => wo, setWo: (next) => { wo = next } }
}

async function readAll (body) {
  if (Buffer.isBuffer(body)) return body
  const parts = []
  for await (const b of body) parts.push(b)
  return Buffer.concat(parts)
}

test('handlers: uploadWorkOrderFile 404s when WO is missing', async (t) => {
  const { ctx } = buildCtx({ wo: null })
  await t.exception(
    () => handlers.uploadWorkOrderFile(ctx, {
      ...userMeta(),
      params: { id: 'wo-x' },
      file: async () => mockFile('image/png', 'AAAA')
    }),
    /ERR_WORK_ORDER_NOT_FOUND/
  )
})

test('handlers: uploadWorkOrderFile rejects on closed WO', async (t) => {
  const { ctx } = buildCtx({ wo: CLOSED_WO })
  await t.exception(
    () => handlers.uploadWorkOrderFile(ctx, {
      ...userMeta(),
      params: { id: 'wo-1' },
      file: async () => mockFile('image/png', 'AAAA')
    }),
    /ERR_WO_INVALID_STATUS_TRANSITION/
  )
})

test('handlers: uploadWorkOrderFile rejects disallowed mime', async (t) => {
  const { ctx } = buildCtx()
  await t.exception(
    () => handlers.uploadWorkOrderFile(ctx, {
      ...userMeta(),
      params: { id: 'wo-1' },
      file: async () => mockFile('application/x-msdownload', 'AAAA', 'evil.exe')
    }),
    /ERR_FILE_MIME_NOT_ALLOWED/
  )
})

test('handlers: uploadWorkOrderFile rejects oversize', async (t) => {
  const { ctx } = buildCtx({ conf: { workOrderFileMaxBytes: 4 } })
  await t.exception(
    () => handlers.uploadWorkOrderFile(ctx, {
      ...userMeta(),
      params: { id: 'wo-1' },
      file: async () => mockFile('image/png', 'AAAAAAAAA')
    }),
    /ERR_FILE_TOO_LARGE/
  )
})

test('handlers: uploadWorkOrderFile rejects when file count cap reached', async (t) => {
  const woWithCap = {
    id: 'wo-1', info: { status: 'open', files: Array.from({ length: 2 }, (_, i) => ({ id: `f-${i}` })) }
  }
  const { ctx } = buildCtx({ wo: woWithCap, conf: { workOrderFileCountCap: 2 } })
  await t.exception(
    () => handlers.uploadWorkOrderFile(ctx, {
      ...userMeta(),
      params: { id: 'wo-1' },
      file: async () => mockFile('image/png', 'AAAA')
    }),
    /ERR_WO_FILE_COUNT_CAP_REACHED/
  )
})

test('handlers: uploadWorkOrderFile happy path stores blob and appends file metadata', async (t) => {
  const { ctx, pushed, fileCalls } = buildCtx()
  const out = await handlers.uploadWorkOrderFile(ctx, {
    ...userMeta(),
    params: { id: 'wo-1' },
    file: async () => mockFile('image/png', 'AAAA', 'photo.png')
  })
  t.is(out.id, 'file-1')
  t.is(out.mime, 'image/png')
  t.is(out.size, 4)
  t.is(pushed.length, 1, 'one pushAction updateThing fired')
  t.is(pushed[0].action, 'updateThing')
  t.is(pushed[0].params[0].info.files.length, 1)
  t.is(pushed[0].params[0].info.files[0].id, 'file-1')
  t.is(fileCalls[0].method, 'storeFile', 'uses the generic storeFile RPC')
  t.is(fileCalls[0].params.type, 'work_order', 'tags the call with the work_order file type')
  t.is(fileCalls.length, 1, 'a small file goes in one chunk')
  t.is(fileCalls[0].params.chunkIndex, 0)
  t.is(fileCalls[0].params.lastChunk, true)
  t.absent('uploadId' in fileCalls[0].params)
})

test('handlers: downloadWorkOrderFile 404s for unknown file id', async (t) => {
  const { ctx } = buildCtx({
    wo: { id: 'wo-1', info: { status: 'open', files: [{ id: 'f-known', blobRef: 'ref' }] } }
  })
  await t.exception(
    () => handlers.downloadWorkOrderFile(ctx, {
      ...userMeta(),
      params: { id: 'wo-1', fileId: 'f-other' }
    }, { header: () => {}, send: () => {} }),
    /ERR_WO_FILE_NOT_FOUND/
  )
})

test('handlers: downloadWorkOrderFile streams blob content with content-type header', async (t) => {
  const wo = { id: 'wo-1', info: { status: 'open', files: [{ id: 'f-1', name: 'photo.png', mime: 'image/png', blobRef: 'ref' }] } }
  const { ctx } = buildCtx({ wo })

  const headers = {}
  const rep = { header: (k, v) => { headers[k] = v } }
  const body = await handlers.downloadWorkOrderFile(ctx, {
    ...userMeta(),
    params: { id: 'wo-1', fileId: 'f-1' }
  }, rep)
  t.is(headers['content-type'], 'image/png')
  t.is(headers['content-disposition'], 'attachment; filename="photo.png"')
  t.is(headers['content-length'], 5)
  t.is(Buffer.compare(await readAll(body), Buffer.from('hello')), 0)
})

test('handlers: deleteWorkOrderFile removes blob + strips metadata', async (t) => {
  const wo = { id: 'wo-1', info: { status: 'open', files: [{ id: 'f-1', blobRef: 'ref' }, { id: 'f-2', blobRef: 'ref2' }] } }
  const { ctx, pushed, fileCalls } = buildCtx({ wo })
  const out = await handlers.deleteWorkOrderFile(ctx, {
    ...userMeta(),
    params: { id: 'wo-1', fileId: 'f-1' }
  })
  t.is(out.id, 'f-1')
  t.is(out.blobCleared, true, 'surfaces whether the rack cleared the blob')
  t.is(pushed.length, 1)
  const updated = pushed[0].params[0].info.files
  t.is(updated.length, 1)
  t.is(updated[0].id, 'f-2')
  const removeCall = fileCalls.find(c => c.method === 'removeFile')
  t.is(removeCall.params.workOrderId, 'wo-1', 'scopes the rack call to the owning WO')
  t.is(removeCall.params.fileId, 'f-1', 'passes fileId, not a raw blobRef')
})

test('handlers: a files write the ork never reports is a 409, not a silent success', async (t) => {
  const fast = requireWithFastActionPolling('../../../workers/lib/server/handlers/work.order.files.handlers')
  const wo = { id: 'wo-1', info: { status: 'open', files: [{ id: 'f-1', blobRef: 'ref' }] } }
  const { ctx } = buildCtx({ wo, confirms: false })
  const err = await fast.deleteWorkOrderFile(ctx, { ...userMeta(), params: { id: 'wo-1', fileId: 'f-1' } }).catch(e => e)
  t.ok(err?.message.endsWith(':ERR_ACTION_NOT_CONFIRMED'), err?.message)
  t.is(err?.statusCode, 409)
})

test('handlers: deleteWorkOrderFile blocked on closed WO', async (t) => {
  const wo = { id: 'wo-1', info: { status: 'closed', files: [{ id: 'f-1', blobRef: 'ref' }] } }
  const { ctx } = buildCtx({ wo })
  await t.exception(
    () => handlers.deleteWorkOrderFile(ctx, {
      ...userMeta(),
      params: { id: 'wo-1', fileId: 'f-1' }
    }),
    /ERR_WO_INVALID_STATUS_TRANSITION/
  )
})

test('handlers: uploadWorkOrderFile and deleteWorkOrderFile 400 ERR_WO_LOCKED on a locked WO before any file call', async (t) => {
  const wo = { id: 'wo-1', info: { status: 'open', locked: true, files: [{ id: 'f-1', blobRef: 'ref' }] } }

  const up = buildCtx({ wo })
  const upErr = await handlers.uploadWorkOrderFile(up.ctx, {
    ...userMeta(),
    params: { id: 'wo-1' },
    file: async () => mockFile('image/png', 'AAAA')
  }).catch(e => e)
  t.is(upErr.message, 'ERR_WO_LOCKED')
  t.is(upErr.statusCode, 400)
  t.alike(up.fileCalls, [], 'nothing stored')
  t.alike(up.pushed, [], 'WO untouched')

  const del = buildCtx({ wo })
  const delErr = await handlers.deleteWorkOrderFile(del.ctx, {
    ...userMeta(),
    params: { id: 'wo-1', fileId: 'f-1' }
  }).catch(e => e)
  t.is(delErr.message, 'ERR_WO_LOCKED')
  t.alike(del.fileCalls, [], 'nothing removed')
  t.alike(del.pushed, [], 'WO untouched')
})

test('handlers: downloadWorkOrderFile still serves files of a locked WO', async (t) => {
  const wo = { id: 'wo-1', info: { status: 'closed', locked: true, files: [{ id: 'f-1', name: 'a.txt', mime: 'text/plain', blobRef: 'ref' }] } }
  const { ctx } = buildCtx({ wo })
  const rep = { header: () => {} }
  const body = await handlers.downloadWorkOrderFile(ctx, { ...userMeta(), params: { id: 'wo-1', fileId: 'f-1' } }, rep)
  t.is((await readAll(body)).toString(), 'hello')
})

const upload = (ctx, file) => handlers.uploadWorkOrderFile(ctx, {
  ...userMeta(),
  params: { id: 'wo-1' },
  file: async () => file
})

const chunkSizes = (fileCalls) => fileCalls
  .filter(c => c.method === 'storeFile')
  .map(c => Buffer.from(c.params.contentBase64, 'base64').length)

test('files: uploadWorkOrderFile sends a large file in ordered 4 MiB chunks under one uploadId', async (t) => {
  const content = archive(ZIP, 9 * MiB + 1)
  const { ctx, fileCalls, stored, pushed } = buildCtx()
  const meta = await upload(ctx, mockFile('application/zip', content, 'logs.zip'))

  const calls = fileCalls.filter(c => c.method === 'storeFile').map(c => c.params)
  t.alike(calls.map(c => c.chunkIndex), [0, 1, 2])
  t.alike(calls.map(c => c.lastChunk), [false, false, true])
  t.alike(chunkSizes(fileCalls), [4 * MiB, 4 * MiB, MiB + 1])
  t.absent('uploadId' in calls[0], 'chunk 0 starts the upload')
  t.is(calls[1].uploadId, 'up-1')
  t.is(calls[2].uploadId, 'up-1')
  t.ok(Buffer.compare(stored(), content) === 0, 'rack received the file byte-identical')
  t.is(meta.size, content.length)
  t.is(pushed[0].params[0].info.files[0].id, 'file-1', 'file meta from the last chunk is attached to the WO')
})

test('files: a file of exactly one chunk is sent as a single last chunk', async (t) => {
  const { ctx, fileCalls } = buildCtx()
  await upload(ctx, mockFile('application/zip', archive(ZIP, 4 * MiB)))
  t.alike(chunkSizes(fileCalls), [4 * MiB])
  t.is(fileCalls[0].params.lastChunk, true)
})

test('files: the upload holds at most one chunk before sending it', async (t) => {
  const part = mockFile('application/zip', archive(ZIP, 20 * MiB), 'big.zip', { pieceBytes: 256 * 1024 })
  const pulledAtStore = []
  const { ctx } = buildCtx({ onStore: () => pulledAtStore.push(part.pulled) })
  await upload(ctx, part)
  pulledAtStore.forEach((pulled, i) => {
    t.ok(pulled <= (i + 1) * 4 * MiB + 256 * 1024, `chunk ${i}: read ${pulled} bytes before sending`)
  })
})

test('files: an empty file is refused before any rack call', async (t) => {
  const { ctx, fileCalls } = buildCtx()
  const err = await upload(ctx, mockFile('text/plain', '')).catch(e => e)
  t.is(err.message, 'ERR_WO_FILE_CONTENT_REQUIRED')
  t.is(err.statusCode, 400)
  t.alike(fileCalls, [])
})

test('files: a file over the cap fails with 413 without reading or sending the rest', async (t) => {
  const { ctx, fileCalls } = buildCtx({ conf: { workOrderFileMaxBytes: 5 * MiB } })
  const part = mockFile('application/zip', archive(ZIP, 12 * MiB))
  const err = await upload(ctx, part).catch(e => e)
  t.is(err.message, 'ERR_FILE_TOO_LARGE')
  t.is(err.statusCode, 413)
  t.ok(part.pulled <= 5 * MiB + 64 * 1024, 'stopped reading at the cap')
  t.alike(chunkSizes(fileCalls), [4 * MiB], 'only the chunk before the cap went out')
})

test('files: a stream truncated by the multipart limit fails with 413', async (t) => {
  const { ctx, fileCalls } = buildCtx()
  const err = await upload(ctx, mockFile('application/zip', archive(ZIP, 1024), 'a.zip', { truncated: true })).catch(e => e)
  t.is(err.message, 'ERR_FILE_TOO_LARGE')
  t.is(err.statusCode, 413)
  t.alike(fileCalls, [], 'the last chunk is never sent')
})

test('files: archive MIME types are checked against the first bytes', async (t) => {
  const exe = buildCtx()
  const err = await upload(exe.ctx, mockFile('application/zip', archive(MZ, 1024), 'setup.zip')).catch(e => e)
  t.is(err.message, 'ERR_FILE_SIGNATURE_MISMATCH')
  t.is(err.statusCode, 400)
  t.alike(exe.fileCalls, [], 'nothing sent to the rack')

  const wrongKind = buildCtx()
  await t.exception(() => upload(wrongKind.ctx, mockFile('application/vnd.rar', archive(ZIP, 1024))), /ERR_FILE_SIGNATURE_MISMATCH/)

  const octet = buildCtx()
  await t.exception(() => upload(octet.ctx, mockFile('application/octet-stream', 'plain text, not an archive')), /ERR_FILE_SIGNATURE_MISMATCH/)

  const rar = buildCtx()
  const meta = await upload(rar.ctx, mockFile('application/octet-stream', archive(RAR5, 2048), 'logs.rar'))
  t.is(meta.id, 'file-1', 'a .rar sent as octet-stream is accepted')

  const png = buildCtx()
  await upload(png.ctx, mockFile('image/png', 'AAAA'))
  t.pass('non-archive types are not sniffed')
})

test('files: a busy chunk is retried and the upload completes', async (t) => {
  const { ctx, fileCalls, stored } = buildCtx({ storeFails: { 2: '[HRPC_ERR]=[HRPC_ERR]=ERR_FILE_UPLOAD_BUSY' } })
  const content = archive(ZIP, 5 * MiB)
  await upload(ctx, mockFile('application/zip', content))
  t.alike(fileCalls.map(c => c.params.chunkIndex), [0, 1, 1])
  t.ok(Buffer.compare(stored(), content) === 0)
})

test('files: a timed-out middle chunk is resent; a timed-out last chunk is not', async (t) => {
  const mid = buildCtx({ storeFails: { 1: 'TIMEOUT_EXCEEDED: request timed out' } })
  await upload(mid.ctx, mockFile('application/zip', archive(ZIP, 5 * MiB)))
  t.alike(mid.fileCalls.map(c => c.params.chunkIndex), [0, 0, 1], 'chunk 0 resent after a timeout')

  const last = buildCtx({ storeFails: { 2: 'TIMEOUT_EXCEEDED: request timed out' } })
  const err = await upload(last.ctx, mockFile('application/zip', archive(ZIP, 5 * MiB))).catch(e => e)
  t.is(err.message, 'TIMEOUT_EXCEEDED')
  t.is(err.statusCode, 504)
  t.alike(last.fileCalls.map(c => c.params.chunkIndex), [0, 1], 'the last chunk is not resent')
  t.alike(last.pushed, [], 'WO untouched')
})

test('files: retries stop after the configured attempts', async (t) => {
  const busy = '[HRPC_ERR]=ERR_FILE_UPLOAD_BUSY'
  const { ctx, fileCalls } = buildCtx({ conf: { workOrderFileChunkAttempts: 3 }, storeFails: { 1: busy, 2: busy, 3: busy } })
  await t.exception(() => upload(ctx, mockFile('text/plain', 'hello')), /ERR_FILE_UPLOAD_BUSY/)
  t.is(fileCalls.length, 3)
})

test('files: rack errors are unwrapped and mapped to HTTP statuses', async (t) => {
  const cases = [
    ['[HRPC_ERR]=[HRPC_ERR]=ERR_FILE_TOO_LARGE', 'ERR_FILE_TOO_LARGE', 413],
    ['[HRPC_ERR]=[HRPC_ERR]=ERR_WO_LOCKED', 'ERR_WO_LOCKED', 400],
    ['[HRPC_ERR]=[HRPC_ERR]=ERR_FILE_SIGNATURE_MISMATCH', 'ERR_FILE_SIGNATURE_MISMATCH', 400],
    ['[HRPC_ERR]=[HRPC_ERR]=ERR_FILE_UPLOAD_NOT_FOUND', 'ERR_FILE_UPLOAD_NOT_FOUND', undefined],
    ['something odd', 'ERR_WO_FILE_RACK_FAILED', undefined]
  ]
  for (const [raw, code, status] of cases) {
    const { ctx, fileCalls } = buildCtx({ storeFails: { 1: raw } })
    const err = await upload(ctx, mockFile('text/plain', 'hello')).catch(e => e)
    t.is(err.message, code, raw)
    t.is(err.statusCode, status, `${code} status`)
    t.is(fileCalls.length, 1, `${code} is not retried`)
  }
})

test('files: with several orks only the one holding the WO rack is used', async (t) => {
  const { ctx, stored } = buildCtx({ orks: [{ rpcPublicKey: 'other' }, { rpcPublicKey: 'k' }] })
  const content = archive(ZIP, 5 * MiB)
  const meta = await upload(ctx, mockFile('application/zip', content))
  t.is(meta.id, 'file-1')
  t.ok(Buffer.compare(stored(), content) === 0)
})

test('files: downloadWorkOrderFile streams a large file in ranges, one range at a time', async (t) => {
  const content = archive(ZIP, 9 * MiB + 3)
  const wo = { id: 'wo-1', info: { status: 'open', files: [{ id: 'f-1', name: 'logs.zip', mime: 'application/zip', size: content.length }] } }
  const { ctx, fileCalls } = buildCtx({ wo, blob: content })
  const headers = {}
  const body = await handlers.downloadWorkOrderFile(ctx, { ...userMeta(), params: { id: 'wo-1', fileId: 'f-1' } }, { header: (k, v) => { headers[k] = v } })

  t.is(fileCalls.length, 1, 'only the first range is read before the response starts')
  t.is(headers['content-length'], content.length)
  t.ok(Buffer.compare(await readAll(body), content) === 0, 'byte-identical')
  t.alike(fileCalls.map(c => c.params.offset), [0, 4 * MiB, 8 * MiB])
  t.ok(fileCalls.every(c => c.params.length === 4 * MiB && c.params.fileId === 'f-1'))
})

test('files: downloadWorkOrderFile 404s before responding when the blob is gone', async (t) => {
  const wo = { id: 'wo-1', info: { status: 'open', files: [{ id: 'f-1', name: 'a.zip', mime: 'application/zip', size: 10 }] } }
  const { ctx } = buildCtx({ wo, blob: Buffer.alloc(0) })
  const err = await handlers.downloadWorkOrderFile(ctx, { ...userMeta(), params: { id: 'wo-1', fileId: 'f-1' } }, { header: () => {} }).catch(e => e)
  t.is(err.message, 'ERR_WO_FILE_NOT_FOUND')
  t.is(err.statusCode, 404)
})

test('files: a file record without a size is read whole, as before', async (t) => {
  const wo = { id: 'wo-1', info: { status: 'open', files: [{ id: 'f-1', name: 'a.txt', mime: 'text/plain' }] } }
  const { ctx, fileCalls } = buildCtx({ wo })
  const headers = {}
  const body = await handlers.downloadWorkOrderFile(ctx, { ...userMeta(), params: { id: 'wo-1', fileId: 'f-1' } }, { header: (k, v) => { headers[k] = v } })
  t.is(body.toString(), 'hello')
  t.is(headers['content-length'], 5)
  t.absent('offset' in fileCalls[0].params)
})

test('files: concurrent uploads to one WO keep every file', async (t) => {
  const { ctx, getWo } = buildCtx({ wo: { ...OPEN_WO, info: { status: 'open', files: [] } } })
  const upload = (name) => handlers.uploadWorkOrderFile(ctx, {
    ...userMeta(),
    params: { id: 'wo-1' },
    file: async () => mockFile('text/plain', `content of ${name}`, name)
  })

  const metas = await Promise.all([upload('a.txt'), upload('b.txt'), upload('c.txt')])

  t.alike(getWo().info.files.map(f => f.id).sort(), metas.map(m => m.id).sort(), 'every upload is on the WO')
  t.is(new Set(metas.map(m => m.id)).size, 3)
  t.is(ctx._workOrderFilesTurns.size, 0, 'finished turns are forgotten')
})

test('files: a delete racing an upload keeps the upload and drops the deleted file', async (t) => {
  const { ctx, getWo } = buildCtx({ wo: { ...OPEN_WO, info: { status: 'open', files: [{ id: 'f-old', blobRef: 'ref' }] } } })

  await Promise.all([
    handlers.uploadWorkOrderFile(ctx, {
      ...userMeta(),
      params: { id: 'wo-1' },
      file: async () => mockFile('text/plain', 'new', 'new.txt')
    }),
    handlers.deleteWorkOrderFile(ctx, { ...userMeta(), params: { id: 'wo-1', fileId: 'f-old' } })
  ])

  t.alike(getWo().info.files.map(f => f.id), ['file-1'])
})

test('files: a WO locked while the file streams is not written', async (t) => {
  const built = buildCtx({
    wo: { ...OPEN_WO, info: { status: 'open', files: [] } },
    onStore: (params) => {
      if (params.lastChunk) built.setWo({ ...OPEN_WO, info: { status: 'open', locked: true, files: [] } })
    }
  })

  const err = await handlers.uploadWorkOrderFile(built.ctx, {
    ...userMeta(),
    params: { id: 'wo-1' },
    file: async () => mockFile('text/plain', 'AAAA')
  }).catch(e => e)

  t.is(err.message, 'ERR_WO_LOCKED')
  t.alike(built.pushed, [], 'files list untouched')
})

test('files: an upload fails when the files write is refused', async (t) => {
  const { ctx } = buildCtx({ pushResult: { id: null, errors: ['ERR_WO_LOCKED'] } })

  const err = await handlers.uploadWorkOrderFile(ctx, {
    ...userMeta(),
    params: { id: 'wo-1' },
    file: async () => mockFile('text/plain', 'AAAA')
  }).catch(e => e)

  t.is(err.message, 'ERR_WO_LOCKED', 'a rack lock refusal surfaces as the validation code')
  t.is(err.statusCode, 400)
  t.is(ctx._workOrderFilesTurns.size, 0, 'a failed turn does not hold up the next one')
})
