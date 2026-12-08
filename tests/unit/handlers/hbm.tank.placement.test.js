'use strict'

const test = require('brittle')
const woHandlers = require('../../../workers/lib/server/handlers/work.orders.handlers')
const spHandlers = require('../../../workers/lib/server/handlers/spare.parts.handlers')
const { WO_RACK, RACKS, userMeta, part, buildHbmCtx, rejects } = require('../helpers/hbm')

const TANK = 'acme.container'

const moveBody = (thing, info) => ({
  type: 2,
  deviceType: thing.type.startsWith('miner') ? 'miner' : thing.type.split('-').pop(),
  deviceModel: thing.code,
  deviceIdentifier: thing.id,
  info
})

const batchBody = (devices, info) => ({
  type: 2,
  devices: devices.map(([thing, pos]) => ({
    deviceType: thing.type.startsWith('miner') ? 'miner' : thing.type.split('-').pop(),
    deviceModel: thing.code,
    deviceIdentifier: thing.id,
    ...(pos ? { pos } : {})
  })),
  info
})

const registerBody = (kind, info) => ({
  rackId: RACKS[kind],
  info: { deviceType: kind, deviceModel: 'A3197', subType: 'A3197', serialNum: 'SN-1', parentDeviceModel: 'av', ...info }
})

test('tank move: a spare moves into a free seat, becomes in operation and leaves a seat trail', async (t) => {
  const spare = part('hashboard', 'hb-1', { parentDeviceModel: 'av' })
  const flow = buildHbmCtx({ things: [spare] })
  await woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: moveBody(spare, { location: TANK, pos: '1_75' }) })

  const [update] = flow.updates()
  t.is(update.rackId, RACKS.hashboard)
  t.is(update.info.location, TANK)
  t.is(update.info.pos, '1_75')
  t.is(update.info.status, 'in_operation')
  t.ok(update.info.workOrderId)

  const wo = flow.workOrder()
  t.is(wo.id, update.info.workOrderId)
  t.absent('pos' in wo.info, 'the work order itself is never tagged onto the seat')
  const [move] = wo.info.partsMoves
  t.is(move.role, 'move')
  t.is(move.fromLocation, 'site.warehouse')
  t.is(move.toLocation, TANK)
  t.is(move.fromPos, null)
  t.is(move.toPos, '1_75')
  t.is(move.fromStatus, 'ok_brand_new')
  t.is(move.toStatus, 'in_operation')
})

test('tank move: the status sent with the work order wins on entry and on exit', async (t) => {
  const spare = part('hashboard', 'hb-1', { parentDeviceModel: 'av' })
  const seated = part('hashboard', 'hb-2', { parentDeviceModel: 'av', location: TANK, pos: '1_2', status: 'in_operation' })
  const flow = buildHbmCtx({ things: [spare, seated] })

  await woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: moveBody(spare, { location: TANK, pos: '1_75', deviceStatus: 'faulty' }) })
  await woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: moveBody(seated, { location: 'site.warehouse', deviceStatus: 'ok_repaired' }) })
  const [inUpdate, outUpdate] = flow.updates()
  t.is(inUpdate.info.status, 'faulty')
  t.is(outUpdate.info.status, 'ok_repaired')
})

test('tank move: a part leaving the container gives up its seat and turns faulty', async (t) => {
  const seated = part('controller', 'cb-1', { parentDeviceModel: 'wm', location: TANK, pos: '2_10', status: 'in_operation' })
  const flow = buildHbmCtx({ things: [seated] })
  await woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: moveBody(seated, { location: 'site.lab' }) })

  const [update] = flow.updates()
  t.is(update.info.location, 'site.lab')
  t.is(update.info.pos, null)
  t.is(update.info.status, 'faulty')
  const [move] = flow.workOrder().info.partsMoves
  t.is(move.fromPos, '2_10')
  t.is(move.toPos, null)
  t.is(move.toStatus, 'faulty')
})

test('tank move: a part moves to another seat inside the container and keeps its status', async (t) => {
  const seated = part('psu', 'ps-1', { parentDeviceModel: 'hbm', location: TANK, pos: '1_1', status: 'in_operation' })
  const flow = buildHbmCtx({ things: [seated] })
  await woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: moveBody(seated, { location: TANK, pos: '2_7' }) })

  const [update] = flow.updates()
  t.is(update.info.pos, '2_7')
  t.absent('status' in update.info)
  const [move] = flow.workOrder().info.partsMoves
  t.is(move.fromPos, '1_1')
  t.is(move.toPos, '2_7')
  t.is(move.toStatus, null)
})

test('tank move: a move into the container without a seat is refused before any write', async (t) => {
  const spare = part('hashboard', 'hb-1', { parentDeviceModel: 'av' })
  const flow = buildHbmCtx({ things: [spare] })
  await rejects(t, woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: moveBody(spare, { location: TANK }) }), 'ERR_WO_TANK_PLACEMENT_REQUIRED')
  await rejects(t, woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: moveBody(spare, { location: TANK, pos: '' }) }), 'ERR_WO_TANK_PLACEMENT_REQUIRED')
  t.is(flow.pushed.length, 0)
})

test('tank move: a bad seat, a wrong tank and a held seat are each refused before any write', async (t) => {
  const spare = part('hashboard', 'hb-1', { parentDeviceModel: 'av' })
  const holder = part('hashboard', 'hb-2', { parentDeviceModel: 'av', location: TANK, pos: '1_5' })
  const flow = buildHbmCtx({ things: [spare, holder] })
  const attempt = (pos) => woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: moveBody(spare, { location: TANK, pos }) })

  await rejects(t, attempt('1_151'), 'ERR_PART_POS_INVALID')
  await rejects(t, attempt('01_5'), 'ERR_PART_POS_INVALID')
  await rejects(t, attempt('2_5'), 'ERR_PART_TANK_VENDOR_MISMATCH')
  await rejects(t, attempt('1_5'), 'ERR_PART_POS_OCCUPIED')
  t.is(flow.pushed.length, 0)
})

test('tank move: a miner is never moved into the container', async (t) => {
  const miner = { id: 'm-1', code: 'WM-1', type: 'miner-wm-m63spp', rack: 'miner-rack-1', info: { location: 'site.warehouse' } }
  const flow = buildHbmCtx({ things: [miner] })
  await rejects(t, woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: moveBody(miner, { location: TANK }) }), 'ERR_WO_TANK_MINER_NOT_ALLOWED')
  await rejects(t, woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: moveBody(miner, { location: TANK, pos: '1_1' }) }), 'ERR_WO_TANK_MINER_NOT_ALLOWED')
  await rejects(t, woHandlers.createWorkOrdersBatch(flow.ctx, { ...userMeta(), body: batchBody([[miner]], { location: TANK }) }), 'ERR_WO_TANK_MINER_NOT_ALLOWED')
  t.is(flow.pushed.length, 0)

  await woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: moveBody(miner, { location: 'site.lab' }) })
  t.is(flow.updates()[0].info.location, 'site.lab', 'miners still move everywhere else')
})

test('tank move: a part still attached to a miner is not seated', async (t) => {
  const attached = part('hashboard', 'hb-1', { parentDeviceModel: 'av', parentDeviceId: 'm-1', parentDeviceCode: 'WM-1' })
  const flow = buildHbmCtx({ things: [attached] })
  await rejects(t, woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: moveBody(attached, { location: TANK, pos: '1_75' }) }), 'ERR_WO_TANK_ATTACHED_PART_NOT_ALLOWED')
  await rejects(t, woHandlers.createWorkOrdersBatch(flow.ctx, { ...userMeta(), body: batchBody([[attached, '1_75']], { location: TANK }) }), 'ERR_WO_TANK_ATTACHED_PART_NOT_ALLOWED')
  await rejects(t, spHandlers.registerSparePart(flow.ctx, { ...userMeta(), body: registerBody('hashboard', { location: TANK, pos: '1_75', parentDeviceId: 'm-1', parentDeviceCode: 'WM-1' }) }), 'ERR_WO_TANK_ATTACHED_PART_NOT_ALLOWED')
  t.is(flow.pushed.length, 0)
})

test('tank move: a register work order for a racked miner records no seat', async (t) => {
  const miner = { id: 'm-1', code: 'WM-1', type: 'miner-wm-m63spp', rack: 'miner-rack-1', info: { serialNum: 'M-1', location: 'miner.room', pos: '1-1_1', container: 'group-1' } }
  const flow = buildHbmCtx({ things: [miner] })
  await woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: { type: 1, deviceType: 'miner', deviceModel: 'M63S', deviceIdentifier: 'M-1' } })
  await spHandlers.registerSparePart(flow.ctx, { ...userMeta(), body: { rackId: 'miner-rack-1', info: { deviceType: 'miner', deviceModel: 'M63S', serialNum: 'M-2', location: 'miner.room', pos: '1-1_2', container: 'group-1' } } })
  const moves = flow.registered().filter(p => p.rackId === WO_RACK).map(p => p.info.partsMoves[0])
  t.is(moves.length, 2)
  for (const move of moves) {
    t.is(move.toLocation, 'miner.room')
    t.absent('toPos' in move)
  }
})

test('tank move: a rack refusal comes back as a 400 with the rack code and no work order', async (t) => {
  const spare = part('hashboard', 'hb-1', { parentDeviceModel: 'av' })
  const flow = buildHbmCtx({ things: [spare], callErrors: { 'hb-1': '[HRPC_ERR]=ERR_PART_POS_OCCUPIED' } })
  await rejects(t, woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: moveBody(spare, { location: TANK, pos: '1_75' }) }), 'ERR_PART_POS_OCCUPIED')
  t.absent(flow.workOrder())
})

test('tank move: a batch seats every part and records each seat', async (t) => {
  const a = part('hashboard', 'hb-1', { parentDeviceModel: 'av' })
  const b = part('hashboard', 'hb-2', { parentDeviceModel: 'av' })
  const flow = buildHbmCtx({ things: [a, b] })
  await woHandlers.createWorkOrdersBatch(flow.ctx, { ...userMeta(), body: batchBody([[a, '1_1'], [b, '1_2']], { location: TANK }) })

  t.alike(flow.updates().map(u => [u.id, u.info.pos, u.info.status]), [['hb-1', '1_1', 'in_operation'], ['hb-2', '1_2', 'in_operation']])
  t.alike(flow.workOrder().info.partsMoves.map(m => [m.partId, m.fromPos, m.toPos, m.toStatus]), [['hb-1', null, '1_1', 'in_operation'], ['hb-2', null, '1_2', 'in_operation']])
})

test('tank move: a batch is refused whole when any seat is bad, taken, missing or asked for twice', async (t) => {
  const a = part('hashboard', 'hb-1', { parentDeviceModel: 'av' })
  const b = part('hashboard', 'hb-2', { parentDeviceModel: 'av' })
  const wm = part('hashboard', 'hb-3', { parentDeviceModel: 'wm' })
  const holder = part('hashboard', 'hb-4', { parentDeviceModel: 'av', location: TANK, pos: '1_9' })
  const flow = buildHbmCtx({ things: [a, b, wm, holder] })
  const attempt = (devices) => woHandlers.createWorkOrdersBatch(flow.ctx, { ...userMeta(), body: batchBody(devices, { location: TANK }) })

  await rejects(t, attempt([[a, '1_1'], [b, '1_1']]), 'ERR_WO_TANK_POSITION_DUPLICATE')
  await rejects(t, attempt([[a, '1_1'], [b, '1_9']]), 'ERR_PART_POS_OCCUPIED')
  await rejects(t, attempt([[a, '1_1'], [wm, '1_2']]), 'ERR_PART_TANK_VENDOR_MISMATCH')
  await rejects(t, attempt([[a, '1_1'], [b, '1_999']]), 'ERR_PART_POS_INVALID')
  await rejects(t, attempt([[a, '1_1'], [b]]), 'ERR_WO_TANK_PLACEMENT_REQUIRED')
  t.is(flow.pushed.length, 0, 'no part was touched by any refused batch')
})

test('tank move: the same seat number is free for another part type in the same batch', async (t) => {
  const hb = part('hashboard', 'hb-1', { parentDeviceModel: 'av' })
  const psu = part('psu', 'ps-1', { parentDeviceModel: 'hbm' })
  const cb = part('controller', 'cb-1', { parentDeviceModel: 'av' })
  const flow = buildHbmCtx({ things: [hb, psu, cb] })
  await woHandlers.createWorkOrdersBatch(flow.ctx, { ...userMeta(), body: batchBody([[hb, '1_1'], [psu, '1_1'], [cb, '1_1']], { location: TANK }) })
  t.is(flow.updates().length, 3)
})

test('tank move: a batch leaving the container clears every seat', async (t) => {
  const a = part('hashboard', 'hb-1', { parentDeviceModel: 'av', location: TANK, pos: '1_1', status: 'in_operation' })
  const b = part('hashboard', 'hb-2', { parentDeviceModel: 'av', location: TANK, pos: '1_2', status: 'in_operation' })
  const flow = buildHbmCtx({ things: [a, b] })
  await woHandlers.createWorkOrdersBatch(flow.ctx, { ...userMeta(), body: batchBody([[a], [b]], { location: 'site.warehouse' }) })
  t.alike(flow.updates().map(u => [u.info.pos, u.info.status]), [[null, 'faulty'], [null, 'faulty']])
  t.alike(flow.workOrder().info.partsMoves.map(m => [m.fromPos, m.toPos]), [['1_1', null], ['1_2', null]])
})

test('tank move: a miner batch is checked for sockets before the first miner is written', async (t) => {
  const m1 = { id: 'm-1', code: 'WM-1', type: 'miner-wm-m63spp', rack: 'miner-rack-1', info: { location: 'site.warehouse' } }
  const m2 = { id: 'm-2', code: 'WM-2', type: 'miner-wm-m63spp', rack: 'miner-rack-1', info: { location: 'site.warehouse' } }
  const flow = buildHbmCtx({ things: [m1, m2] })
  const body = batchBody([[m1, '1-1_1'], [m2]], { location: 'miner.room' })
  body.devices[0].container = 'group-1'
  await rejects(t, woHandlers.createWorkOrdersBatch(flow.ctx, { ...userMeta(), body }), 'ERR_WO_MINER_ROOM_PLACEMENT_REQUIRED')
  t.is(flow.pushed.length, 0)
})

test('tank move: without the hbm block moves behave as before', async (t) => {
  const spare = part('hashboard', 'hb-1', { parentDeviceModel: 'av' })
  const miner = { id: 'm-1', code: 'WM-1', type: 'miner-wm-m63spp', rack: 'miner-rack-1', info: { location: 'site.warehouse' } }
  const flow = buildHbmCtx({ things: [spare, miner], hbm: null })
  await woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: moveBody(spare, { location: TANK }) })
  await woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: moveBody(miner, { location: TANK }) })

  const [partUpdate, minerUpdate] = flow.updates()
  t.alike(partUpdate.info, { location: TANK, workOrderId: partUpdate.info.workOrderId })
  t.is(minerUpdate.info.location, TANK)
  const move = flow.registered()[0].info.partsMoves[0]
  t.absent('fromPos' in move)
  t.absent('toPos' in move)
})

test('tank move: moves that never touch the container are unchanged on an HBM site', async (t) => {
  const spare = part('psu', 'ps-1', { parentDeviceModel: 'wm' })
  const flow = buildHbmCtx({ things: [spare] })
  await woHandlers.createWorkOrder(flow.ctx, { ...userMeta(), body: moveBody(spare, { location: 'site.lab' }) })
  const [update] = flow.updates()
  t.alike(update.info, { location: 'site.lab', workOrderId: update.info.workOrderId })
  const move = flow.workOrder().info.partsMoves[0]
  t.absent('fromPos' in move)
  t.is(move.toStatus, null)
})

test('tank register: a part registers straight into a free seat and the register move records it', async (t) => {
  const flow = buildHbmCtx()
  const res = await spHandlers.registerSparePart(flow.ctx, { ...userMeta(), body: registerBody('hashboard', { location: TANK, pos: '1_75' }) })
  t.alike(res.errors, [])

  const partPush = flow.registered().find(p => p.rackId === RACKS.hashboard)
  t.is(partPush.info.location, TANK)
  t.is(partPush.info.pos, '1_75')
  const [move] = flow.workOrder().info.partsMoves
  t.is(move.toLocation, TANK)
  t.is(move.toPos, '1_75')
  t.is(move.fromLocation, null)
})

test('tank register: the register move records the real location of a spare', async (t) => {
  const flow = buildHbmCtx()
  await spHandlers.registerSparePart(flow.ctx, { ...userMeta(), body: registerBody('hashboard', { location: 'site.lab' }) })
  await spHandlers.registerSparePart(flow.ctx, { ...userMeta(), body: registerBody('hashboard', {}) })
  const moves = flow.registered().filter(p => p.rackId === WO_RACK).map(p => p.info.partsMoves[0])
  t.is(moves[0].toLocation, 'site.lab')
  t.is(moves[1].toLocation, 'site.warehouse')
  t.absent('toPos' in moves[0])
})

test('tank register: a bad, missing, misplaced or taken seat is refused before anything is written', async (t) => {
  const holder = part('hashboard', 'hb-9', { parentDeviceModel: 'av', location: TANK, pos: '1_9' })
  const flow = buildHbmCtx({ things: [holder] })
  const attempt = (kind, info) => spHandlers.registerSparePart(flow.ctx, { ...userMeta(), body: registerBody(kind, info) })

  await rejects(t, attempt('hashboard', { location: TANK }), 'ERR_WO_TANK_PLACEMENT_REQUIRED')
  await rejects(t, attempt('hashboard', { location: TANK, pos: '1_0' }), 'ERR_PART_POS_INVALID')
  await rejects(t, attempt('hashboard', { location: TANK, pos: '2_1' }), 'ERR_PART_TANK_VENDOR_MISMATCH')
  await rejects(t, attempt('hashboard', { location: TANK, pos: '1_9' }), 'ERR_PART_POS_OCCUPIED')
  await rejects(t, attempt('hashboard', { location: 'site.lab', pos: '1_1' }), 'ERR_PART_POS_NOT_ALLOWED')
  await rejects(t, attempt('hashboard', { pos: '1_1' }), 'ERR_PART_POS_NOT_ALLOWED')
  await rejects(t, attempt('miner', { location: TANK }), 'ERR_WO_TANK_MINER_NOT_ALLOWED')
  t.is(flow.pushed.length, 0)
})

test('tank register: a miner still registers with its socket outside the container', async (t) => {
  const flow = buildHbmCtx()
  const res = await spHandlers.registerSparePart(flow.ctx, {
    ...userMeta(),
    body: { rackId: 'miner-rack-1', info: { deviceType: 'miner', deviceModel: 'miner-wm-m63spp', serialNum: 'M-1', location: 'miner.room', pos: '1-1_1', container: 'group-1' } }
  })
  t.alike(res.errors, [])
  t.is(flow.registered().length, 2)
})

test('tank register: a control board registers by MAC address alone', async (t) => {
  const flow = buildHbmCtx()
  const body = { rackId: RACKS.controller, info: { deviceType: 'controller', deviceModel: 'CB6V2', subType: 'CB6V2', macAddress: '00:1a:2b:3c:4d:5e', parentDeviceModel: 'wm', location: TANK, pos: '2_3' } }
  await spHandlers.registerSparePart(flow.ctx, { ...userMeta(), body })
  t.is(flow.workOrder().info.deviceIdentifier, '00:1a:2b:3c:4d:5e')

  const noId = { rackId: RACKS.controller, info: { deviceType: 'controller', deviceModel: 'CB6V2' } }
  await rejects(t, spHandlers.registerSparePart(flow.ctx, { ...userMeta(), body: noId }), 'ERR_SERIAL_NUM_REQUIRED')
  const hbByMac = { rackId: RACKS.hashboard, info: { deviceType: 'hashboard', deviceModel: 'A3197', macAddress: '00:1a:2b:3c:4d:5e' } }
  await rejects(t, spHandlers.registerSparePart(flow.ctx, { ...userMeta(), body: hbByMac }), 'ERR_SERIAL_NUM_REQUIRED')
})

const batchPart = (serialNum, extra = {}) => ({ deviceType: 'hashboard', deviceModel: 'A3197', subType: 'A3197', serialNum, parentDeviceModel: 'av', ...extra })

test('tank register: a batch registers seated parts and spares together', async (t) => {
  const flow = buildHbmCtx()
  const res = await spHandlers.registerSparePartsBatch(flow.ctx, {
    ...userMeta(),
    body: { rackId: RACKS.hashboard, parts: [batchPart('S1', { location: TANK, pos: '1_1' }), batchPart('S2', { location: TANK, pos: '1_2' }), batchPart('S3')] }
  })
  t.alike(res.errors, [])
  t.alike(flow.workOrder().info.partsMoves.map(m => [m.toLocation, m.toPos]), [[TANK, '1_1'], [TANK, '1_2'], ['site.warehouse', undefined]])
})

test('tank register: a batch is refused whole on a duplicate or taken seat', async (t) => {
  const holder = part('hashboard', 'hb-9', { parentDeviceModel: 'av', location: TANK, pos: '1_9' })
  const flow = buildHbmCtx({ things: [holder] })
  const attempt = (parts) => spHandlers.registerSparePartsBatch(flow.ctx, { ...userMeta(), body: { rackId: RACKS.hashboard, parts } })

  await rejects(t, attempt([batchPart('S1', { location: TANK, pos: '1_1' }), batchPart('S2', { location: TANK, pos: '1_1' })]), 'ERR_WO_TANK_POSITION_DUPLICATE')
  await rejects(t, attempt([batchPart('S1', { location: TANK, pos: '1_1' }), batchPart('S2', { location: TANK, pos: '1_9' })]), 'ERR_PART_POS_OCCUPIED')
  await rejects(t, attempt([batchPart('S1'), batchPart('S2', { location: TANK })]), 'ERR_WO_TANK_PLACEMENT_REQUIRED')
  t.is(flow.pushed.length, 0)
})

test('tank register: without the hbm block registration behaves as before', async (t) => {
  const flow = buildHbmCtx({ hbm: null })
  const res = await spHandlers.registerSparePart(flow.ctx, { ...userMeta(), body: registerBody('hashboard', { location: TANK }) })
  t.alike(res.errors, [])
  t.is(flow.registered().length, 2)
})
