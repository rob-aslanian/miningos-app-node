'use strict'

const test = require('brittle')
const Ajv = require('ajv')
const { replaceWorkOrderPart } = require('../../../workers/lib/server/handlers/work.order.replace.handlers')
const schemas = require('../../../workers/lib/server/schemas/work.orders.schemas')
const { ENDPOINTS } = require('../../../workers/lib/constants')
const { WO_RACK, userMeta, part, buildHbmCtx, rejects } = require('../helpers/hbm')

const TANK = 'acme.container'

const outHb = (info = {}) => part('hashboard', 'hb-out', { subType: 'A3197', serialNum: 'HB-OUT', parentDeviceModel: 'av', location: TANK, pos: '1_75', status: 'faulty', ...info })
const spareHb = (id = 'hb-new', info = {}) => part('hashboard', id, { subType: 'A3197', serialNum: `SN-${id}`, parentDeviceModel: 'av', status: 'ok_repaired', ...info })

const hbmWo = (info = {}) => ({
  id: 'wo-1',
  code: 'IVI-5-0001',
  type: 'inventory-work_order',
  rack: WO_RACK,
  info: {
    type: 5,
    status: 'open',
    deviceType: 'hashboard',
    deviceIdentifier: 'HB-OUT',
    devicePos: '1_75',
    partsMoves: [{ partId: 'hb-out', partCode: 'HASHBOARD-hb-out', role: 'diagnosis', ts: 1, user: 'op@test' }],
    ...info
  }
})

const request = (body = {}, id = 'wo-1') => ({
  ...userMeta('tech@test'),
  params: { id },
  body: { replacementPartId: 'hb-new', toLocation: 'site.lab', ...body }
})

const seatedAt = (things, pos) => things.filter(t => t.type !== 'inventory-work_order' && t.info.location === TANK && t.info.pos === pos).map(t => t.id)

test('replace: the out part leaves, the spare takes its seat and both moves are recorded', async (t) => {
  const things = [hbmWo(), outHb(), spareHb()]
  const flow = buildHbmCtx({ things })
  const res = await replaceWorkOrderPart(flow.ctx, request({ reason: 'chain broken' }))

  const [wo, out, spare] = things
  t.alike(seatedAt(things, '1_75'), ['hb-new'], 'exactly one part holds the seat')
  t.is(out.info.location, 'site.lab')
  t.is(out.info.pos, null)
  t.is(out.info.status, 'faulty')
  t.is(out.info.workOrderId, 'wo-1')
  t.is(out.info.workOrderCode, 'IVI-5-0001')
  t.is(spare.info.location, TANK)
  t.is(spare.info.pos, '1_75')
  t.is(spare.info.status, 'in_operation')
  t.is(spare.info.workOrderId, 'wo-1')

  t.alike(flow.updates().map(u => u.id), ['hb-out', 'hb-new', 'wo-1'], 'out first, then the replacement, then the record')
  t.alike(wo.info.partsMoves.map(m => m.role), ['diagnosis', 'out', 'replacement'])
  const [, outMove, inMove] = wo.info.partsMoves
  t.alike(
    { ...outMove, ts: 0 },
    { role: 'out', partId: 'hb-out', partCode: 'HASHBOARD-hb-out', partModel: 'A3197', deviceType: 'hashboard', fromLocation: TANK, toLocation: 'site.lab', fromPos: '1_75', toPos: null, fromStatus: 'faulty', toStatus: 'faulty', partStatus: 'faulty', reason: 'chain broken', ts: 0, user: 'tech@test' }
  )
  t.alike(
    { ...inMove, ts: 0 },
    { role: 'replacement', partId: 'hb-new', partCode: 'HASHBOARD-hb-new', partModel: 'A3197', deviceType: 'hashboard', replacesPartId: 'hb-out', replacesPartCode: 'HASHBOARD-hb-out', fromLocation: 'site.warehouse', toLocation: TANK, fromPos: null, toPos: '1_75', fromStatus: 'ok_repaired', toStatus: 'in_operation', ts: 0, user: 'tech@test' }
  )
  t.is(res.workOrderId, 'wo-1')
  t.is(res.pos, '1_75')
  t.alike(res.out, outMove)
  t.alike(res.replacement, inMove)
})

test('replace: the out part takes the status sent with the request', async (t) => {
  const things = [hbmWo(), outHb(), spareHb()]
  const flow = buildHbmCtx({ things })
  await replaceWorkOrderPart(flow.ctx, request({ status: 'scrapped', toLocation: 'scrapped' }))
  t.is(things[1].info.status, 'scrapped')
  t.is(things[1].info.location, 'scrapped')
  t.is(things[0].info.partsMoves[1].toStatus, 'scrapped')
})

test('replace: works for a PSU in either tank and for a control board of the tank brand', async (t) => {
  const psuOut = part('psu', 'ps-out', { subType: 'PS273A', parentDeviceModel: 'hbm', location: TANK, pos: '2_3' })
  const psuNew = part('psu', 'ps-new', { subType: 'P556Z', parentDeviceModel: 'wm' })
  const wo = hbmWo({ deviceType: 'psu', partsMoves: [{ partId: 'ps-out', role: 'diagnosis' }] })
  const things = [wo, psuOut, psuNew]
  await replaceWorkOrderPart(buildHbmCtx({ things }).ctx, request({ replacementPartId: 'ps-new' }))
  t.alike(seatedAt(things, '2_3'), ['ps-new'])
})

test('replace: a replacement of the wrong brand is refused with nothing moved', async (t) => {
  const things = [hbmWo(), outHb(), spareHb('hb-new', { parentDeviceModel: 'wm', subType: 'M66S' })]
  const flow = buildHbmCtx({ things })
  await rejects(t, replaceWorkOrderPart(flow.ctx, request()), 'ERR_PART_TANK_VENDOR_MISMATCH')
  t.is(flow.pushed.length, 0)
  t.alike(seatedAt(things, '1_75'), ['hb-out'])
})

test('replace: a second swap on the same work order is refused', async (t) => {
  const things = [hbmWo(), outHb(), spareHb(), spareHb('hb-third')]
  const flow = buildHbmCtx({ things })
  await replaceWorkOrderPart(flow.ctx, request())
  const writes = flow.pushed.length
  await rejects(t, replaceWorkOrderPart(flow.ctx, request({ replacementPartId: 'hb-third' })), 'ERR_WO_HBM_ALREADY_REPLACED')
  t.is(flow.pushed.length, writes)
  t.alike(seatedAt(things, '1_75'), ['hb-new'])
})

test('replace: when seating the replacement fails the out part goes back to its seat', async (t) => {
  const things = [hbmWo(), outHb({ status: 'in_operation' }), spareHb()]
  const flow = buildHbmCtx({ things, callErrors: { 'hb-new': '[HRPC_ERR]=ERR_PART_POS_OCCUPIED' } })
  await rejects(t, replaceWorkOrderPart(flow.ctx, request()), 'ERR_PART_POS_OCCUPIED')

  const [wo, out, spare] = things
  t.alike(seatedAt(things, '1_75'), ['hb-out'])
  t.is(out.info.location, TANK)
  t.is(out.info.status, 'in_operation', 'the out part gets its previous status back')
  t.is(spare.info.location, 'site.warehouse')
  t.is(spare.info.pos, undefined)
  t.alike(wo.info.partsMoves.map(m => m.role), ['diagnosis'], 'nothing is recorded for a swap that did not happen')
  t.alike(flow.updates().map(u => u.id), ['hb-out', 'hb-new', 'hb-out'])
})

test('replace: a replacement refusal that is not a rack rule is restored and reported as a 409', async (t) => {
  const things = [hbmWo(), outHb(), spareHb()]
  const flow = buildHbmCtx({ things, callErrors: { 'hb-new': '[HRPC_ERR]=ERR_STORE_DOWN' } })
  await rejects(t, replaceWorkOrderPart(flow.ctx, request()), 'ERR_WO_REPLACEMENT_PUSH_FAILED:[HRPC_ERR]=ERR_STORE_DOWN', 409)
  t.alike(seatedAt(things, '1_75'), ['hb-out'])
})

test('replace: a failed restore is reported with where the out part is', async (t) => {
  const things = [hbmWo(), outHb(), spareHb()]
  const flow = buildHbmCtx({
    things,
    callErrors: {
      'hb-new': '[HRPC_ERR]=ERR_PART_POS_OCCUPIED',
      'hb-out': (call) => (call.info.location === TANK ? '[HRPC_ERR]=ERR_STORE_DOWN' : undefined)
    }
  })
  try {
    await replaceWorkOrderPart(flow.ctx, request())
    t.fail('expected a rejection')
  } catch (err) {
    t.is(err.statusCode, 500)
    t.is(err.message, 'ERR_WO_REPLACE_ROLLBACK_FAILED:ERR_PART_POS_OCCUPIED')
    t.is(err.detail.outPartId, 'hb-out')
    t.is(err.detail.seat, '1_75')
    t.is(err.detail.toLocation, 'site.lab')
    t.ok(err.detail.rollback.includes('ERR_STORE_DOWN'))
  }
  t.alike(seatedAt(things, '1_75'), [])
})

test('replace: when the out part cannot leave nothing else is attempted', async (t) => {
  const things = [hbmWo(), outHb(), spareHb()]
  const flow = buildHbmCtx({ things, callErrors: { 'hb-out': '[HRPC_ERR]=ERR_STORE_DOWN' } })
  await rejects(t, replaceWorkOrderPart(flow.ctx, request()), 'ERR_WO_REPLACE_OUT_FAILED:[HRPC_ERR]=ERR_STORE_DOWN', 409)
  t.alike(flow.updates().map(u => u.id), ['hb-out'])
  t.alike(seatedAt(things, '1_75'), ['hb-out'])
})

test('replace: a swap that moved the parts but failed to record is finished by sending it again', async (t) => {
  const things = [hbmWo(), outHb(), spareHb(), spareHb('hb-third')]
  let storeDown = true
  const flow = buildHbmCtx({ things, callErrors: { 'wo-1': () => (storeDown ? '[HRPC_ERR]=ERR_STORE_DOWN' : undefined) } })
  await rejects(t, replaceWorkOrderPart(flow.ctx, request({ reason: 'chain broken' })), 'ERR_WO_REPLACE_RECORD_FAILED:[HRPC_ERR]=ERR_STORE_DOWN', 409)
  t.alike(seatedAt(things, '1_75'), ['hb-new'])
  t.alike(things[0].info.partsMoves.map(m => m.role), ['diagnosis'])

  storeDown = false
  await rejects(t, replaceWorkOrderPart(flow.ctx, request({ replacementPartId: 'hb-third' })), 'ERR_WO_HBM_PART_NOT_SEATED')

  const partWrites = flow.updates().filter(u => u.id !== 'wo-1').length
  const res = await replaceWorkOrderPart(flow.ctx, request({ reason: 'chain broken' }))
  t.is(flow.updates().filter(u => u.id !== 'wo-1').length, partWrites, 'no part is moved again')
  t.alike(things[0].info.partsMoves.map(m => m.role), ['diagnosis', 'out', 'replacement'])
  const [, outMove, inMove] = things[0].info.partsMoves
  t.is(outMove.partId, 'hb-out')
  t.is(outMove.toLocation, 'site.lab')
  t.is(outMove.fromPos, '1_75')
  t.is(outMove.toStatus, 'faulty')
  t.is(outMove.reason, 'chain broken')
  t.is(inMove.partId, 'hb-new')
  t.is(inMove.toPos, '1_75')
  t.is(res.pos, '1_75')

  await rejects(t, replaceWorkOrderPart(flow.ctx, request()), 'ERR_WO_HBM_ALREADY_REPLACED')
})

test('replace: only an open, unlocked HBM work order can swap', async (t) => {
  const attempt = (wo) => {
    const flow = buildHbmCtx({ things: [wo, outHb(), spareHb()] })
    return { flow, promise: replaceWorkOrderPart(flow.ctx, request()) }
  }
  for (const [info, code] of [
    [{ type: 3 }, 'ERR_WO_REPLACE_NOT_SUPPORTED'],
    [{ type: 4 }, 'ERR_WO_REPLACE_NOT_SUPPORTED'],
    [{ type: 2 }, 'ERR_WO_REPLACE_NOT_SUPPORTED'],
    [{ status: 'closed' }, 'ERR_WO_INVALID_STATUS_TRANSITION'],
    [{ status: 'cancelled' }, 'ERR_WO_INVALID_STATUS_TRANSITION'],
    [{ locked: true }, 'ERR_WO_LOCKED']
  ]) {
    const { flow, promise } = attempt(hbmWo(info))
    await rejects(t, promise, code)
    t.is(flow.pushed.length, 0)
  }

  const inProgress = attempt(hbmWo({ status: 'in_progress' }))
  await inProgress.promise
  t.is(inProgress.flow.updates().length, 3)

  const missing = buildHbmCtx({ things: [outHb(), spareHb()] })
  await rejects(t, replaceWorkOrderPart(missing.ctx, request()), 'ERR_WORK_ORDER_NOT_FOUND', 404)
})

test('replace: the out part must be the seated part of the work order', async (t) => {
  const notSeated = buildHbmCtx({ things: [hbmWo(), outHb({ location: 'site.lab', pos: null }), spareHb()] })
  await rejects(t, replaceWorkOrderPart(notSeated.ctx, request()), 'ERR_WO_HBM_PART_NOT_SEATED')

  const gone = buildHbmCtx({ things: [hbmWo(), spareHb()] })
  await rejects(t, replaceWorkOrderPart(gone.ctx, request()), 'ERR_PART_NOT_FOUND')

  const noDiagnosis = buildHbmCtx({ things: [hbmWo({ partsMoves: [] }), outHb(), spareHb()] })
  await rejects(t, replaceWorkOrderPart(noDiagnosis.ctx, request()), 'ERR_PART_NOT_FOUND')

  for (const flow of [notSeated, gone, noDiagnosis]) t.is(flow.pushed.length, 0)
})

test('replace: the destination must be a known location outside the container', async (t) => {
  const flow = buildHbmCtx({ things: [hbmWo(), outHb(), spareHb()] })
  await rejects(t, replaceWorkOrderPart(flow.ctx, request({ toLocation: TANK })), 'ERR_WO_HBM_OUT_LOCATION_INVALID')
  await rejects(t, replaceWorkOrderPart(flow.ctx, request({ toLocation: 'moon.base' })), 'ERR_INVALID_LOCATION')
  t.is(flow.pushed.length, 0)
})

test('replace: the replacement must be a free spare of the same part type', async (t) => {
  const cases = [
    [part('psu', 'hb-new', { subType: 'PS273A' }), 'ERR_WO_REPLACEMENT_DEVICE_TYPE_INVALID'],
    [{ id: 'hb-new', type: 'miner-wm-m63spp', info: {} }, 'ERR_WO_REPLACEMENT_DEVICE_TYPE_INVALID'],
    [spareHb('hb-new', { location: TANK, pos: '1_80' }), 'ERR_WO_REPLACEMENT_NOT_AVAILABLE'],
    [spareHb('hb-new', { location: TANK }), 'ERR_WO_REPLACEMENT_NOT_AVAILABLE'],
    [spareHb('hb-new', { parentDeviceId: 'm-1', parentDeviceCode: 'WM-1' }), 'ERR_WO_REPLACEMENT_NOT_AVAILABLE'],
    [spareHb('hb-new', { parentDeviceSN: 'M-SN-1' }), 'ERR_WO_REPLACEMENT_NOT_AVAILABLE'],
    [spareHb('hb-new', { parentDeviceModel: undefined }), 'ERR_PART_TANK_VENDOR_MISMATCH']
  ]
  for (const [replacement, code] of cases) {
    const flow = buildHbmCtx({ things: [hbmWo(), outHb(), replacement] })
    await rejects(t, replaceWorkOrderPart(flow.ctx, request()), code)
    t.is(flow.pushed.length, 0)
  }

  const flow = buildHbmCtx({ things: [hbmWo(), outHb()] })
  await rejects(t, replaceWorkOrderPart(flow.ctx, request()), 'ERR_WO_REPLACEMENT_NOT_FOUND')
  await rejects(t, replaceWorkOrderPart(flow.ctx, request({ replacementPartId: 'hb-out' })), 'ERR_REPLACES_PART_SELF')
  await rejects(t, replaceWorkOrderPart(flow.ctx, request({ replacementPartId: 'wo-1' })), 'ERR_WO_REPLACEMENT_NOT_FOUND')
})

test('replace: a site without the hbm block cannot swap', async (t) => {
  const flow = buildHbmCtx({ things: [hbmWo(), outHb(), spareHb()], hbm: null })
  await rejects(t, replaceWorkOrderPart(flow.ctx, request()), 'ERR_HBM_NOT_CONFIGURED')
  t.is(flow.pushed.length, 0)
})

test('replace: two swaps racing on one work order let only one run', async (t) => {
  const things = [hbmWo(), outHb(), spareHb(), spareHb('hb-third')]
  const flow = buildHbmCtx({ things })
  const results = await Promise.allSettled([
    replaceWorkOrderPart(flow.ctx, request()),
    replaceWorkOrderPart(flow.ctx, request({ replacementPartId: 'hb-third' }))
  ])
  t.alike(results.map(r => r.status), ['fulfilled', 'rejected'])
  t.is(results[1].reason.message, 'ERR_WO_REPLACE_IN_PROGRESS')
  t.is(results[1].reason.statusCode, 409)
  t.alike(seatedAt(things, '1_75'), ['hb-new'])

  await rejects(t, replaceWorkOrderPart(flow.ctx, request({ replacementPartId: 'hb-third' })), 'ERR_WO_HBM_ALREADY_REPLACED')
})

test('replace: a failed swap releases the work order for a retry', async (t) => {
  const things = [hbmWo(), outHb(), spareHb('hb-new', { parentDeviceModel: 'wm' }), spareHb('hb-good')]
  const flow = buildHbmCtx({ things })
  await rejects(t, replaceWorkOrderPart(flow.ctx, request()), 'ERR_PART_TANK_VENDOR_MISMATCH')
  await replaceWorkOrderPart(flow.ctx, request({ replacementPartId: 'hb-good' }))
  t.alike(seatedAt(things, '1_75'), ['hb-good'])
})

test('replace: a technician without inventory write still moves the parts through the work order', async (t) => {
  const things = [hbmWo(), outHb(), spareHb()]
  const flow = buildHbmCtx({ things })
  flow.ctx.authLib = { getTokenPerms: async () => ({ permissions: ['work_order:rw', 'actions:rw', 'inventory:r'] }) }
  await replaceWorkOrderPart(flow.ctx, request())
  const partPushes = flow.pushed.filter(p => p.params[0].id !== 'wo-1')
  t.ok(partPushes.every(p => p.authPerms.includes('inventory:rw')))
  t.absent(partPushes.some(p => p.authPerms.includes('inventory:r')))
})

test('replace: the request schema names the replacement and the destination', (t) => {
  const validate = new Ajv().compile(schemas.replacePart.body)
  t.is(ENDPOINTS.WORK_ORDER_REPLACE_PART, '/auth/work-orders/:id/replace-part')
  t.ok(validate({ replacementPartId: 'p-1', toLocation: 'site.lab' }))
  t.ok(validate({ replacementPartId: 'p-1', toLocation: 'site.lab', reason: 'broken', status: 'faulty' }))
  t.absent(validate({ toLocation: 'site.lab' }))
  t.absent(validate({ replacementPartId: 'p-1' }))
  t.absent(validate({ replacementPartId: 'p-1', toLocation: 'site.lab', pos: '1_1' }))
  t.absent(validate({ replacementPartId: 'p-1', toLocation: 'site.lab', locked: false }))
})
