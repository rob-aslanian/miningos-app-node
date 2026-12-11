'use strict'

const test = require('brittle')
const Ajv = require('ajv')
const { updateWorkOrder } = require('../../../workers/lib/server/handlers/work.orders.handlers')
const { replaceWorkOrderPart } = require('../../../workers/lib/server/handlers/work.order.replace.handlers')
const { listSpareParts } = require('../../../workers/lib/server/handlers/spare.parts.handlers')
const schemas = require('../../../workers/lib/server/schemas/work.orders.schemas')
const { WO_RACK, userMeta, part, buildHbmCtx, rejects } = require('../helpers/hbm')

const TANK = 'acme.container'

const oldHb = (info = {}) => part('hashboard', 'hb-old', { subType: 'A3197', serialNum: 'HB-OLD', parentDeviceModel: 'av', location: TANK, pos: '1_75', status: 'in_operation', ...info })
const newHb = (info = {}) => part('hashboard', 'hb-new', { subType: 'M66S', serialNum: 'HB-NEW', parentDeviceModel: 'wm', location: TANK, pos: '2_10', status: 'in_operation', ...info })

const hbmWo = (info = {}) => ({
  id: 'wo-1',
  code: 'IVI-5-0001',
  type: 'inventory-work_order',
  rack: WO_RACK,
  info: {
    type: 5,
    status: 'open',
    issue: 'no hash',
    deviceType: 'hashboard',
    deviceModel: 'A3197',
    deviceIdentifier: 'HB-OLD',
    deviceCode: 'HASHBOARD-hb-old',
    devicePos: '1_75',
    partsMoves: [{ partId: 'hb-old', partCode: 'HASHBOARD-hb-old', role: 'diagnosis', ts: 1, user: 'op@test' }],
    ...info
  }
})

const patch = (body = { deviceIdentifier: 'HB-NEW' }, id = 'wo-1') => ({ ...userMeta('tech@test'), params: { id }, body })

const linkedCount = async (ctx, id) => {
  const res = await listSpareParts(ctx, { query: { query: JSON.stringify({ id }) } })
  return res.data[0].linkedWoCount
}

test('change part: the work order moves to the new part and its seat', async (t) => {
  const things = [hbmWo(), oldHb(), newHb()]
  const flow = buildHbmCtx({ things })
  const res = await updateWorkOrder(flow.ctx, patch())

  const [wo, , fresh] = things
  t.is(wo.info.deviceIdentifier, 'HB-NEW')
  t.is(wo.info.deviceType, 'hashboard')
  t.is(wo.info.deviceModel, 'M66S', 'the model follows the new part when none is sent')
  t.is(wo.info.deviceCode, 'HASHBOARD-hb-new')
  t.is(wo.info.devicePos, '2_10')
  t.is(wo.info.deviceStatus, null)
  t.is(wo.info.issue, 'no hash', 'the rest of the work order is kept')
  t.is(wo.info.partsMoves.length, 1)
  t.alike({ ...wo.info.partsMoves[0], ts: 0 }, { partId: 'hb-new', partCode: 'HASHBOARD-hb-new', role: 'diagnosis', ts: 0, user: 'tech@test' })
  t.is(fresh.info.workOrderId, 'wo-1')
  t.is(fresh.info.workOrderCode, 'IVI-5-0001')
  t.is(fresh.info.status, 'in_operation', 'the new part keeps its status')
  t.alike(flow.updates().map(u => u.id), ['hb-new', 'wo-1'], 'the untouched old part is not written')
  t.is(res.length, 1)
  t.alike(res[0].errors, [])
})

test('change part: the old part loses the work order and the new one gains it', async (t) => {
  const things = [hbmWo(), oldHb(), newHb()]
  const flow = buildHbmCtx({ things })
  t.is(await linkedCount(flow.ctx, 'hb-old'), 1)
  t.is(await linkedCount(flow.ctx, 'hb-new'), 0)

  await updateWorkOrder(flow.ctx, patch())

  t.is(await linkedCount(flow.ctx, 'hb-old'), 0)
  t.is(await linkedCount(flow.ctx, 'hb-new'), 1)
})

test('change part: a spare of a container model clears the seat', async (t) => {
  const things = [hbmWo(), oldHb(), newHb({ location: 'site.lab', pos: null, status: 'faulty' })]
  const flow = buildHbmCtx({ things })
  await updateWorkOrder(flow.ctx, patch())
  t.is(things[0].info.devicePos, null)
  t.is(things[0].info.deviceIdentifier, 'HB-NEW')
})

test('change part: the fields sent with the request win and other edits ride along', async (t) => {
  const things = [hbmWo(), oldHb(), newHb()]
  const flow = buildHbmCtx({ things })
  await updateWorkOrder(flow.ctx, patch({ deviceIdentifier: 'HASHBOARD-hb-new', deviceType: 'hashboard', deviceModel: 'M66S+', issue: 'chain 2 dead', info: { deviceStatus: 'faulty', notes: 'picked the wrong board' } }))

  const wo = things[0]
  t.is(wo.info.deviceIdentifier, 'HASHBOARD-hb-new', 'the identifier is stored as sent')
  t.is(wo.info.deviceModel, 'M66S+')
  t.is(wo.info.issue, 'chain 2 dead')
  t.is(wo.info.notes, 'picked the wrong board')
  t.is(wo.info.deviceStatus, 'faulty')
  t.is(things[2].info.status, 'in_operation', 'a status in the request is recorded on the work order only')
  t.is(wo.info.partsMoves[0].partId, 'hb-new')
})

test('change part: the part type may change with the part', async (t) => {
  const psu = part('psu', 'ps-1', { subType: 'PS273A', serialNum: 'PS-1', parentDeviceModel: 'hbm', location: TANK, pos: '1_3' })
  const things = [hbmWo(), oldHb(), psu]
  const flow = buildHbmCtx({ things })
  await updateWorkOrder(flow.ctx, patch({ deviceIdentifier: 'PS-1', deviceType: 'psu', deviceModel: 'PS273A' }))
  t.is(things[0].info.deviceType, 'psu')
  t.is(things[0].info.devicePos, '1_3')

  const again = [hbmWo(), oldHb(), part('psu', 'ps-1', { subType: 'PS273A', serialNum: 'PS-1', parentDeviceModel: 'hbm' })]
  await updateWorkOrder(buildHbmCtx({ things: again }).ctx, patch({ deviceIdentifier: 'PS-1' }))
  t.is(again[0].info.deviceType, 'psu', 'the type follows the part when none is sent')
})

test('change part: a status set when the work order was opened is put back on the old part', async (t) => {
  const wo = hbmWo({
    deviceStatus: 'faulty',
    partsMoves: [{ partId: 'hb-old', partCode: 'HASHBOARD-hb-old', role: 'diagnosis', fromStatus: 'in_operation', toStatus: 'faulty', ts: 1, user: 'op@test' }]
  })
  const things = [wo, oldHb({ status: 'faulty', workOrderId: 'wo-1', workOrderCode: 'IVI-5-0001' }), newHb()]
  const flow = buildHbmCtx({ things })
  await updateWorkOrder(flow.ctx, patch())

  const updates = flow.updates()
  t.alike(updates.map(u => u.id), ['hb-new', 'hb-old', 'wo-1', 'hb-old'])
  t.alike(updates[1].info, { status: 'in_operation', workOrderId: 'wo-1', workOrderCode: 'IVI-5-0001' }, 'the restore carries the work order the rack asks for')
  t.alike(updates[3].info, { workOrderId: null, workOrderCode: null })
  t.is(things[1].info.status, 'in_operation')
  t.is(things[1].info.workOrderId, null)
  t.is(things[1].info.pos, '1_75', 'the old part stays in its seat')
  t.is(things[0].info.deviceStatus, null, 'the status recorded for the old part is dropped')
  t.absent('toStatus' in things[0].info.partsMoves[0])
  t.is(await linkedCount(flow.ctx, 'hb-old'), 0)
})

test('change part: a status somebody changed since is left alone', async (t) => {
  const wo = hbmWo({
    partsMoves: [{ partId: 'hb-old', role: 'diagnosis', fromStatus: 'in_operation', toStatus: 'faulty', ts: 1, user: 'op@test' }]
  })
  const things = [wo, oldHb({ status: 'ok_repaired', workOrderId: 'wo-9' }), newHb()]
  const flow = buildHbmCtx({ things })
  await updateWorkOrder(flow.ctx, patch())
  t.alike(flow.updates().map(u => u.id), ['hb-new', 'wo-1'])
  t.is(things[1].info.status, 'ok_repaired')
  t.is(things[1].info.workOrderId, 'wo-9', 'a link to another work order is not cleared')
})

test('change part: an old part that only points at the work order is unlinked', async (t) => {
  const things = [hbmWo(), oldHb({ workOrderId: 'wo-1', workOrderCode: 'IVI-5-0001' }), newHb()]
  const flow = buildHbmCtx({ things })
  await updateWorkOrder(flow.ctx, patch())
  t.alike(flow.updates().map(u => u.id), ['hb-new', 'wo-1', 'hb-old'])
  t.is(things[1].info.workOrderId, null)
  t.is(things[1].info.status, 'in_operation')
})

test('change part: refused once the old part has other history on the work order', async (t) => {
  const moves = [
    { partId: 'hb-old', role: 'diagnosis', ts: 1, user: 'op@test' },
    { partId: 'hb-old', role: 'original', fromStatus: 'in_operation', toStatus: 'faulty', ts: 2, user: 'op@test' }
  ]
  const things = [hbmWo({ partsMoves: moves }), oldHb({ status: 'faulty' }), newHb()]
  const flow = buildHbmCtx({ things })
  await rejects(t, updateWorkOrder(flow.ctx, patch()), 'ERR_WO_HBM_PART_CHANGE_NOT_ALLOWED')
  t.is(flow.updates().length, 0)
  t.is(things[0].info.deviceIdentifier, 'HB-OLD')
})

test('change part: refused when the status set at opening has nothing to go back to', async (t) => {
  const wo = hbmWo({ partsMoves: [{ partId: 'hb-old', role: 'diagnosis', fromStatus: null, toStatus: 'faulty', ts: 1, user: 'op@test' }] })
  const flow = buildHbmCtx({ things: [wo, oldHb({ status: 'faulty', workOrderId: 'wo-1' }), newHb()] })
  await rejects(t, updateWorkOrder(flow.ctx, patch()), 'ERR_WO_HBM_PART_CHANGE_NOT_ALLOWED')
  t.is(flow.updates().length, 0)
})

test('change part: refused after a swap', async (t) => {
  const moves = [
    { partId: 'hb-old', role: 'diagnosis', ts: 1, user: 'op@test' },
    { partId: 'hb-old', role: 'out', ts: 2, user: 'op@test' },
    { partId: 'hb-x', role: 'replacement', ts: 2, user: 'op@test' }
  ]
  const flow = buildHbmCtx({ things: [hbmWo({ partsMoves: moves }), oldHb({ location: 'site.lab', pos: null }), newHb()] })
  await rejects(t, updateWorkOrder(flow.ctx, patch()), 'ERR_WO_HBM_ALREADY_REPLACED')
  t.is(flow.updates().length, 0)
})

test('change part: refused on a closed, cancelled or locked work order', async (t) => {
  for (const status of ['closed', 'cancelled']) {
    const flow = buildHbmCtx({ things: [hbmWo({ status }), oldHb(), newHb()] })
    await rejects(t, updateWorkOrder(flow.ctx, patch()), 'ERR_WO_INVALID_STATUS_TRANSITION')
    t.is(flow.updates().length, 0)
  }
  const flow = buildHbmCtx({ things: [hbmWo({ locked: true }), oldHb(), newHb()] })
  await rejects(t, updateWorkOrder(flow.ctx, patch()), 'ERR_WO_LOCKED')
  t.is(flow.updates().length, 0)
})

test('change part: the new part must exist and pass the HBM work order rule', async (t) => {
  const cases = [
    [[], { deviceIdentifier: 'HB-NEW' }, 'ERR_PART_NOT_FOUND'],
    [[newHb()], { deviceIdentifier: 'HB-NEW', deviceType: 'psu' }, 'ERR_INVALID_DEVICE_TYPE'],
    [[part('hashboard', 'hb-std', { subType: 'M63S', serialNum: 'HB-STD', parentDeviceModel: 'wm' })], { deviceIdentifier: 'HB-STD' }, 'ERR_WO_HBM_PART_REQUIRED'],
    [[{ id: 'm-1', code: 'WM-1', type: 'miner-wm-m63', rack: 'miner-rack', tags: ['t-miner'], info: { serialNum: 'M-SN-1' } }], { deviceIdentifier: 'M-SN-1' }, 'ERR_WO_HBM_PART_REQUIRED']
  ]
  for (const [extra, body, code] of cases) {
    const flow = buildHbmCtx({ things: [hbmWo(), oldHb(), ...extra] })
    await rejects(t, updateWorkOrder(flow.ctx, patch(body)), code)
    t.is(flow.updates().length, 0, `${code} writes nothing`)
  }
})

test('change part: refused when the tank config is not available', async (t) => {
  const flow = buildHbmCtx({ things: [hbmWo(), oldHb(), newHb()], hbm: null })
  await rejects(t, updateWorkOrder(flow.ctx, patch()), 'ERR_WO_HBM_PART_REQUIRED')
  t.is(flow.updates().length, 0)
})

test('change part: parts moves cannot be rewritten in the same request', async (t) => {
  const flow = buildHbmCtx({ things: [hbmWo(), oldHb(), newHb()] })
  await rejects(t, updateWorkOrder(flow.ctx, patch({ deviceIdentifier: 'HB-NEW', info: { partsMoves: [{ role: 'diagnosis', partId: 'hb-new' }] } })), 'ERR_WO_HBM_PART_CHANGE_NOT_ALLOWED')
  t.is(flow.updates().length, 0)
})

test('change part: a refused link to the new part leaves the work order alone', async (t) => {
  const things = [hbmWo(), oldHb(), newHb()]
  const flow = buildHbmCtx({ things, callErrors: { 'hb-new': 'ERR_THING_NOTFOUND' } })
  await rejects(t, updateWorkOrder(flow.ctx, patch()), 'ERR_WO_PART_CHANGE_LINK_FAILED:ERR_THING_NOTFOUND', 409)
  t.is(things[0].info.deviceIdentifier, 'HB-OLD')
  t.alike(flow.updates().map(u => u.id), ['hb-new'])
})

test('change part: a failed work order write can be sent again', async (t) => {
  const wo = hbmWo({
    deviceStatus: 'faulty',
    partsMoves: [{ partId: 'hb-old', role: 'diagnosis', fromStatus: 'in_operation', toStatus: 'faulty', ts: 1, user: 'op@test' }]
  })
  const things = [wo, oldHb({ status: 'faulty', workOrderId: 'wo-1' }), newHb()]
  let refuse = true
  const flow = buildHbmCtx({ things, callErrors: { 'wo-1': () => (refuse ? 'ERR_SLAVE_BLOCK' : undefined) } })
  await rejects(t, updateWorkOrder(flow.ctx, patch()), 'ERR_WO_PART_CHANGE_FAILED:ERR_SLAVE_BLOCK', 409)
  t.is(things[0].info.deviceIdentifier, 'HB-OLD')
  t.is(things[1].info.status, 'in_operation', 'the old part was already put back')

  refuse = false
  await updateWorkOrder(flow.ctx, patch())
  t.is(things[0].info.deviceIdentifier, 'HB-NEW')
  t.is(things[0].info.partsMoves[0].partId, 'hb-new')
  t.is(things[1].info.status, 'in_operation')
  t.is(things[1].info.workOrderId, null)
  t.is(things[2].info.workOrderId, 'wo-1')
})

test('change part: a failed unlink of the old part becomes a note and the change stands', async (t) => {
  const things = [hbmWo(), oldHb({ workOrderId: 'wo-1' }), newHb()]
  const flow = buildHbmCtx({ things, callErrors: { 'hb-old': 'ERR_SLAVE_BLOCK' } })
  const res = await updateWorkOrder(flow.ctx, patch())
  t.alike(res[0].errors, [])
  t.is(things[0].info.deviceIdentifier, 'HB-NEW')
  const note = flow.calls.find(c => c.method === 'saveThingComment')
  t.is(note.params.thingId, 'wo-1')
  t.is(note.params.kind, 'note')
  t.ok(note.params.comment.includes('HASHBOARD-hb-old'))
})

test('change part: a work order whose old part is gone can still be pointed at a part', async (t) => {
  const things = [hbmWo(), newHb()]
  const flow = buildHbmCtx({ things })
  await updateWorkOrder(flow.ctx, patch())
  t.is(things[0].info.deviceIdentifier, 'HB-NEW')
  t.alike(things[0].info.partsMoves.map(m => m.partId), ['hb-new'])
})

test('change part: a work order without a diagnosis entry gets one for the new part', async (t) => {
  const things = [hbmWo({ partsMoves: [] }), oldHb(), newHb()]
  const flow = buildHbmCtx({ things })
  await updateWorkOrder(flow.ctx, patch())
  t.alike(things[0].info.partsMoves.map(m => m.partId), ['hb-new'])
  t.alike(flow.updates().map(u => u.id), ['hb-new', 'wo-1'])
})

test('change part: an old part another work order has touched since is left as it is', async (t) => {
  const wo = hbmWo({
    deviceStatus: 'faulty',
    partsMoves: [{ partId: 'hb-old', role: 'diagnosis', fromStatus: 'in_operation', toStatus: 'faulty', ts: 1, user: 'op@test' }]
  })
  const things = [wo, oldHb({ status: 'faulty', location: 'site.lab', pos: null, workOrderId: 'wo-2', workOrderCode: 'IVI-2-0007' }), newHb()]
  const flow = buildHbmCtx({ things })
  await updateWorkOrder(flow.ctx, patch())
  t.alike(flow.updates().map(u => u.id), ['hb-new', 'wo-1'])
  t.is(things[1].info.status, 'faulty', 'a part moved out by another work order is not put back in operation')
  t.is(things[1].info.workOrderId, 'wo-2')
  t.is(things[0].info.deviceIdentifier, 'HB-NEW')
})

test('change part: resending the stored identifier never looks the part up again', async (t) => {
  const twin = part('psu', 'ps-twin', { subType: 'PS273A', serialNum: 'HB-OLD', parentDeviceModel: 'hbm' })
  for (const things of [[hbmWo()], [hbmWo(), twin, oldHb()]]) {
    const flow = buildHbmCtx({ things })
    await updateWorkOrder(flow.ctx, patch({ deviceIdentifier: 'HB-OLD', deviceModel: 'A3197-B' }))
    t.alike(flow.updates().map(u => u.info), [{ deviceIdentifier: 'HB-OLD', deviceModel: 'A3197-B' }])
    t.is(things[0].info.partsMoves[0].partId, 'hb-old')
  }
})

test('change part: an identifier shared by two parts is refused unless the type tells them apart', async (t) => {
  const psu = part('psu', 'ps-dup', { subType: 'PS273A', serialNum: 'DUP', parentDeviceModel: 'hbm' })
  const hb = part('hashboard', 'hb-dup', { subType: 'A3197', serialNum: 'DUP', parentDeviceModel: 'av' })
  const miner = { id: 'm-1', code: 'WM-1', type: 'miner-wm-m63', rack: 'miner-rack', tags: ['t-miner'], info: { macAddress: 'DUP' } }

  const flow = buildHbmCtx({ things: [hbmWo(), oldHb(), miner, psu, hb] })
  await rejects(t, updateWorkOrder(flow.ctx, patch({ deviceIdentifier: 'DUP' })), 'ERR_WO_PART_IDENTIFIER_AMBIGUOUS')
  t.is(flow.updates().length, 0)

  const things = [hbmWo(), oldHb(), miner, psu, hb]
  await updateWorkOrder(buildHbmCtx({ things }).ctx, patch({ deviceIdentifier: 'DUP', deviceType: 'hashboard' }))
  t.is(things[0].info.partsMoves[0].partId, 'hb-dup', 'the miner and the PSU sharing the identifier are passed over')
})

test('change part: a failed lookup stops the request instead of guessing', async (t) => {
  const things = [hbmWo(), oldHb(), newHb()]
  const flow = buildHbmCtx({ things })
  const request = flow.ctx.dataProxy.requestData.bind(flow.ctx.dataProxy)
  let failOn = 1
  let reads = 0
  flow.ctx.dataProxy.requestData = async (method, ...rest) => {
    if (method === 'listThings' && ++reads === failOn) return [{ error: 'ERR_ORK_TIMEOUT' }]
    return request(method, ...rest)
  }
  // Read 1 is updateWorkOrder's lock check; the part change's own reads follow.
  for (failOn = 2; failOn <= 4; failOn++) {
    reads = 0
    await rejects(t, updateWorkOrder(flow.ctx, patch()), 'ERR_WO_PART_CHANGE_LOOKUP_FAILED', 503)
  }
  t.is(flow.updates().length, 0)
  t.is(things[0].info.deviceIdentifier, 'HB-OLD')
})

test('change part: a move recorded while the change runs stops it before the work order is rewritten', async (t) => {
  const things = [hbmWo(), oldHb(), newHb()]
  const flow = buildHbmCtx({ things })
  const request = flow.ctx.dataProxy.requestData.bind(flow.ctx.dataProxy)
  flow.ctx.dataProxy.requestData = async (method, params, ...rest) => {
    if (method === 'pushAction' && params.params[0].id === 'hb-new') {
      things[0].info.partsMoves.push({ partId: 'hb-old', role: 'original', toStatus: 'faulty', ts: 5, user: 'other@test' })
    }
    return request(method, params, ...rest)
  }
  await rejects(t, updateWorkOrder(flow.ctx, patch()), 'ERR_WO_PART_CHANGE_CONFLICT', 409)
  t.is(things[0].info.deviceIdentifier, 'HB-OLD')
  t.alike(things[0].info.partsMoves.map(m => m.role), ['diagnosis', 'original'], 'the concurrent record is kept')
})

test('change part: the type of a work order whose part is gone must stay a part type', async (t) => {
  const flow = buildHbmCtx({ things: [hbmWo()] })
  await rejects(t, updateWorkOrder(flow.ctx, patch({ deviceType: 'miner' })), 'ERR_INVALID_DEVICE_TYPE')
  await updateWorkOrder(flow.ctx, patch({ deviceType: 'psu' }))
  t.is(flow.updates().length, 1)
})

test('change part: naming the same part is an ordinary update', async (t) => {
  for (const deviceIdentifier of ['HB-OLD', 'hb-old', 'HASHBOARD-hb-old']) {
    const things = [hbmWo(), oldHb(), newHb()]
    const flow = buildHbmCtx({ things })
    await updateWorkOrder(flow.ctx, patch({ deviceIdentifier, deviceModel: 'A3197-B', issue: 'still no hash' }))
    t.alike(flow.updates(), [{ rackId: WO_RACK, id: 'wo-1', info: { deviceIdentifier, deviceModel: 'A3197-B', issue: 'still no hash' } }])
    t.is(things[0].info.partsMoves[0].partId, 'hb-old')
  }
})

test('change part: naming the same part on a locked work order is refused up front', async (t) => {
  const things = [hbmWo({ locked: true }), oldHb()]
  const flow = buildHbmCtx({ things })
  await rejects(t, updateWorkOrder(flow.ctx, patch({ deviceIdentifier: 'HB-OLD', deviceModel: 'A3197' })), 'ERR_WO_LOCKED', 400)
  t.is(flow.updates().length, 0, 'nothing is pushed to the rack')
})

test('change part: the type cannot be changed away from the part', async (t) => {
  const flow = buildHbmCtx({ things: [hbmWo(), oldHb()] })
  await rejects(t, updateWorkOrder(flow.ctx, patch({ deviceType: 'psu' })), 'ERR_INVALID_DEVICE_TYPE')
  await rejects(t, updateWorkOrder(flow.ctx, patch({ deviceIdentifier: 'HB-OLD', deviceType: 'miner' })), 'ERR_INVALID_DEVICE_TYPE')
  t.is(flow.updates().length, 0)

  await updateWorkOrder(flow.ctx, patch({ deviceType: 'hashboard', deviceModel: 'A3197' }))
  t.alike(flow.updates().map(u => u.info), [{ deviceType: 'hashboard', deviceModel: 'A3197' }])
})

test('change part: work orders of other types pass through untouched', async (t) => {
  for (const type of [1, 2, 3, 4]) {
    const things = [hbmWo({ type }), oldHb(), newHb()]
    const flow = buildHbmCtx({ things })
    const body = { deviceIdentifier: 'HB-NEW', deviceType: 'miner', deviceModel: 'whatever' }
    await updateWorkOrder(flow.ctx, patch(body))
    t.alike(flow.updates(), [{ rackId: WO_RACK, id: 'wo-1', info: body }], `type ${type} is forwarded as sent`)
    t.is(things[0].info.partsMoves[0].partId, 'hb-old')
  }
})

test('change part: an edit without device fields only reads the work order for its lock', async (t) => {
  const flow = buildHbmCtx({ things: [hbmWo(), oldHb()] })
  await updateWorkOrder(flow.ctx, patch({ issue: 'reworded', info: { notes: 'n' } }))
  t.alike(flow.calls.map(c => c.method), ['listThings', 'pushAction'])
  t.alike(flow.updates()[0].info, { issue: 'reworded', notes: 'n' })
})

test('change part: an unknown work order is left to the rack', async (t) => {
  const flow = buildHbmCtx({ things: [newHb()] })
  await updateWorkOrder(flow.ctx, patch({ deviceIdentifier: 'HB-NEW' }, 'wo-missing'))
  t.alike(flow.updates().map(u => u.id), ['wo-missing'])
})

test('change part: a change and a swap on one work order cannot overlap', async (t) => {
  const spare = part('hashboard', 'hb-spare', { subType: 'A3197', serialNum: 'HB-SPARE', parentDeviceModel: 'av', status: 'ok_repaired' })
  const things = [hbmWo(), oldHb(), newHb(), spare]
  const flow = buildHbmCtx({ things })
  const swap = replaceWorkOrderPart(flow.ctx, { ...userMeta('tech@test'), params: { id: 'wo-1' }, body: { replacementPartId: 'hb-spare', toLocation: 'site.lab' } })
  const change = updateWorkOrder(flow.ctx, patch())
  const [swapped, changed] = await Promise.allSettled([swap, change])

  t.is(swapped.status, 'fulfilled')
  t.is(changed.status, 'rejected')
  t.ok(['ERR_WO_PART_CHANGE_IN_PROGRESS', 'ERR_WO_HBM_ALREADY_REPLACED'].includes(changed.reason.message))
  t.alike(things[0].info.partsMoves.map(m => m.role), ['diagnosis', 'out', 'replacement'])
  t.is(things[0].info.deviceIdentifier, 'HB-OLD')
  t.is(things[2].info.workOrderId, undefined, 'the refused change wrote nothing')
})

test('change part: two changes at once leave one consistent work order', async (t) => {
  const third = part('hashboard', 'hb-3', { subType: 'A3197', serialNum: 'HB-3', parentDeviceModel: 'av', location: TANK, pos: '1_9' })
  const things = [hbmWo(), oldHb(), newHb(), third]
  const flow = buildHbmCtx({ things })
  const settled = await Promise.allSettled([
    updateWorkOrder(flow.ctx, patch({ deviceIdentifier: 'HB-NEW' })),
    updateWorkOrder(flow.ctx, patch({ deviceIdentifier: 'HB-3' }))
  ])
  t.alike(settled.map(s => s.status).sort(), ['fulfilled', 'rejected'])
  t.is(settled.find(s => s.status === 'rejected').reason.message, 'ERR_WO_PART_CHANGE_IN_PROGRESS')
  const wo = things[0]
  t.is(wo.info.partsMoves.length, 1)
  t.is(wo.info.deviceCode, `HASHBOARD-${wo.info.partsMoves[0].partId}`)
})

test('change part: the update schema still takes the three device fields', (t) => {
  const validate = new Ajv({ allowUnionTypes: true }).compile(schemas.update.body)
  t.ok(validate({ deviceIdentifier: 'HB-NEW' }))
  t.ok(validate({ deviceIdentifier: 'HB-NEW', deviceType: 'psu', deviceModel: 'PS273A' }))
  t.absent(validate({ deviceIdentifier: '' }))
  t.absent(validate({ devicePos: '1_1' }), 'the seat is never taken from the caller')
})
