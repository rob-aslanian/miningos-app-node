'use strict'

const { flattenRpcResults } = require('../../utils')
const {
  WORK_ORDER_THING_TYPE,
  WORK_ORDER_TERMINAL_STATUSES,
  FILE_TYPES,
  WORK_ORDER_FILE_COUNT_CAP_DEFAULT,
  WORK_ORDER_FILE_MAX_BYTES_DEFAULT,
  WORK_ORDER_FILE_MIME_ALLOWLIST_DEFAULT
} = require('../../constants')
const {
  getWorkOrderRackId,
  assertWorkOrderUnlocked,
  assertActionApplied,
  assertActionsExecuted
} = require('../lib/work.orders')
const { safeContentDispositionFilename } = require('../lib/queryUtils')
const { fileError, storeWorkOrderFile, loadWorkOrderFile } = require('../lib/work.order.files')

async function _loadWorkOrder (ctx, id) {
  const results = await ctx.dataProxy.requestData('listThings', {
    query: { id, type: WORK_ORDER_THING_TYPE }
  })
  return flattenRpcResults(results)[0] || null
}

async function _pushWorkOrderUpdate (ctx, req, info) {
  const rackId = await getWorkOrderRackId(ctx)
  const { permissions } = await ctx.authLib.getTokenPerms(req._info.authToken)
  return ctx.dataProxy.requestData('pushAction', {
    action: 'updateThing',
    query: { rack: rackId },
    params: [{ rackId, id: req.params.id, info }],
    voter: req._info.user.metadata.email,
    authPerms: permissions || []
  }, (res, arr) => {
    if (res?.error) arr.push({ id: null, errors: [res.error] })
    else arr.push(res)
  })
}

// Uploads and deletes each rewrite the WO's whole info.files, so on one WO
// they take turns: a write that started from a list read before another
// write landed would drop that write's file. The turn is per app-node
// process, which is enough while a single app-node serves the WO routes.
async function _withWorkOrderFilesTurn (ctx, woId, fn) {
  const turns = ctx._workOrderFilesTurns || (ctx._workOrderFilesTurns = new Map())
  const run = (turns.get(woId) || Promise.resolve()).then(fn)
  const settled = run.catch(() => {})
  turns.set(woId, settled)
  try {
    return await run
  } finally {
    if (turns.get(woId) === settled) turns.delete(woId)
  }
}

// Loads the WO fresh and checks it still takes file writes. Run before the
// upload for an early answer, and again inside the turn, since the WO may
// have been locked, closed or filled up while the file was streaming.
async function _loadWritableWorkOrder (ctx, id, { checkCap = false } = {}) {
  const wo = await _loadWorkOrder(ctx, id)
  if (!wo) {
    const err = new Error('ERR_WORK_ORDER_NOT_FOUND')
    err.statusCode = 404
    throw err
  }
  assertWorkOrderUnlocked(wo)
  if (WORK_ORDER_TERMINAL_STATUSES.includes(wo.info?.status)) {
    const err = new Error('ERR_WO_INVALID_STATUS_TRANSITION')
    err.statusCode = 400
    throw err
  }

  const cap = ctx.conf.workOrderFileCountCap || WORK_ORDER_FILE_COUNT_CAP_DEFAULT
  if (checkCap && (wo.info?.files?.length || 0) >= cap) {
    const err = new Error('ERR_WO_FILE_COUNT_CAP_REACHED')
    err.statusCode = 400
    throw err
  }
  return wo
}

// The files write is an instant action, so once it is reported executed the
// next turn's reload sees the new list.
async function _writeWorkOrderFiles (ctx, req, files, errCode) {
  const results = await _pushWorkOrderUpdate(ctx, req, { files })
  assertActionApplied(results, errCode)
  const ids = results.map(r => r?.id).filter(id => id !== null && id !== undefined)
  await assertActionsExecuted(ctx, req, errCode, ids)
}

async function uploadWorkOrderFile (ctx, req) {
  await _loadWritableWorkOrder(ctx, req.params.id, { checkCap: true })

  const part = await req.file()
  if (!part) {
    const err = new Error('ERR_FILE_REQUIRED')
    err.statusCode = 400
    throw err
  }

  const allowlist = new Set(ctx.conf.workOrderFileMimeAllowlist || WORK_ORDER_FILE_MIME_ALLOWLIST_DEFAULT)
  if (!allowlist.has(part.mimetype)) {
    const err = new Error('ERR_FILE_MIME_NOT_ALLOWED')
    err.statusCode = 400
    throw err
  }

  const meta = await storeWorkOrderFile(ctx, part, {
    rackId: await getWorkOrderRackId(ctx),
    workOrderId: req.params.id,
    user: req._info.user.metadata.email,
    maxBytes: ctx.conf.workOrderFileMaxBytes || WORK_ORDER_FILE_MAX_BYTES_DEFAULT
  })
  if (!meta?.id) throw fileError('ERR_WO_FILE_STORE_FAILED', 502)

  // A refusal here leaves the stored blob unreferenced; the rack cannot
  // remove a file that is not on the WO.
  await _withWorkOrderFilesTurn(ctx, req.params.id, async () => {
    const wo = await _loadWritableWorkOrder(ctx, req.params.id, { checkCap: true })
    await _writeWorkOrderFiles(ctx, req, [...(wo.info?.files || []), meta], 'ERR_WO_FILE_ATTACH_FAILED')
  })

  return meta
}

async function downloadWorkOrderFile (ctx, req, rep) {
  const wo = await _loadWorkOrder(ctx, req.params.id)
  if (!wo) {
    const err = new Error('ERR_WORK_ORDER_NOT_FOUND')
    err.statusCode = 404
    throw err
  }
  const file = (wo.info?.files || []).find(f => f.id === req.params.fileId)
  if (!file) {
    const err = new Error('ERR_WO_FILE_NOT_FOUND')
    err.statusCode = 404
    throw err
  }

  const body = await loadWorkOrderFile(ctx, file, {
    rackId: await getWorkOrderRackId(ctx),
    workOrderId: wo.id
  })

  rep.header('content-type', file.mime)
  rep.header('content-disposition', `attachment; filename="${safeContentDispositionFilename(file.name)}"`)
  rep.header('content-length', Buffer.isBuffer(body) ? body.length : file.size)
  return body
}

async function deleteWorkOrderFile (ctx, req) {
  return _withWorkOrderFilesTurn(ctx, req.params.id, async () => {
    const wo = await _loadWritableWorkOrder(ctx, req.params.id)
    const files = wo.info?.files || []
    const file = files.find(f => f.id === req.params.fileId)
    if (!file) {
      const err = new Error('ERR_WO_FILE_NOT_FOUND')
      err.statusCode = 404
      throw err
    }

    const removeResults = await ctx.dataProxy.requestData('removeFile', {
      type: FILE_TYPES.WORK_ORDER,
      rackId: await getWorkOrderRackId(ctx),
      workOrderId: wo.id,
      fileId: req.params.fileId
    })
    await _writeWorkOrderFiles(ctx, req, files.filter(f => f.id !== req.params.fileId), 'ERR_WO_FILE_DETACH_FAILED')

    const removed = removeResults.find(r => r && typeof r.cleared === 'boolean')
    return { id: req.params.fileId, blobCleared: removed?.cleared ?? false }
  })
}

module.exports = { uploadWorkOrderFile, downloadWorkOrderFile, deleteWorkOrderFile }
