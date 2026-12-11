'use strict'

const { parseJsonQueryParam, flattenRpcResults } = require('../../utils')
const {
  ACTIONS_MAX_QUERIES,
  POOL_PROTOCOL,
  AUTH_PERMISSIONS,
  WORK_ORDER_THING_TYPE,
  WORK_ORDER_REPAIR_BATCH_SUFFIX
} = require('../../constants')
const { detectPayloadFormat, peekFirstChunk, prependChunk } = require('../lib/payloadFormat')
const { assertWorkOrderUnlocked, getWorkOrderRackId } = require('../lib/work.orders')

const THING_WRITE_ACTIONS = new Set(['registerThing', 'updateThing'])
const LOCK_FIELD_ACTIONS = new Set(['updateThing'])
const WO_LOCK_FIELDS = ['locked', 'lockedBy', 'lockedAt']

const _writeParams = (actions, names) => actions
  .filter(a => names.has(a?.action) && Array.isArray(a.params))
  .flatMap(a => a.params)
  .filter(p => p && typeof p === 'object')

const _isLockOnlyUpdate = (p) => Object.hasOwn(p.info || {}, 'locked') &&
  Object.keys(p.info).every(k => WO_LOCK_FIELDS.includes(k))

// A site without the inventory workers has no WO rack, and so no WO to check.
async function _workOrderRackIdOrNull (ctx) {
  try {
    return await getWorkOrderRackId(ctx)
  } catch (err) {
    if (err.message === 'ERR_WORK_ORDER_RACK_NOT_FOUND') return null
    throw err
  }
}

// The WO rack has no notion of roles, so who may flip a lock is decided here:
// only work_order_lock holders may send the lock fields in an updateThing, on
// any rack. A registerThing needs no such check, since the WO rack creates
// every WO unlocked whatever the caller sends. Part racks know nothing of the
// lock either, so a part registered or updated on behalf of a locked WO is
// refused here too. Such a write names its WO in workOrderId; the UI's repair
// batches also carry it as the batch UID. An update of the WO itself names it
// in id on the WO rack; a lock-only update is left to the rack, since it is
// the one write a locked WO takes (as an unlock).
async function _assertWorkOrderLockRules (ctx, req, actions, repairWorkOrderId = null) {
  const params = _writeParams(actions, THING_WRITE_ACTIONS)
  const updates = _writeParams(actions, LOCK_FIELD_ACTIONS)

  if (updates.some(p => WO_LOCK_FIELDS.some(f => Object.hasOwn(p.info || {}, f)))) {
    const allowed = await ctx.authLib.tokenHasPerms(req._info.authToken, true, [AUTH_PERMISSIONS.WORK_ORDER_LOCK])
    if (!allowed) {
      const err = new Error('ERR_AUTH_FAIL_NO_PERMS')
      err.statusCode = 401
      throw err
    }
  }

  const woIds = new Set(params.flatMap(p => [p.workOrderId, p.info?.workOrderId]))
  const woUpdates = updates.filter(p => p.id && !_isLockOnlyUpdate(p))
  const woRackId = woUpdates.length ? await _workOrderRackIdOrNull(ctx) : null
  for (const p of woUpdates) if (p.rackId === woRackId) woIds.add(p.id)
  if (repairWorkOrderId) woIds.add(repairWorkOrderId)
  const ids = [...woIds].filter(id => typeof id === 'string' && id)
  if (!ids.length) return

  const results = await ctx.dataProxy.requestData('listThings', {
    query: { type: WORK_ORDER_THING_TYPE, id: { $in: ids } },
    limit: ids.length
  })
  flattenRpcResults(results).forEach(assertWorkOrderUnlocked)
}

async function queryActionsBatch (ctx, req) {
  const payload = {
    ids: req.query.ids.split(',')
  }

  return await ctx.dataProxy.requestData('getActionsBatch', payload, (res, resultsArray) => {
    if (res.error) {
      console.error(new Date().toISOString(), res.error)
    } else {
      resultsArray.push(...res)
    }
  })
}

async function queryActions (ctx, req, rep) {
  const payload = {}

  if (req.query.queries) {
    payload.queries = parseJsonQueryParam(req.query.queries, 'ERR_QUERIES_INVALID_JSON')
    if (!Array.isArray(payload.queries)) {
      throw new Error('ERR_QUERIES_INVALID')
    }
    if (payload.queries.length > ACTIONS_MAX_QUERIES) {
      throw new Error('ERR_QUERIES_LIMIT_EXCEEDED')
    }
  }
  if (req.query.groupBatch) {
    payload.groupBatch = req.query.groupBatch
  }
  if (req.query.suffix) {
    payload.suffix = req.query.suffix
  }

  return await ctx.dataProxy.requestData('queryActions', payload)
}

async function getAction (ctx, req) {
  const payload = {
    id: req.params.id,
    type: req.params.type
  }

  return await ctx.dataProxy.requestData('getAction', payload)
}

async function pushActionsBatch (ctx, req, rep) {
  const { write, permissions } = await ctx.authLib.getTokenPerms(req._info.authToken)
  if (!write) {
    throw new Error('ERR_WRITE_PERM_REQUIRED')
  }

  if (req.body.batchActionsPayload) {
    if (!Array.isArray(req.body.batchActionsPayload)) {
      throw new Error('ERR_BATCH_ACTIONS_PAYLOAD_INVALID_ARRAY')
    }
    await _assertWorkOrderLockRules(
      ctx,
      req,
      req.body.batchActionsPayload,
      req.body.suffix === WORK_ORDER_REPAIR_BATCH_SUFFIX ? req.body.batchActionUID : null
    )
  }

  const payload = {
    batchActionsPayload: req.body.batchActionsPayload,
    batchActionUID: req.body.batchActionUID,
    suffix: req.body.suffix,
    voter: req._info.user.metadata.email,
    authPerms: permissions
  }

  return await ctx.dataProxy.requestData('pushActionsBatch', payload, (res, resultsArray) => {
    if (res.error) {
      resultsArray.push({ id: null, errors: [res.error] })
    } else {
      resultsArray.push(res)
    }
  })
}

const transformPushActionPayload = async (ctx, payload) => {
  switch (payload.action) {
    case 'setupPools': {
      // Pool config must always be resolved server-side from an approved poolConfigId.
      // A raw `config` object here would skip the pool-config approval ceremony entirely.
      const [params] = payload.params ?? []
      if (params && Object.prototype.hasOwnProperty.call(params, 'config')) {
        throw new Error('ERR_RAW_CONFIG_NOT_ALLOWED')
      }
      return payload
    }

    case 'registerConfig':
    case 'updateConfig': {
      if (!payload || !Array.isArray(payload.params)) {
        throw new Error('ERR_INVALID_PAYLOAD')
      }

      const [poolConfig] = payload.params
      if (!poolConfig) return payload

      const { poolUrls } = poolConfig.data ?? {}
      if (!poolUrls || !Array.isArray(poolUrls)) throw new Error('ERR_INVALID_POOL_URLS')
      delete poolConfig.data.poolUrls

      const result = []
      for (const poolUrlSetting of poolUrls) {
        const {
          poolUrlId, workerName, workerPassword
        } = poolUrlSetting

        if (!poolUrlId) {
          throw new Error('ERR_INVALID_POOL_URL_ID_MISSING')
        }

        let approvedPoolUrls = []
        const orkGlobalConfigResults = await ctx.dataProxy.requestDataMap('getGlobalConfig', {})
        for (const orkResult of orkGlobalConfigResults) {
          if (!orkResult || typeof orkResult !== 'object') continue
          if (orkResult.approvedPoolUrls) {
            approvedPoolUrls = orkResult.approvedPoolUrls
          }
        }

        const poolUrl = approvedPoolUrls.find(config => config.id === poolUrlId)
        if (!poolUrl) {
          throw new Error('ERR_INVALID_POOL_URL_ID_INVALID')
        }

        // Checked after the pool url resolves, so an unknown id still reports itself
        // rather than being masked by a credential complaint.
        if (typeof workerName !== 'string') {
          throw new Error('ERR_INVALID_WORKER_NAME')
        }

        // Any string is accepted, '' included: an endpoint may legitimately need no
        // worker password, and configs registered before the UI collected one still
        // carry a placeholder on endpoints nobody has corrected yet. Rejecting those
        // would fail the whole call - updateConfig re-sends every endpoint, not just
        // the edited one - and leave such a config impossible to repair.
        if (typeof workerPassword !== 'string') {
          throw new Error('ERR_INVALID_WORKER_PASSWORD')
        }

        const { host, port, name } = poolUrl
        result.push({
          poolUrlId,
          url: host?.startsWith(POOL_PROTOCOL) ? `${host}:${port}` : `${POOL_PROTOCOL}://${host}:${port}`,
          workerName,
          workerPassword,
          pool: name
        })
      }

      poolConfig.data.poolUrls = result
      return payload
    }

    default:
      return payload
  }
}

async function pushAction (ctx, req) {
  const { write, permissions } = await ctx.authLib.getTokenPerms(req._info.authToken)
  if (!write) {
    throw new Error('ERR_WRITE_PERM_REQUIRED')
  }

  await _assertWorkOrderLockRules(ctx, req, [req.body])

  const payload = {
    query: req.body.query,
    action: req.body.action,
    params: req.body.params,
    voter: req._info.user.metadata.email,
    authPerms: permissions
  }

  const transformedPayload = await transformPushActionPayload(ctx, structuredClone(payload))

  return await ctx.dataProxy.requestData('pushAction', transformedPayload, (res, resultsArray) => {
    if (res.error) {
      resultsArray.push({ id: null, errors: [res.error] })
    } else {
      resultsArray.push(res)
    }
  })
}

async function voteAction (ctx, req) {
  const { write, permissions } = await ctx.authLib.getTokenPerms(req._info.authToken)
  if (!write) {
    throw new Error('ERR_WRITE_PERM_REQUIRED')
  }

  const payload = {
    id: req.params.id,
    approve: req.body.approve,
    voter: req._info.user.metadata.email,
    authPerms: permissions
  }

  return await ctx.dataProxy.requestData('voteAction', payload, (res, resultsArray) => {
    if (res.error) {
      resultsArray.push({ res: { success: false, error: res.error } })
    } else {
      resultsArray.push({ res })
    }
  })
}

async function cancelActionsBatch (ctx, req) {
  const { write } = await ctx.authLib.getTokenPerms(req._info.authToken)
  if (!write) {
    throw new Error('ERR_WRITE_PERM_REQUIRED')
  }

  const payload = {
    ids: req.query.ids.split(','),
    voter: req._info.user.metadata.email
  }

  return await ctx.dataProxy.requestData('cancelActionsBatch', payload, (res, resultsArray) => {
    if (res.error) {
      resultsArray.push({ res: { success: false, error: res.error } })
    } else {
      resultsArray.push({ res })
    }
  })
}

// The ork action record has no `voter` field — the submitter is the first
// (initiating) vote in `votesPos` (see svc-facs-action-approver pushAction)
function assertLogDownloadOwner (action, req) {
  const email = req._info?.user?.metadata?.email
  if (!email || action.votesPos?.[0] !== email) {
    return false
  }
  return true
}

function assertLogDownloadMiner (meta, req) {
  const minerId = req.params?.minerId
  if (!minerId) return true
  if (meta.minerId && meta.minerId !== minerId) return false
  return true
}

// Action result contains only metadata (coreKey, byteLength, expiresAt) — actual bytes
// come directly from wrk-miner over Hypercore/Hyperswarm, bypassing the HRPC pipeline.
async function downloadLogFile (ctx, req, reply) {
  const { id } = req.params

  const results = await ctx.dataProxy.requestData('getAction', { id, type: 'done' })
  const action = Array.isArray(results) ? results.find(r => r && !r.error) : results

  if (!action || !action.targets) {
    return reply.code(404).send({ error: 'ERR_ACTION_NOT_FOUND' })
  }

  if (!assertLogDownloadOwner(action, req)) {
    return reply.code(403).send({ error: 'ERR_AUTH_FAIL_NO_PERMS' })
  }

  let meta = null
  for (const rack of Object.values(action.targets)) {
    for (const call of (rack.calls || [])) {
      if (call.result?.success && call.result?.data?.coreKey) {
        meta = call.result.data
        break
      }
    }
    if (meta) break
  }

  if (!meta) {
    return reply.code(404).send({ error: 'ERR_LOG_NOT_AVAILABLE' })
  }

  if (!assertLogDownloadMiner(meta, req)) {
    return reply.code(404).send({ error: 'ERR_ACTION_NOT_FOUND' })
  }

  if (meta.expiresAt && Date.now() > meta.expiresAt) {
    return reply.code(410).send({ error: 'ERR_LOG_EXPIRED' })
  }

  let stream
  try {
    stream = await ctx.logDownloader.stream(meta.coreKey, meta.byteLength)
  } catch (err) {
    const code = err.message === 'ERR_LOG_PEER_TIMEOUT' || err.message === 'ERR_LOG_PEER_NOT_FOUND'
      ? 503
      : 500
    return reply.code(code).send({ error: err.message })
  }

  // The peek doubles as an early-failure probe: if the source dies before the first byte this
  // still answers with a JSON 500 instead of a truncated stream under confident headers.
  let head = null
  try {
    head = await peekFirstChunk(stream)
  } catch (err) {
    stream.destroy()
    return reply.code(500).send({ error: err.message })
  }

  const body = prependChunk(stream, head)

  // Newer miner workers declare the payload format on the action result. Results from older
  // workers carry no format field, so the leading bytes decide the name and type for those.
  let fileName = meta.fileName
  let contentType = meta.contentType
  if (!fileName || !contentType) {
    const detected = detectPayloadFormat(head)
    if (!fileName) fileName = `miner-log-${meta.minerId || 'unknown'}-${id}.${detected.extension}`
    if (!contentType) contentType = detected.contentType
  }

  // Set headers only after stream is ready — if set before the try-catch and stream()
  // throws, the error response would carry a binary content-type and Fastify would refuse
  // to serialize the JSON error object.
  const { safeContentDispositionFilename } = require('../lib/queryUtils')
  const filename = safeContentDispositionFilename(fileName)
  reply.header('Content-Type', contentType)
  reply.header('Content-Disposition', `attachment; filename="${filename}"`)
  reply.header('Content-Length', meta.byteLength)
  reply.header('Cache-Control', 'no-store')

  // Fastify pipes a Readable stream directly to the HTTP response — no buffering
  return reply.send(body)
}

module.exports = {
  queryActionsBatch,
  queryActions,
  getAction,
  pushAction,
  voteAction,
  cancelActionsBatch,
  pushActionsBatch,
  downloadLogFile
}
