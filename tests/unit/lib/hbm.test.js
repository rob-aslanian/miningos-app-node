'use strict'

const test = require('brittle')
const hbmLib = require('../../../workers/lib/server/lib/hbm')
const { HBM_BLOCK, part, buildHbmCtx, rejects } = require('../helpers/hbm')

const thrown = (fn) => {
  try {
    fn()
  } catch (err) {
    return err
  }
  return null
}

test('hbm lib: getHbmConfig reads the block from the part racks and caches it', async (t) => {
  const flow = buildHbmCtx()
  const hbm = await hbmLib.getHbmConfig(flow.ctx)
  t.is(hbm.location, 'acme.container')
  t.alike(hbm.tanks.map(tank => tank.number), [1, 2])
  t.alike(hbm.brands, { av: 'canaan', wm: 'whatsminer' })
  await hbmLib.getHbmConfig(flow.ctx)
  const confCalls = flow.calls.filter(c => c.method === 'getWrkConf')
  t.is(confCalls.length, 1)
  t.is(confCalls[0].params.type, 'inventory-miner_part')
})

test('hbm lib: getHbmConfig is null when no rack has the block, and when the lookup fails', async (t) => {
  t.is(await hbmLib.getHbmConfig(buildHbmCtx({ hbm: null }).ctx), null)
  t.is(await hbmLib.getHbmConfig(buildHbmCtx({ hbm: { location: 'acme.container', tanks: [] } }).ctx), null)

  const flow = buildHbmCtx({ confReply: () => { throw new Error('ERR_ORK_DOWN') } })
  t.is(await hbmLib.getHbmConfig(flow.ctx), null)
})

test('hbm lib: getHbmConfig keeps the last layout while no rack answers', async (t) => {
  let reply = () => [{ hbm: HBM_BLOCK }]
  const flow = buildHbmCtx({ confReply: () => reply() })
  t.is((await hbmLib.getHbmConfig(flow.ctx)).location, 'acme.container')

  flow.ctx._hbmConfig.ts = 0
  reply = () => []
  t.is((await hbmLib.getHbmConfig(flow.ctx)).location, 'acme.container', 'racks down: the layout stays')

  reply = () => { throw new Error('ERR_ORK_DOWN') }
  t.is((await hbmLib.getHbmConfig(flow.ctx)).location, 'acme.container', 'ork down: the layout stays')

  reply = () => [{}]
  t.is(await hbmLib.getHbmConfig(flow.ctx), null, 'a rack answering without the block turns the rules off')
})

test('hbm lib: isSeated needs a real seat in the container', async (t) => {
  const hbm = await hbmLib.getHbmConfig(buildHbmCtx().ctx)
  t.ok(hbmLib.isSeated(hbm, part('psu', 'a', { location: 'acme.container', pos: '1_1' })))
  t.absent(hbmLib.isSeated(hbm, part('psu', 'a', { location: 'acme.container', pos: 'shelf-7' })))
  t.absent(hbmLib.isSeated(hbm, part('psu', 'a', { location: 'acme.container', pos: '1_999' })))
  t.absent(hbmLib.isSeated(hbm, part('psu', 'a', { location: 'acme.container' })))
  t.absent(hbmLib.isSeated(hbm, part('psu', 'a', { location: 'site.lab', pos: '1_1' })))
  t.absent(hbmLib.isSeated(null, part('psu', 'a', { location: 'acme.container', pos: '1_1' })))
})

test('hbm lib: an occupancy check that cannot read every ork is refused, not waved through', async (t) => {
  const flow = buildHbmCtx()
  const hbm = await hbmLib.getHbmConfig(flow.ctx)
  flow.ctx.dataProxy.requestData = async () => [[], { error: 'ERR_ORK_TIMEOUT' }]
  await rejects(t, hbmLib.assertPlacementsFree(flow.ctx, hbm, [{ part: part('psu', 'a'), pos: '1_1' }]), 'ERR_TANK_OCCUPANCY_UNAVAILABLE', 503)
})

test('hbm lib: getHbmConfig finds the block among racks that answer without it', async (t) => {
  const flow = buildHbmCtx({ confReply: () => [{}, null, { hbm: HBM_BLOCK }] })
  t.is((await hbmLib.getHbmConfig(flow.ctx)).location, 'acme.container')
})

test('hbm lib: partKind reads the part type from the thing type', (t) => {
  t.is(hbmLib.partKind(part('psu', 'a')), 'psu')
  t.is(hbmLib.partKind(part('hashboard', 'a')), 'hashboard')
  t.is(hbmLib.partKind(part('controller', 'a')), 'controller')
  t.is(hbmLib.partKind({ type: 'miner-wm-m63spp' }), null)
  t.is(hbmLib.partKind({ type: 'inventory-work_order' }), null)
  t.is(hbmLib.partKind({ type: 'inventory-container_part-drycooler' }), null)
  t.is(hbmLib.partKind(undefined), null)
})

test('hbm lib: isHbmPart covers container models anywhere and anything in the container', async (t) => {
  const hbm = await hbmLib.getHbmConfig(buildHbmCtx().ctx)
  t.ok(hbmLib.isHbmPart(hbm, part('hashboard', 'a', { subType: 'A3197' })))
  t.ok(hbmLib.isHbmPart(hbm, part('hashboard', 'a', { subType: 'm66s' })))
  t.ok(hbmLib.isHbmPart(hbm, part('psu', 'a', { subType: 'PS273A' })))
  t.ok(hbmLib.isHbmPart(hbm, part('hashboard', 'a', { subType: 'M63S', location: 'acme.container', pos: '2_1' })))
  t.absent(hbmLib.isHbmPart(hbm, part('hashboard', 'a', { subType: 'M63S' })))
  t.absent(hbmLib.isHbmPart(hbm, part('psu', 'a', { subType: 'A3197' })))
  t.absent(hbmLib.isHbmPart(hbm, { type: 'miner-wm-m63spp', info: { location: 'acme.container' } }))
  t.absent(hbmLib.isHbmPart(null, part('hashboard', 'a', { subType: 'A3197' })))
})

test('hbm lib: assertSeatFits mirrors the rack seat rules', async (t) => {
  const hbm = await hbmLib.getHbmConfig(buildHbmCtx().ctx)
  const canaan = part('hashboard', 'a', { parentDeviceModel: 'av' })
  const whatsminer = part('controller', 'b', { parentDeviceModel: 'WM' })

  t.is(thrown(() => hbmLib.assertSeatFits(hbm, canaan, '1_75')), null)
  t.is(thrown(() => hbmLib.assertSeatFits(hbm, whatsminer, '2_150')), null)
  t.is(thrown(() => hbmLib.assertSeatFits(hbm, part('psu', 'c', { parentDeviceModel: 'hbm' }), '1_1')), null)
  t.is(thrown(() => hbmLib.assertSeatFits(hbm, part('psu', 'c'), '2_1')), null)

  for (const pos of ['1-75', '01_75', '1_0', '3_1', '1_151', '', null, 175]) {
    t.is(thrown(() => hbmLib.assertSeatFits(hbm, canaan, pos)).message, 'ERR_PART_POS_INVALID')
  }
  t.is(thrown(() => hbmLib.assertSeatFits(hbm, canaan, '2_1')).message, 'ERR_PART_TANK_VENDOR_MISMATCH')
  t.is(thrown(() => hbmLib.assertSeatFits(hbm, whatsminer, '1_1')).message, 'ERR_PART_TANK_VENDOR_MISMATCH')
  t.is(thrown(() => hbmLib.assertSeatFits(hbm, part('hashboard', 'd'), '1_1')).message, 'ERR_PART_TANK_VENDOR_MISMATCH')
  t.is(thrown(() => hbmLib.assertSeatFits(hbm, part('hashboard', 'd', { parentDeviceModel: 'miner-wm-m63spp' }), '2_1')).message, 'ERR_PART_TANK_VENDOR_MISMATCH')
  t.is(thrown(() => hbmLib.assertSeatFits(hbm, { type: 'miner-wm', info: {} }, '1_1')).message, 'ERR_PART_POS_NOT_ALLOWED')
  t.is(thrown(() => hbmLib.assertSeatFits(hbm, canaan, '2_1')).statusCode, 400)
})

test('hbm lib: assertPlacementsFree refuses a held seat and a seat asked for twice', async (t) => {
  const holder = part('hashboard', 'held', { parentDeviceModel: 'av', location: 'acme.container', pos: '1_5' })
  const flow = buildHbmCtx({ things: [holder] })
  const hbm = await hbmLib.getHbmConfig(flow.ctx)
  const a = part('hashboard', 'a', { parentDeviceModel: 'av' })
  const b = part('hashboard', 'b', { parentDeviceModel: 'av' })
  const psu = part('psu', 'p', { parentDeviceModel: 'hbm' })

  await hbmLib.assertPlacementsFree(flow.ctx, hbm, [{ part: a, pos: '1_6' }, { part: b, pos: '1_7' }, { part: psu, pos: '1_5' }])
  await hbmLib.assertPlacementsFree(flow.ctx, hbm, [{ part: holder, pos: '1_5' }])
  t.pass('free seats, another part type on the same seat, and a part keeping its own seat all pass')

  await rejects(t, hbmLib.assertPlacementsFree(flow.ctx, hbm, [{ part: a, pos: '1_5' }]), 'ERR_PART_POS_OCCUPIED')
  await rejects(t, hbmLib.assertPlacementsFree(flow.ctx, hbm, [{ part: a, pos: '1_6' }, { part: b, pos: '1_6' }]), 'ERR_WO_TANK_POSITION_DUPLICATE')
  await rejects(t, hbmLib.assertPlacementsFree(flow.ctx, hbm, [{ part: a, pos: '1_6' }, { part: b, pos: '2_6' }]), 'ERR_PART_TANK_VENDOR_MISMATCH')
})

test('hbm lib: resolveTankMove describes entering, leaving and moving inside the container', async (t) => {
  const hbm = await hbmLib.getHbmConfig(buildHbmCtx().ctx)
  const spare = part('hashboard', 'a', { parentDeviceModel: 'av' })
  const seated = part('hashboard', 'b', { parentDeviceModel: 'av', location: 'acme.container', pos: '1_5', status: 'in_operation' })

  t.alike(hbmLib.resolveTankMove(hbm, spare, 'acme.container', '1_6'), { entersTank: true, fromPos: null, toPos: '1_6', status: 'in_operation', info: { pos: '1_6' } })
  t.is(hbmLib.resolveTankMove(hbm, spare, 'acme.container', '1_6', 'faulty').status, 'faulty')
  t.alike(hbmLib.resolveTankMove(hbm, seated, 'acme.container', '1_9'), { entersTank: true, fromPos: '1_5', toPos: '1_9', status: null, info: { pos: '1_9' } })
  t.alike(hbmLib.resolveTankMove(hbm, seated, 'site.lab'), { entersTank: false, fromPos: '1_5', toPos: null, status: 'faulty', info: { pos: null } })
  t.is(hbmLib.resolveTankMove(hbm, seated, 'site.lab', undefined, 'ok_repaired').status, 'ok_repaired')

  t.is(hbmLib.resolveTankMove(hbm, spare, 'site.lab'), null)
  t.is(hbmLib.resolveTankMove(hbm, spare, null), null)
  t.is(hbmLib.resolveTankMove(null, spare, 'acme.container', '1_6'), null)
  t.is(hbmLib.resolveTankMove(hbm, { type: 'miner-wm', info: {} }, 'site.lab'), null)

  t.is(thrown(() => hbmLib.resolveTankMove(hbm, spare, 'acme.container')).message, 'ERR_WO_TANK_PLACEMENT_REQUIRED')
  t.is(thrown(() => hbmLib.resolveTankMove(hbm, spare, 'acme.container', '')).message, 'ERR_WO_TANK_PLACEMENT_REQUIRED')
  t.is(thrown(() => hbmLib.resolveTankMove(hbm, { type: 'miner-wm', info: {} }, 'acme.container', '1_1')).message, 'ERR_WO_TANK_MINER_NOT_ALLOWED')

  const attached = part('hashboard', 'c', { parentDeviceModel: 'av', parentDeviceId: 'm-1', parentDeviceCode: 'WM-1' })
  t.is(thrown(() => hbmLib.resolveTankMove(hbm, attached, 'acme.container', '1_6')).message, 'ERR_WO_TANK_ATTACHED_PART_NOT_ALLOWED')
  t.is(hbmLib.resolveTankMove(hbm, attached, 'site.lab'), null, 'an attached part still follows its miner elsewhere')
})
