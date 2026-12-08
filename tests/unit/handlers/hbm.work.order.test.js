'use strict'

const test = require('brittle')
const woHandlers = require('../../../workers/lib/server/handlers/work.orders.handlers')
const spHandlers = require('../../../workers/lib/server/handlers/spare.parts.handlers')
const { userMeta, part, buildHbmCtx, rejects } = require('../helpers/hbm')

const TANK = 'acme.container'

const body = (thing, extra = {}) => ({
  type: 5,
  deviceType: thing.type.split('-').pop(),
  deviceModel: thing.info.subType || 'unknown',
  deviceIdentifier: thing.info.serialNum || thing.info.macAddress || thing.id,
  issue: 'no hash',
  ...extra
})

const seatedHb = () => part('hashboard', 'hb-1', { subType: 'A3197', serialNum: 'HB-SN-1', parentDeviceModel: 'av', location: TANK, pos: '1_75', status: 'in_operation' })
const spareHb = () => part('hashboard', 'hb-2', { subType: 'M66S', serialNum: 'HB-SN-2', parentDeviceModel: 'wm' })

test('hbm wo: repairing a seated part opens a type 5 work order linked to it and its seat', async (t) => {
  const thing = seatedHb()
  const flow = buildHbmCtx({ things: [thing] })
  await woHandlers.createWorkOrder(flow.ctx, { ...userMeta('tech@test'), body: body(thing) })

  const wo = flow.workOrder()
  t.is(wo.info.type, 5)
  t.is(wo.info.deviceType, 'hashboard')
  t.is(wo.info.deviceIdentifier, 'HB-SN-1')
  t.is(wo.info.deviceCode, thing.code)
  t.is(wo.info.devicePos, '1_75')
  t.is(wo.info.issue, 'no hash')
  t.is(wo.info.createdBy, 'tech@test')
  t.absent('pos' in wo.info, 'the work order is never tagged onto the seat')
  t.is(wo.info.partsMoves.length, 1)
  t.is(wo.info.partsMoves[0].partId, 'hb-1')
  t.is(wo.info.partsMoves[0].role, 'diagnosis')
  t.is(flow.updates().length, 0, 'the part is not touched when no status is sent')
})

test('hbm wo: repairing a spare of a container model opens a work order with no seat', async (t) => {
  const thing = spareHb()
  const flow = buildHbmCtx({ things: [thing] })
  await woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: body(thing) })
  const wo = flow.workOrder()
  t.is(wo.info.type, 5)
  t.absent('devicePos' in wo.info)
  t.is(wo.info.partsMoves[0].partId, 'hb-2')
})

test('hbm wo: a standard part seated in a tank is accepted', async (t) => {
  const thing = part('hashboard', 'hb-3', { subType: 'M63S', serialNum: 'HB-SN-3', parentDeviceModel: 'wm', location: TANK, pos: '2_4' })
  const flow = buildHbmCtx({ things: [thing] })
  await woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: body(thing) })
  t.is(flow.workOrder().info.devicePos, '2_4')
})

test('hbm wo: every part type resolves by serial number, MAC address, code or id', async (t) => {
  const psu = part('psu', 'ps-1', { subType: 'PS273A', serialNum: 'PS-SN-1', parentDeviceModel: 'hbm', location: TANK, pos: '1_1' })
  const cb = part('controller', 'cb-1', { subType: 'CB6V2', macAddress: '00:1a:2b:3c:4d:5e', parentDeviceModel: 'wm', location: TANK, pos: '2_1' })
  const flow = buildHbmCtx({ things: [psu, cb] })

  await woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: body(psu) })
  await woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: body(cb) })
  await woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: body(cb, { deviceIdentifier: cb.code }) })
  await woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: body(cb, { deviceIdentifier: 'cb-1' }) })

  t.alike(flow.registered().map(wo => [wo.info.deviceType, wo.info.partsMoves[0].partId, wo.info.devicePos]), [
    ['psu', 'ps-1', '1_1'], ['controller', 'cb-1', '2_1'], ['controller', 'cb-1', '2_1'], ['controller', 'cb-1', '2_1']
  ])
})

test('hbm wo: deviceStatus is applied to the part and recorded on the diagnosis move', async (t) => {
  const thing = seatedHb()
  const flow = buildHbmCtx({ things: [thing] })
  await woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: body(thing, { info: { deviceStatus: 'faulty' } }) })

  const [update] = flow.updates()
  t.is(update.id, 'hb-1')
  t.alike(update.info, { status: 'faulty', workOrderId: flow.workOrder().id })
  const [move] = flow.workOrder().info.partsMoves
  t.is(move.fromStatus, 'in_operation')
  t.is(move.toStatus, 'faulty')
})

test('hbm wo: a part that is neither a container model nor seated is refused', async (t) => {
  const standard = part('hashboard', 'hb-9', { subType: 'M63S', serialNum: 'HB-SN-9', parentDeviceModel: 'wm' })
  const lookalike = part('psu', 'ps-9', { subType: 'A3197', serialNum: 'PS-SN-9' })
  const flow = buildHbmCtx({ things: [standard, lookalike] })
  await rejects(t, woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: body(standard) }), 'ERR_WO_HBM_PART_REQUIRED')
  await rejects(t, woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: body(lookalike) }), 'ERR_WO_HBM_PART_REQUIRED')
  t.is(flow.pushed.length, 0)
})

test('hbm wo: a miner is refused, as a device type and as the resolved device', async (t) => {
  const miner = { id: 'm-1', code: 'WM-1', type: 'miner-wm-m63spp', rack: 'miner-rack-1', info: { serialNum: 'M-SN-1', location: TANK } }
  const flow = buildHbmCtx({ things: [miner] })
  const asMiner = { type: 5, deviceType: 'miner', deviceModel: 'M63S', deviceIdentifier: 'M-SN-1', issue: 'x' }
  await rejects(t, woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: asMiner }), 'ERR_INVALID_DEVICE_TYPE')
  await rejects(t, woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: { ...asMiner, deviceType: 'hashboard' } }), 'ERR_WO_HBM_PART_REQUIRED')
  await rejects(t, woHandlers.createWorkOrdersBatch(flow.ctx, { ...userMeta(), body: { type: 5, issue: 'x', devices: [{ deviceType: 'miner', deviceModel: 'M63S', deviceIdentifier: 'M-SN-1' }] } }), 'ERR_INVALID_DEVICE_TYPE')
  t.is(flow.pushed.length, 0)
})

test('hbm wo: the device type must match the part that was found', async (t) => {
  const thing = seatedHb()
  const flow = buildHbmCtx({ things: [thing] })
  await rejects(t, woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: body(thing, { deviceType: 'psu' }) }), 'ERR_INVALID_DEVICE_TYPE')
  t.is(flow.pushed.length, 0)
})

test('hbm wo: an unknown part is refused', async (t) => {
  const flow = buildHbmCtx()
  await rejects(t, woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: { type: 5, deviceType: 'psu', deviceModel: 'PS273A', deviceIdentifier: 'nope', issue: 'x' } }), 'ERR_PART_NOT_FOUND')
})

test('hbm wo: a site without the hbm block cannot open one', async (t) => {
  const thing = seatedHb()
  const flow = buildHbmCtx({ things: [thing], hbm: null })
  await rejects(t, woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: body(thing) }), 'ERR_WO_HBM_PART_REQUIRED')
})

test('hbm wo: the batch route opens one for a single part and refuses more', async (t) => {
  const a = seatedHb()
  const b = spareHb()
  const flow = buildHbmCtx({ things: [a, b] })
  const device = (thing) => ({ deviceType: 'hashboard', deviceModel: thing.info.subType, deviceIdentifier: thing.info.serialNum })

  await rejects(t, woHandlers.createWorkOrdersBatch(flow.ctx, { ...userMeta(), body: { type: 5, issue: 'x', devices: [device(a), device(b)] } }), 'ERR_WO_HBM_SINGLE_PART_ONLY')
  t.is(flow.pushed.length, 0)

  await woHandlers.createWorkOrdersBatch(flow.ctx, { ...userMeta(), body: { type: 5, issue: 'no hash', devices: [device(a)] } })
  const wo = flow.workOrder()
  t.is(wo.info.type, 5)
  t.is(wo.info.devicePos, '1_75')
  t.is(wo.info.partsMoves[0].role, 'diagnosis')
  t.is(wo.info.partsMoves[0].partId, 'hb-1')
})

test('hbm wo: the batch route applies the same part checks', async (t) => {
  const standard = part('hashboard', 'hb-9', { subType: 'M63S', serialNum: 'HB-SN-9', parentDeviceModel: 'wm' })
  const flow = buildHbmCtx({ things: [standard] })
  await rejects(t, woHandlers.createWorkOrdersBatch(flow.ctx, { ...userMeta(), body: { type: 5, issue: 'x', devices: [{ deviceType: 'hashboard', deviceModel: 'M63S', deviceIdentifier: 'HB-SN-9' }] } }), 'ERR_WO_HBM_PART_REQUIRED')
  await rejects(t, woHandlers.createWorkOrdersBatch(flow.ctx, { ...userMeta(), body: { type: 5, issue: 'x', devices: [{ deviceType: 'psu', deviceModel: 'M63S', deviceIdentifier: 'nope' }] } }), 'ERR_PART_NOT_FOUND')
  t.is(flow.pushed.length, 0)
})

test('hbm wo: the linked work order count of the part goes up', async (t) => {
  const thing = seatedHb()
  const things = [thing]
  const flow = buildHbmCtx({ things })
  const count = async () => (await spHandlers.listSpareParts(flow.ctx, { query: {} })).data.find(p => p.id === 'hb-1').linkedWoCount

  t.is(await count(), 0)
  await woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: body(thing) })
  const wo = flow.workOrder()
  things.push({ id: wo.id, type: 'inventory-work_order', info: wo.info })
  t.is(await count(), 1)
})

test('hbm wo: the other repair types are not held to the container rules', async (t) => {
  const standard = part('hashboard', 'hb-9', { subType: 'M63S', serialNum: 'HB-SN-9', parentDeviceModel: 'wm' })
  const flow = buildHbmCtx({ things: [standard] })
  await woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: { type: 4, deviceType: 'hashboard', deviceModel: 'M63S', deviceIdentifier: 'HB-SN-9', issue: 'x' } })
  const wo = flow.workOrder()
  t.is(wo.info.type, 4)
  t.absent('devicePos' in wo.info)
  t.absent(flow.calls.some(c => c.method === 'getWrkConf'))
})
