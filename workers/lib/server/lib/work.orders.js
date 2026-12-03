'use strict'

const { setTimeout: sleep } = require('timers/promises')
const {
  WORK_ORDER_THING_TYPE,
  WORK_ORDER_ACTION_WAIT_ATTEMPTS,
  WORK_ORDER_ACTION_WAIT_MS,
  AUTH_PERMISSIONS
} = require('../../constants')
const { flattenRpcResults } = require('../../utils')

const RACK_PERM_NAMES = new Set(Object.values(AUTH_PERMISSIONS))

async function getWorkOrderRackId (ctx) {
  if (ctx._workOrderRackId) return ctx._workOrderRackId
  const results = await ctx.dataProxy.requestData('listRacks', {
    type: WORK_ORDER_THING_TYPE
  })
  const rack = flattenRpcResults(results)[0]
  if (!rack || !rack.id) throw new Error('ERR_WORK_ORDER_RACK_NOT_FOUND')
  ctx._workOrderRackId = rack.id
  return rack.id
}

async function loadWorkOrder (ctx, id) {
  const results = await ctx.dataProxy.requestData('listThings', {
    query: { id, type: WORK_ORDER_THING_TYPE }
  })
  return flattenRpcResults(results)[0] || null
}

// The WO rack rejects every write on a locked WO, but WO writes are queued
// actions, so its refusal only shows up after the request returns. Checking
// here answers the caller up front and stops multi-step flows (part moves
// followed by a WO write) before their first side effect.
function assertWorkOrderUnlocked (wo) {
  if (wo?.info?.locked !== true) return
  const err = new Error('ERR_WO_LOCKED')
  err.statusCode = 400
  throw err
}

// WOs stored before the lock existed carry none of the lock fields.
function withLockFields (wo) {
  if (!wo?.info) return wo
  wo.info.locked = wo.info.locked === true
  wo.info.lockedBy = wo.info.lockedBy ?? null
  wo.info.lockedAt = wo.info.lockedAt ?? null
  return wo
}

async function submitWorkOrderAction (ctx, req, action, paramObj, rackId, opts = {}) {
  rackId = rackId || await getWorkOrderRackId(ctx)
  const { permissions } = await ctx.authLib.getTokenPerms(req._info.authToken)

  // The WO route already authorizes the operation, but the ork re-checks the
  // caller's write permission per target rack and silently drops racks that
  // fail it. A repaired device's status write targets its own rack (e.g.
  // miner-*), which roles like repair_technician cannot write directly, so the
  // push would end with ERR_ORK_ACTION_CALLS_EMPTY. Callers opt in by passing
  // the target's thing type, from which the capability is derived the same way
  // the ork derives it from the rack registry type (rack ids are free-form).
  // A type outside the permission names leaves the perms untouched, so such
  // racks run unelevated as before.
  let authPerms = permissions || []
  if (opts.elevateRackWrite) {
    const cap = String(opts.elevateRackWrite).split('-')[0]
    if (RACK_PERM_NAMES.has(cap)) {
      const rackPerm = `${cap}:rw`
      if (!authPerms.includes(rackPerm)) {
        // Keep one entry per capability so the elevated level cannot be
        // shadowed for a first-match consumer; the ork's own matcher scans
        // every entry, so this is defensive only.
        authPerms = [...authPerms.filter(p => !p.startsWith(`${cap}:`)), rackPerm]
      }
    }
  }

  const results = await ctx.dataProxy.requestData('pushAction', {
    action,
    query: { rack: rackId },
    params: [{ rackId, ...paramObj }],
    voter: req._info.user.metadata.email,
    authPerms
  }, (res, arr) => {
    if (res?.error) arr.push({ id: null, errors: [res.error] })
    else arr.push(res)
  })

  const ids = results.map(r => r?.id).filter(id => id !== null && id !== undefined)
  if (ids.length) req._woActionIds = (req._woActionIds || []).concat(ids)

  return results
}

function assertActionApplied (results, errCode) {
  const errors = (results || []).flatMap(r => r?.errors || [])
  if (errors.length) {
    const err = new Error(`${errCode}:${errors.join(',')}`)
    err.statusCode = 409
    throw err
  }
}

async function _loadActions (ctx, ids) {
  return ctx.dataProxy.requestData('getActionsBatch', { ids }, (res, arr) => {
    if (Array.isArray(res)) arr.push(...res)
  })
}

async function assertActionsExecuted (ctx, req, errCode, actionIds = null) {
  const ids = actionIds || req._woActionIds || []
  if (!ids.length) return

  for (let attempt = 0; attempt < WORK_ORDER_ACTION_WAIT_ATTEMPTS; attempt++) {
    const entries = await _loadActions(ctx, ids)
    if (!entries.length) return

    const done = entries.filter(e => e?.type === 'done')
    if (done.length === entries.length) {
      const errors = done.flatMap(e => Object.values(e.action?.targets || {})
        .flatMap(target => (target.calls || []).map(call => call.error).filter(Boolean)))
      if (!errors.length) return
      const err = new Error(`${errCode}:${errors.join(',')}`)
      err.statusCode = 409
      throw err
    }

    await sleep(WORK_ORDER_ACTION_WAIT_MS)
  }
}

module.exports = {
  getWorkOrderRackId,
  loadWorkOrder,
  assertWorkOrderUnlocked,
  withLockFields,
  submitWorkOrderAction,
  assertActionApplied,
  assertActionsExecuted
}
