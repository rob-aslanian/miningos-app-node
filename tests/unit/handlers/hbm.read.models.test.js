'use strict'

const test = require('brittle')
const Ajv = require('ajv')
const handlers = require('../../../workers/lib/server/handlers/spare.parts.handlers')
const schemas = require('../../../workers/lib/server/schemas/spare.parts.schemas')
const { part, buildHbmCtx, rejects } = require('../helpers/hbm')

const TANK = 'acme.container'
const miner = { id: 'm-1', code: 'WM-1', type: 'miner-wm-m63spp', tags: ['t-miner'], info: { location: 'site.warehouse' } }
const workOrder = { id: 'wo-1', code: 'IVI-2-0001', type: 'inventory-work_order', tags: ['t-inventory'], info: { location: TANK, partsMoves: [] } }

const inventory = () => [
  part('hashboard', 'hb-hbm-spare', { subType: 'A3197', parentDeviceModel: 'av' }),
  part('hashboard', 'hb-hbm-seated', { subType: 'M66S', parentDeviceModel: 'wm', location: TANK, pos: '2_1', status: 'in_operation' }),
  part('hashboard', 'hb-std-seated', { subType: 'M63S', parentDeviceModel: 'wm', location: TANK, pos: '2_2', status: 'in_operation' }),
  part('hashboard', 'hb-std-spare', { subType: 'M63S', parentDeviceModel: 'wm' }),
  part('controller', 'cb-hbm-spare', { subType: 'cb6v2', parentDeviceModel: 'wm' }),
  part('controller', 'cb-std-spare', { subType: 'CB6_V5', parentDeviceModel: 'wm' }),
  part('psu', 'ps-hbm-seated', { subType: 'PS273A', parentDeviceModel: 'hbm', location: TANK, pos: '1_1', status: 'in_operation' }),
  part('psu', 'ps-std-spare', { subType: 'P556Z', parentDeviceModel: 'wm' }),
  part('psu', 'ps-lookalike', { subType: 'A3197', parentDeviceModel: 'wm' }),
  miner,
  workOrder
]

const list = async (flow, query = {}) => (await handlers.listSpareParts(flow.ctx, { query })).data.map(p => p.id).sort()

test('scope: hbm lists container models anywhere and anything seated', async (t) => {
  const flow = buildHbmCtx({ things: inventory() })
  t.alike(await list(flow, { scope: 'hbm' }), ['cb-hbm-spare', 'hb-hbm-seated', 'hb-hbm-spare', 'hb-std-seated', 'ps-hbm-seated'])
})

test('scope: standard lists the rest and no part is in both scopes', async (t) => {
  const flow = buildHbmCtx({ things: inventory() })
  const hbm = await list(flow, { scope: 'hbm' })
  const standard = await list(flow, { scope: 'standard' })
  const all = await list(flow)

  t.alike(standard, ['cb-std-spare', 'hb-std-spare', 'm-1', 'ps-lookalike', 'ps-std-spare'])
  t.is(hbm.filter(id => standard.includes(id)).length, 0)
  t.alike([...hbm, ...standard].sort(), all)
})

test('scope: a model only counts for its own part type', async (t) => {
  const flow = buildHbmCtx({ things: inventory() })
  t.absent((await list(flow, { scope: 'hbm' })).includes('ps-lookalike'))
})

test('scope: combines with the tab, search and shortcut filters', async (t) => {
  const flow = buildHbmCtx({ things: inventory() })
  const tab = JSON.stringify({ $and: [{ tags: { $in: ['t-inventory-miner_part-hashboard'] } }] })
  t.alike(await list(flow, { scope: 'hbm', query: tab }), ['hb-hbm-seated', 'hb-hbm-spare', 'hb-std-seated'])
  t.alike(await list(flow, { scope: 'standard', query: tab }), ['hb-std-spare'])
  t.alike(await list(flow, { scope: 'hbm', location: TANK }), ['hb-hbm-seated', 'hb-std-seated', 'ps-hbm-seated'])
  t.alike(await list(flow, { scope: 'hbm', q: 'hb-hbm' }), ['hb-hbm-seated', 'hb-hbm-spare'])
  t.alike(await list(flow, { scope: 'hbm', status: 'in_operation', q: 'PS' }), ['ps-hbm-seated'])
})

test('scope: the position comes back with each part and the count follows the scope', async (t) => {
  const flow = buildHbmCtx({ things: inventory() })
  const res = await handlers.listSpareParts(flow.ctx, { query: { scope: 'hbm' } })
  t.is(res.totalCount, 5)
  t.is(res.data.find(p => p.id === 'hb-hbm-seated').info.pos, '2_1')
  t.is(res.data.find(p => p.id === 'hb-hbm-spare').info.pos, undefined)
})

test('scope: without the hbm block there are no hbm parts and standard is everything', async (t) => {
  const flow = buildHbmCtx({ things: inventory(), hbm: null })
  t.alike(await list(flow, { scope: 'hbm' }), [])
  t.alike(await list(flow, { scope: 'standard' }), await list(flow))
})

test('scope: a list without scope sends the query it always sent', async (t) => {
  const flow = buildHbmCtx({ things: inventory() })
  await handlers.listSpareParts(flow.ctx, { query: { location: 'site.lab' } })
  t.absent(flow.calls.some(c => c.method === 'getWrkConf'))
  t.alike(flow.calls.find(c => c.method === 'listThings').params.query, { type: { $ne: 'inventory-work_order' }, 'info.location': 'site.lab' })
})

test('scope: the schema accepts only the two scopes', (t) => {
  const validate = new Ajv().compile(schemas.list.querystring)
  t.ok(validate({ scope: 'hbm' }))
  t.ok(validate({ scope: 'standard' }))
  t.ok(validate({}))
  t.absent(validate({ scope: 'all' }))
})

test('container view: every tank has one row per position with the seated parts', async (t) => {
  const flow = buildHbmCtx({ things: inventory() })
  const view = await handlers.getHbmContainerView(flow.ctx, { query: {} })

  t.is(view.location, TANK)
  t.alike(view.tanks.map(tank => [tank.number, tank.type, tank.positions, tank.seats.length]), [[1, 'canaan', 150, 150], [2, 'whatsminer', 150, 150]])
  t.alike(view.tanks[0].seats.map(s => s.position), Array.from({ length: 150 }, (_, i) => i + 1))

  const [tank1, tank2] = view.tanks
  t.alike(tank1.seats[0], {
    position: 1,
    pos: '1_1',
    psu: { id: 'ps-hbm-seated', code: 'PSU-ps-hbm-seated', rack: 'inventory-miner_part-psu-rack-1', type: 'psu', model: 'PS273A', serialNum: null, macAddress: null, status: 'in_operation', pos: '1_1' },
    hashboard: null,
    controller: null
  })
  t.is(tank2.seats[0].hashboard.id, 'hb-hbm-seated')
  t.is(tank2.seats[1].hashboard.id, 'hb-std-seated')
  t.is(tank2.seats[0].psu, null)
  t.alike(tank1.occupied, { psu: 1, hashboard: 0, controller: 0 })
  t.alike(tank2.occupied, { psu: 0, hashboard: 2, controller: 0 })
  t.alike(view.unplaced, [])

  const empty = view.tanks.flatMap(tank => tank.seats).filter(s => !s.psu && !s.hashboard && !s.controller)
  t.is(empty.length, 297)
})

test('container view: serial number and MAC address come through', async (t) => {
  const flow = buildHbmCtx({
    things: [
      part('controller', 'cb-1', { subType: 'CB6V2', macAddress: '00:1a:2b:3c:4d:5e', location: TANK, pos: '2_9', status: 'faulty' }),
      part('hashboard', 'hb-1', { subType: 'M66S', serialNum: 'HB-SN-1', location: TANK, pos: '2_9' })
    ]
  })
  const seat = (await handlers.getHbmContainerView(flow.ctx, { query: {} })).tanks[1].seats[8]
  t.is(seat.controller.macAddress, '00:1a:2b:3c:4d:5e')
  t.is(seat.controller.status, 'faulty')
  t.is(seat.hashboard.serialNum, 'HB-SN-1')
})

test('container view: a part with no usable seat is listed as unplaced, never dropped', async (t) => {
  const flow = buildHbmCtx({
    things: [
      part('hashboard', 'a-first', { location: TANK, pos: '1_5' }),
      part('hashboard', 'b-clash', { location: TANK, pos: '1_5' }),
      part('hashboard', 'c-none', { location: TANK }),
      part('hashboard', 'd-range', { location: TANK, pos: '1_999' }),
      part('hashboard', 'e-format', { location: TANK, pos: 'shelf-4' }),
      part('hashboard', 'f-elsewhere', { location: 'site.lab', pos: '1_6' })
    ]
  })
  const view = await handlers.getHbmContainerView(flow.ctx, { query: {} })
  t.is(view.tanks[0].seats[4].hashboard.id, 'a-first')
  t.is(view.tanks[0].seats[5].hashboard, null)
  t.alike(view.unplaced.map(p => p.id), ['b-clash', 'c-none', 'd-range', 'e-format'])
  t.is(view.tanks[0].occupied.hashboard, 1)
})

test('container view: reads every page of a full container', async (t) => {
  const things = []
  for (let i = 1; i <= 150; i++) {
    things.push(part('hashboard', `hb-${i}`, { location: TANK, pos: `1_${i}` }))
    things.push(part('psu', `ps-${i}`, { location: TANK, pos: `1_${i}` }))
    things.push(part('controller', `cb-${i}`, { location: TANK, pos: `2_${i}` }))
  }
  const flow = buildHbmCtx({ things })
  const view = await handlers.getHbmContainerView(flow.ctx, { query: {} })
  t.alike(view.tanks[0].occupied, { psu: 150, hashboard: 150, controller: 0 })
  t.alike(view.tanks[1].occupied, { psu: 0, hashboard: 0, controller: 150 })
  t.is(flow.calls.filter(c => c.method === 'listThings').length, 5)
})

test('container view: a move shows on the next read', async (t) => {
  const seated = part('hashboard', 'hb-1', { location: TANK, pos: '1_5' })
  const flow = buildHbmCtx({ things: [seated] })
  t.is((await handlers.getHbmContainerView(flow.ctx, { query: {} })).tanks[0].seats[4].hashboard.id, 'hb-1')

  seated.info.pos = '1_6'
  const after = await handlers.getHbmContainerView(flow.ctx, { query: {} })
  t.is(after.tanks[0].seats[4].hashboard, null)
  t.is(after.tanks[0].seats[5].hashboard.id, 'hb-1')
})

test('container view: 404s on a site without the hbm block', async (t) => {
  const flow = buildHbmCtx({ hbm: null })
  await rejects(t, handlers.getHbmContainerView(flow.ctx, { query: {} }), 'ERR_HBM_NOT_CONFIGURED', 404)
})
