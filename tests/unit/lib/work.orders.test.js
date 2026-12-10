'use strict'

const test = require('brittle')
const {
  getWorkOrderRackId,
  submitWorkOrderAction,
  assertActionApplied,
  assertActionsExecuted
} = require('../../../workers/lib/server/lib/work.orders')
const { RACK_VALIDATION_ERRORS } = require('../../../workers/lib/constants')

const RACK_ID = 'inventory-work_order-rack-x'

const woReq = (email = 'op@test') => ({
  _info: { authToken: 'tok', user: { metadata: { email } } }
})

function buildCtx ({
  racks = [{ id: RACK_ID }],
  pushResult = { id: 'action-1', errors: [] },
  perms = ['inventory:rw', 'work_order:rw', 'actions:rw'],
  captured
} = {}) {
  return {
    authLib: {
      getTokenPerms: async () => ({ permissions: perms })
    },
    dataProxy: {
      requestData: async (method, payload, errorHandler) => {
        if (captured) {
          captured.calls = captured.calls || []
          captured.calls.push(method)
        }
        if (method === 'listRacks') return [racks]
        if (method === 'pushAction') {
          if (captured) captured.payload = payload
          const arr = []
          if (errorHandler) errorHandler(pushResult, arr)
          return arr
        }
        return []
      }
    }
  }
}

test('getWorkOrderRackId - resolves the WO rack id from the ork rack registry', async (t) => {
  const captured = {}
  const id = await getWorkOrderRackId(buildCtx({ captured }))
  t.is(id, RACK_ID, 'returns the rack id carrying the work_order type')
  t.alike(captured.calls, ['listRacks'], 'asks the ork via listRacks')
})

test('getWorkOrderRackId - caches the resolved id and skips a second RPC', async (t) => {
  const captured = {}
  const ctx = buildCtx({ captured })
  await getWorkOrderRackId(ctx)
  const id = await getWorkOrderRackId(ctx)
  t.is(id, RACK_ID)
  t.is(ctx._workOrderRackId, RACK_ID, 'cached on ctx')
  t.alike(captured.calls, ['listRacks'], 'only one listRacks round-trip for repeated calls')
})

test('getWorkOrderRackId - returns the pre-set ctx cache without any RPC', async (t) => {
  const captured = {}
  const ctx = buildCtx({ captured })
  ctx._workOrderRackId = 'preset-rack'
  const id = await getWorkOrderRackId(ctx)
  t.is(id, 'preset-rack')
  t.is(captured.calls, undefined, 'no RPC issued when already cached')
})

test('getWorkOrderRackId - throws ERR_WORK_ORDER_RACK_NOT_FOUND when the ork has no WO rack', async (t) => {
  await t.exception(() => getWorkOrderRackId(buildCtx({ racks: [] })), /ERR_WORK_ORDER_RACK_NOT_FOUND/)
})

test('submitWorkOrderAction - submits pushAction against the resolved WO rack', async (t) => {
  const captured = {}
  const out = await submitWorkOrderAction(buildCtx({ captured }), woReq(), 'registerThing', { info: { foo: 'bar' } })

  t.alike(captured.calls, ['listRacks', 'pushAction'], 'resolves the rack then pushes')
  t.is(captured.payload.action, 'registerThing')
  t.is(captured.payload.query.rack, RACK_ID)
  t.is(captured.payload.params[0].rackId, RACK_ID)
  t.is(captured.payload.params[0].info.foo, 'bar')
  t.is(captured.payload.voter, 'op@test')
  t.alike(captured.payload.authPerms, ['inventory:rw', 'work_order:rw', 'actions:rw'])
  t.alike(out, [{ id: 'action-1', errors: [] }])
})

test('submitWorkOrderAction - elevateRackWrite appends the write perm for the target thing type', async (t) => {
  const captured = {}
  await submitWorkOrderAction(
    buildCtx({ captured }), woReq(), 'updateThing',
    { id: 'miner-1', info: { status: 'ok_repaired' } },
    'miner-wm-m63spp-shelf-1',
    { elevateRackWrite: 'miner-wm-m63spp' }
  )
  t.alike(
    captured.payload.authPerms,
    ['inventory:rw', 'work_order:rw', 'actions:rw', 'miner:rw'],
    'miner rack write perm appended so the ork does not drop the target rack'
  )
})

test('submitWorkOrderAction - elevateRackWrite replaces a read-only entry for the same capability', async (t) => {
  const captured = {}
  await submitWorkOrderAction(
    buildCtx({ captured, perms: ['miner:r', 'inventory:rw', 'work_order:rw'] }), woReq(), 'updateThing',
    { id: 'miner-1', info: { status: 'ok_repaired' } },
    'miner-wm-m63spp-shelf-1',
    { elevateRackWrite: 'miner-wm-m63spp' }
  )
  t.alike(
    captured.payload.authPerms,
    ['inventory:rw', 'work_order:rw', 'miner:rw'],
    'miner:r is replaced, not shadowing the elevated entry for first-match consumers'
  )
})

test('submitWorkOrderAction - elevateRackWrite leaves perms alone for a type outside the permission names', async (t) => {
  const captured = {}
  await submitWorkOrderAction(
    buildCtx({ captured }), woReq(), 'updateThing',
    { id: 'x' }, 'sensor-rack-1', { elevateRackWrite: 'sensor-env' }
  )
  t.alike(
    captured.payload.authPerms,
    ['inventory:rw', 'work_order:rw', 'actions:rw'],
    'unknown capability runs unelevated instead of minting a junk perm'
  )
})

test('submitWorkOrderAction - elevateRackWrite does not duplicate a perm the caller has', async (t) => {
  const captured = {}
  await submitWorkOrderAction(
    buildCtx({ captured }), woReq(), 'updateThing',
    { id: 'part-1', info: { status: 'faulty' } },
    'inventory-miner_part-psu-shelf-1',
    { elevateRackWrite: 'inventory-miner_part-psu' }
  )
  t.alike(captured.payload.authPerms, ['inventory:rw', 'work_order:rw', 'actions:rw'])
})

test('submitWorkOrderAction - no elevation without the opt-in', async (t) => {
  const captured = {}
  await submitWorkOrderAction(
    buildCtx({ captured }), woReq(), 'updateThing',
    { id: 'miner-1', info: { status: 'ok_repaired' } },
    'miner-wm-m63spp-shelf-1'
  )
  t.alike(captured.payload.authPerms, ['inventory:rw', 'work_order:rw', 'actions:rw'])
})

test('submitWorkOrderAction - maps an rpc error into the result array', async (t) => {
  const out = await submitWorkOrderAction(buildCtx({ pushResult: { error: 'boom' } }), woReq(), 'updateThing', { id: 'wo-1' })
  t.is(out[0].id, null)
  t.is(out[0].errors[0], 'boom')
})

test('submitWorkOrderAction - throws ERR_WORK_ORDER_RACK_NOT_FOUND when no WO rack exists', async (t) => {
  await t.exception(
    () => submitWorkOrderAction(buildCtx({ racks: [] }), woReq(), 'registerThing', {}),
    /ERR_WORK_ORDER_RACK_NOT_FOUND/
  )
})

test('assertWorkOrderUnlocked - throws a 400 ERR_WO_LOCKED only for a locked WO', (t) => {
  const { assertWorkOrderUnlocked } = require('../../../workers/lib/server/lib/work.orders')
  const err = (() => { try { assertWorkOrderUnlocked({ info: { locked: true } }) } catch (e) { return e } })()
  t.is(err.message, 'ERR_WO_LOCKED')
  t.is(err.statusCode, 400)
  for (const wo of [null, undefined, {}, { info: {} }, { info: { locked: false } }, { info: { locked: 'true' } }]) {
    assertWorkOrderUnlocked(wo)
  }
  t.pass('missing, legacy and unlocked WOs pass')
})

test('withLockFields - defaults missing lock fields and keeps stored ones', (t) => {
  const { withLockFields } = require('../../../workers/lib/server/lib/work.orders')
  t.alike(withLockFields({ info: {} }).info, { locked: false, lockedBy: null, lockedAt: null })
  t.alike(withLockFields({ info: { locked: true, lockedBy: 'm', lockedAt: 5 } }).info, { locked: true, lockedBy: 'm', lockedAt: 5 })
  t.is(withLockFields(null), null)
})

test('loadWorkOrder - looks the WO up by id and type', async (t) => {
  const { loadWorkOrder } = require('../../../workers/lib/server/lib/work.orders')
  let query
  const ctx = { dataProxy: { requestData: async (_m, p) => { query = p.query; return [[{ id: 'wo-1' }]] } } }
  t.alike(await loadWorkOrder(ctx, 'wo-1'), { id: 'wo-1' })
  t.alike(query, { id: 'wo-1', type: 'inventory-work_order' })
})

function thrown (fn) {
  try {
    fn()
  } catch (err) {
    return err
  }
  return null
}

test('assertActionApplied - passes when no result carries an error', (t) => {
  t.is(thrown(() => assertActionApplied([{ id: 1, errors: [] }, { id: 2 }], 'ERR_X')), null)
  t.is(thrown(() => assertActionApplied(undefined, 'ERR_X')), null)
})

test('assertActionApplied - keeps the wrapped 409 for an unrecognised rack error', (t) => {
  const err = thrown(() => assertActionApplied([{ id: null, errors: ['ERR_ORK_ACTION_CALLS_EMPTY'] }], 'ERR_PART_MOVE_PUSH_FAILED'))
  t.is(err.message, 'ERR_PART_MOVE_PUSH_FAILED:ERR_ORK_ACTION_CALLS_EMPTY')
  t.is(err.statusCode, 409)
})

test('assertActionApplied - returns every rack validation code as a 400 with the code intact', (t) => {
  for (const code of RACK_VALIDATION_ERRORS) {
    const err = thrown(() => assertActionApplied([{ id: null, errors: [`[HRPC_ERR]=${code}`] }], 'ERR_PART_MOVE_PUSH_FAILED'))
    t.is(err.message, code)
    t.is(err.statusCode, 400)
  }
})

const actionsCtx = (entries) => ({
  dataProxy: {
    requestData: async (method, payload, handler) => {
      const arr = []
      if (method === 'getActionsBatch') handler(entries, arr)
      return arr
    }
  }
})

const doneWith = (error) => ({
  type: 'done',
  action: { targets: { 'rack-1': { calls: [{ id: 'part-1', ...(error ? { error } : {}) }] } } }
})

test('assertActionsExecuted - returns a rack validation code recorded on the executed action as a 400', async (t) => {
  const ctx = actionsCtx([doneWith('[HRPC_ERR]=ERR_PART_POS_OCCUPIED')])
  try {
    await assertActionsExecuted(ctx, { _woActionIds: [7] }, 'ERR_WO_DEVICE_UPDATE_FAILED')
    t.fail('expected a rejection')
  } catch (err) {
    t.is(err.message, 'ERR_PART_POS_OCCUPIED')
    t.is(err.statusCode, 400)
  }
})

test('assertActionsExecuted - keeps the wrapped 409 for other rack errors and passes a clean action', async (t) => {
  try {
    await assertActionsExecuted(actionsCtx([doneWith('[HRPC_ERR]=ERR_SUBNET_NOT_FOUND')]), { _woActionIds: [7] }, 'ERR_WO_DEVICE_UPDATE_FAILED')
    t.fail('expected a rejection')
  } catch (err) {
    t.is(err.message, 'ERR_WO_DEVICE_UPDATE_FAILED:[HRPC_ERR]=ERR_SUBNET_NOT_FOUND')
    t.is(err.statusCode, 409)
  }
  await assertActionsExecuted(actionsCtx([doneWith()]), { _woActionIds: [7] }, 'ERR_WO_DEVICE_UPDATE_FAILED')
  t.pass('a clean action resolves')
})

function loadWithFastPolling () {
  const constants = require('../../../workers/lib/constants')
  const libPath = require.resolve('../../../workers/lib/server/lib/work.orders')
  const waitMs = constants.WORK_ORDER_ACTION_WAIT_MS
  const cached = require.cache[libPath]
  constants.WORK_ORDER_ACTION_WAIT_MS = 1
  delete require.cache[libPath]
  try {
    return require(libPath)
  } finally {
    constants.WORK_ORDER_ACTION_WAIT_MS = waitMs
    require.cache[libPath] = cached
  }
}

test('assertActionsExecuted - strict treats an action the ork never confirms as failed', async (t) => {
  const fast = loadWithFastPolling()
  const pending = [{ type: 'voting', action: {} }]
  for (const entries of [[], pending]) {
    try {
      await fast.assertActionsExecuted(actionsCtx(entries), {}, 'ERR_X', [7], { strict: true })
      t.fail('expected a rejection')
    } catch (err) {
      t.is(err.message, 'ERR_X:ERR_ACTION_NOT_CONFIRMED')
      t.is(err.statusCode, 409)
    }
  }
  try {
    await fast.assertActionsExecuted(actionsCtx([doneWith()]), {}, 'ERR_X', [], { strict: true })
    t.fail('expected a rejection')
  } catch (err) {
    t.is(err.message, 'ERR_X:ERR_ACTION_NOT_CONFIRMED', 'no action id means nothing can be confirmed')
  }
})

test('assertActionsExecuted - strict passes a confirmed clean action and reports a rack error', async (t) => {
  const fast = loadWithFastPolling()
  await fast.assertActionsExecuted(actionsCtx([doneWith()]), {}, 'ERR_X', [7], { strict: true })
  try {
    await fast.assertActionsExecuted(actionsCtx([doneWith('[HRPC_ERR]=ERR_PART_POS_OCCUPIED')]), {}, 'ERR_X', [7], { strict: true })
    t.fail('expected a rejection')
  } catch (err) {
    t.is(err.message, 'ERR_PART_POS_OCCUPIED')
    t.is(err.statusCode, 400)
  }
})

test('assertActionsExecuted - without strict an unconfirmed action is still let through', async (t) => {
  const fast = loadWithFastPolling()
  await fast.assertActionsExecuted(actionsCtx([]), {}, 'ERR_X', [7])
  await fast.assertActionsExecuted(actionsCtx([{ type: 'voting', action: {} }]), {}, 'ERR_X', [7])
  await fast.assertActionsExecuted(actionsCtx([doneWith('boom')]), {}, 'ERR_X', [])
  await fast.assertActionsExecuted(actionsCtx([doneWith('boom')]), { _woActionIds: [] }, 'ERR_X')
  t.pass('legacy callers keep their behaviour')
})
