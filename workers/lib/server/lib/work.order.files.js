'use strict'

const { Readable } = require('node:stream')
const {
  FILE_TYPES,
  WORK_ORDER_FILE_ARCHIVE_MIMES,
  WORK_ORDER_FILE_ARCHIVE_SIGNATURES,
  WORK_ORDER_FILE_CHUNK_BYTES,
  WORK_ORDER_FILE_CHUNK_ATTEMPTS,
  WORK_ORDER_FILE_CHUNK_RETRY_DELAY_MS
} = require('../../constants')

const FILE_ERROR_STATUS = {
  ERR_FILE_TOO_LARGE: 413,
  ERR_FILE_MIME_NOT_ALLOWED: 400,
  ERR_FILE_SIGNATURE_MISMATCH: 400,
  ERR_WO_FILE_CONTENT_REQUIRED: 400,
  ERR_WO_LOCKED: 400,
  ERR_WO_INVALID_STATUS_TRANSITION: 400,
  ERR_WO_FILE_NOT_FOUND: 404,
  TIMEOUT_EXCEEDED: 504
}

// Retrying these is safe for any chunk but the last: the rack acknowledges a
// resent chunk it already stored, and a resent chunk 0 only starts a second
// upload that the rack sweeps. The last chunk's upload record is gone once the
// file is stored, so it is only retried on BUSY, which means nothing was done.
const TRANSIENT_ERRORS = new Set(['TIMEOUT_EXCEEDED', 'CHANNEL_CLOSED'])

const _sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function fileError (code, statusCode = FILE_ERROR_STATUS[code]) {
  const err = new Error(code)
  err.code = code
  if (statusCode) err.statusCode = statusCode
  return err
}

// Rack errors reach app-node wrapped by each hop, e.g.
// "[HRPC_ERR]=[HRPC_ERR]=ERR_FILE_TOO_LARGE".
function rackErrorCode (message = '') {
  const codes = String(message).match(/\b(?:ERR_[A-Z0-9_]+|TIMEOUT_EXCEEDED|CHANNEL_CLOSED)\b/g)
  return codes ? codes[codes.length - 1] : 'ERR_WO_FILE_RACK_FAILED'
}

// Every ork answers a rack call; only the one holding the WO rack returns
// something other than null.
function rackResult (results) {
  const res = results.find(r => r && !r.error)
  if (res) return res
  const failed = results.find(r => r?.error)
  throw fileError(failed ? rackErrorCode(failed.error) : 'ERR_WO_FILE_RACK_FAILED')
}

function sniffArchiveMime (buf) {
  const sig = WORK_ORDER_FILE_ARCHIVE_SIGNATURES.find(({ bytes }) =>
    buf.length >= bytes.length && bytes.every((b, i) => buf[i] === b)
  )
  return sig ? sig.mime : null
}

// Archive MIME types are only accepted when the first bytes match. Other
// allowlisted types are not sniffed.
function assertFileSignature (mime, head) {
  const expected = WORK_ORDER_FILE_ARCHIVE_MIMES[mime]
  if (expected === undefined) return
  const detected = sniffArchiveMime(head)
  if (!detected || (expected && detected !== expected)) throw fileError('ERR_FILE_SIGNATURE_MISMATCH')
}

async function _storeChunk (ctx, params) {
  const attempts = ctx.conf.workOrderFileChunkAttempts || WORK_ORDER_FILE_CHUNK_ATTEMPTS
  const delay = ctx.conf.workOrderFileChunkRetryDelayMs ?? WORK_ORDER_FILE_CHUNK_RETRY_DELAY_MS
  for (let attempt = 1; ; attempt++) {
    try {
      return rackResult(await ctx.dataProxy.requestData('storeFile', params))
    } catch (err) {
      const retryable = err.code === 'ERR_FILE_UPLOAD_BUSY' ||
        (!params.lastChunk && TRANSIENT_ERRORS.has(err.code))
      if (!retryable || attempt >= attempts) throw err
      await _sleep(delay * 2 ** (attempt - 1))
    }
  }
}

/**
 * Streams a multipart file to the WO rack in chunk mode. At most one chunk is
 * held in memory; the stream is not read further while a chunk is in flight.
 * @param {Object} ctx
 * @param {Object} part - @fastify/multipart file part
 * @param {Object} opts
 * @param {string} opts.rackId
 * @param {string} opts.workOrderId
 * @param {string} opts.user
 * @param {number} opts.maxBytes
 * @returns {Promise<Object>} the file meta returned by the rack
 */
async function storeWorkOrderFile (ctx, part, { rackId, workOrderId, user, maxBytes }) {
  const base = {
    type: FILE_TYPES.WORK_ORDER,
    rackId,
    workOrderId,
    name: part.filename,
    mime: part.mimetype,
    user
  }
  let uploadId
  let chunkIndex = 0

  const send = async (buf, lastChunk) => {
    if (chunkIndex === 0) assertFileSignature(part.mimetype, buf)
    const res = await _storeChunk(ctx, {
      ...base,
      ...(uploadId ? { uploadId } : {}),
      chunkIndex,
      lastChunk,
      contentBase64: buf.toString('base64')
    })
    uploadId = res.uploadId
    chunkIndex++
    return res
  }

  // An unfinished upload is left to the rack, which sweeps it.
  let pending = []
  let pendingBytes = 0
  let total = 0
  for await (const data of part.file) {
    total += data.length
    if (part.file.truncated || total > maxBytes) throw fileError('ERR_FILE_TOO_LARGE')
    pending.push(data)
    pendingBytes += data.length
    // Strictly greater, so the bytes left for the last chunk are never empty.
    while (pendingBytes > WORK_ORDER_FILE_CHUNK_BYTES) {
      const all = Buffer.concat(pending)
      await send(all.subarray(0, WORK_ORDER_FILE_CHUNK_BYTES), false)
      pending = [all.subarray(WORK_ORDER_FILE_CHUNK_BYTES)]
      pendingBytes = pending[0].length
    }
  }
  if (part.file.truncated) throw fileError('ERR_FILE_TOO_LARGE')
  if (!pendingBytes) throw fileError('ERR_WO_FILE_CONTENT_REQUIRED')
  return send(Buffer.concat(pending), true)
}

async function _loadRange (ctx, base, offset) {
  const got = rackResult(await ctx.dataProxy.requestData('loadFile', {
    ...base,
    offset,
    length: WORK_ORDER_FILE_CHUNK_BYTES
  }))
  const buf = Buffer.from(got.contentBase64 || '', 'base64')
  if (!buf.length) throw fileError('ERR_WO_FILE_NOT_FOUND')
  return buf
}

/**
 * Reads a WO file from the rack in ranges, one at a time as the response
 * drains. The first range is read before returning so a missing blob still
 * fails the request instead of a half-sent response.
 * @param {Object} ctx
 * @param {Object} file - the WO's file meta
 * @param {Object} opts
 * @param {string} opts.rackId
 * @param {string} opts.workOrderId
 * @returns {Promise<Readable|Buffer>}
 */
async function loadWorkOrderFile (ctx, file, { rackId, workOrderId }) {
  const base = { type: FILE_TYPES.WORK_ORDER, rackId, workOrderId, fileId: file.id }

  // Files stored before sizes were recorded are read whole, as before.
  if (!Number.isInteger(file.size) || file.size <= 0) {
    const got = rackResult(await ctx.dataProxy.requestData('loadFile', base))
    if (!got.contentBase64) throw fileError('ERR_WO_FILE_NOT_FOUND')
    return Buffer.from(got.contentBase64, 'base64')
  }

  const first = await _loadRange(ctx, base, 0)
  async function * ranges () {
    let offset = first.length
    yield first
    while (offset < file.size) {
      let buf
      try {
        buf = await _loadRange(ctx, base, offset)
      } catch (err) {
        // Headers are already sent, so the client only sees a short body.
        console.error(new Date().toISOString(), 'ERR_WO_FILE_DOWNLOAD_TRUNCATED', workOrderId, file.id, offset, file.size, err.message)
        throw err
      }
      offset += buf.length
      yield buf
    }
  }
  return Readable.from(ranges(), { objectMode: false })
}

module.exports = {
  fileError,
  rackErrorCode,
  rackResult,
  sniffArchiveMime,
  assertFileSignature,
  storeWorkOrderFile,
  loadWorkOrderFile
}
