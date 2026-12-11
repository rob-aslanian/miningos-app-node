'use strict'

const test = require('brittle')
const {
  buildRepairDashboardBuckets,
  repairDashboardModelOf,
  computeRepairDashboard,
  clearRepairDashboardCache,
  getRepairDashboard
} = require('../../../workers/lib/server/lib/repair.dashboard')
const { createMockRouteCache } = require('../helpers/mockHelpers')

const M63 = 'miner-wm-m63spp'
const END = Date.UTC(2026, 10, 23, 15) // 23 Nov 2026, 15:00 UTC
const at = (y, m, d, h = 10) => Date.UTC(y, m - 1, d, h)
const span = (b) => `${b.from}..${b.to}`

function wo (code, type, closedAt, confirmedIssues, extra = {}) {
  const { info, ...rest } = extra
  return { id: code, code, info: { type, status: 'closed', closedAt, confirmedIssues, ...info }, ...rest }
}
const miner = (code, closedAt, keys) => wo(code, 3, closedAt, keys, { info: { deviceModel: M63 } })
const spare = (code, partCode, closedAt, keys) =>
  wo(code, 4, closedAt, keys, { info: { partsMoves: [{ role: 'diagnosis', partCode }] } })
const hbm = (code, closedAt, keys) => wo(code, 5, closedAt, keys)

// Acceptance fixture. Expected totals below were worked out by hand from it;
// the mock's dataset and the Figma totals drop into the same shape.
const DATASET = [
  miner('IVI-3-0001', at(2026, 11, 23), ['hb_repair.i2c_bus', 'hb_repair.uart_io', 'psu_replace.no_power_to_hb']),
  miner('IVI-3-0002', at(2026, 11, 20), ['cb_replace.network_fail']),
  spare('IVI-4-0001', 'PS-WM-APW12-01', at(2026, 11, 18), ['psu_replace.erratic_behavior']),
  hbm('IVI-5-0001', at(2026, 11, 17, 0), ['hb_repair.single_asic', 'other.clarify_in_remarks']),
  hbm('IVI-5-0002', at(2026, 11, 10), ['hb_repair.i2c_bus']),
  miner('IVI-3-0003', at(2026, 11, 2), ['config_software.fw']),
  spare('IVI-4-0002', 'HB-AV-A3197-01', at(2026, 10, 20), ['hb_repair.asic_group_ldo']),
  hbm('IVI-5-0003', at(2026, 9, 5), ['hb_repair.i2c_bus', 'hb_repair.asic_group_short']),
  miner('IVI-3-0004', at(2026, 6, 15), ['cb_replace.no_turn_on']),
  // Never counted: open, no confirmed issues, not a repair type, outside
  // every window, closed just after the end day, stored before the field.
  { ...miner('X-OPEN', at(2026, 11, 22), ['cb_replace.no_turn_on']), info: { type: 3, status: 'open', closedAt: at(2026, 11, 22), confirmedIssues: ['cb_replace.no_turn_on'] } },
  miner('X-EMPTY', at(2026, 11, 21), []),
  wo('X-REGISTER', 1, at(2026, 11, 21), ['cb_replace.no_turn_on']),
  miner('X-OLD', at(2026, 5, 31), ['cb_replace.no_turn_on']),
  miner('X-AFTER', Date.UTC(2026, 10, 24), ['cb_replace.no_turn_on']),
  miner('X-LEGACY', at(2026, 11, 22), undefined)
]

const zero = { config_software: 0, cb_replace: 0, psu_replace: 0, hb_repair: 0, other: 0 }
const HB_ZERO = { 'hb_repair.i2c_bus': 0, 'hb_repair.uart_io': 0, 'hb_repair.asic_group_ldo': 0, 'hb_repair.asic_group_short': 0, 'hb_repair.single_asic': 0 }

const CASES = [
  { range: 'weekly', totals: { ...zero, hb_repair: 2, psu_replace: 2, cb_replace: 1, other: 1 }, codes: ['IVI-3-0001', 'IVI-3-0002', 'IVI-4-0001', 'IVI-5-0001'] },
  { range: 'weekly', model: M63, totals: { ...zero, hb_repair: 1, psu_replace: 2, cb_replace: 1 }, codes: ['IVI-3-0001', 'IVI-3-0002', 'IVI-4-0001'] },
  { range: 'weekly', model: 'hbm', totals: { ...zero, hb_repair: 1, other: 1 }, codes: ['IVI-5-0001'] },
  { range: 'weekly', parent: 'hb_repair', totals: { ...HB_ZERO, 'hb_repair.i2c_bus': 1, 'hb_repair.uart_io': 1, 'hb_repair.single_asic': 1 }, codes: ['IVI-3-0001', 'IVI-5-0001'] },
  { range: 'weekly', model: M63, parent: 'psu_replace', totals: { 'psu_replace.no_turn_on_cb': 0, 'psu_replace.no_power_to_hb': 1, 'psu_replace.erratic_behavior': 1 }, codes: ['IVI-3-0001', 'IVI-4-0001'] },
  { range: 'weekly', parent: 'hb_repair', sub: 'hb_repair.i2c_bus', totals: { 'hb_repair.i2c_bus': 1 }, codes: ['IVI-3-0001'] },
  { range: 'monthly', totals: { ...zero, hb_repair: 3, psu_replace: 2, cb_replace: 1, other: 1, config_software: 1 }, codes: ['IVI-3-0001', 'IVI-3-0002', 'IVI-4-0001', 'IVI-5-0001', 'IVI-5-0002', 'IVI-3-0003'] },
  { range: '3m', totals: { ...zero, hb_repair: 5, psu_replace: 2, cb_replace: 1, other: 1, config_software: 1 }, codes: ['IVI-3-0001', 'IVI-3-0002', 'IVI-4-0001', 'IVI-5-0001', 'IVI-5-0002', 'IVI-3-0003', 'IVI-4-0002', 'IVI-5-0003'] },
  { range: '3m', parent: 'hb_repair', totals: { 'hb_repair.i2c_bus': 3, 'hb_repair.uart_io': 1, 'hb_repair.asic_group_ldo': 1, 'hb_repair.asic_group_short': 1, 'hb_repair.single_asic': 1 }, codes: ['IVI-3-0001', 'IVI-5-0001', 'IVI-5-0002', 'IVI-4-0002', 'IVI-5-0003'] },
  { range: '3m', model: 'unknown', totals: { ...zero, hb_repair: 1 }, codes: ['IVI-4-0002'] },
  { range: '6m', totals: { ...zero, hb_repair: 5, psu_replace: 2, cb_replace: 2, other: 1, config_software: 1 }, codes: ['IVI-3-0001', 'IVI-3-0002', 'IVI-4-0001', 'IVI-5-0001', 'IVI-5-0002', 'IVI-3-0003', 'IVI-4-0002', 'IVI-5-0003', 'IVI-3-0004'] }
]

const compute = (opts) => computeRepairDashboard(DATASET, { end: END, timezone: 'UTC', ...opts })

test('repair-dashboard buckets: weekly is 7 daily bars ending on the end day', (t) => {
  const b = buildRepairDashboardBuckets('weekly', END, 'UTC')
  t.alike(b.map(span), ['2026-11-17..2026-11-17', '2026-11-18..2026-11-18', '2026-11-19..2026-11-19',
    '2026-11-20..2026-11-20', '2026-11-21..2026-11-21', '2026-11-22..2026-11-22', '2026-11-23..2026-11-23'])
  t.is(b[0].start, Date.UTC(2026, 10, 17))
  t.is(b[6].end, Date.UTC(2026, 10, 24))
})

test('repair-dashboard buckets: monthly is 4 blocks of 7 days', (t) => {
  t.alike(buildRepairDashboardBuckets('monthly', END, 'UTC').map(span),
    ['2026-10-27..2026-11-02', '2026-11-03..2026-11-09', '2026-11-10..2026-11-16', '2026-11-17..2026-11-23'])
})

test('repair-dashboard buckets: 3m is half-months cut at the end date, as in the Figma frame', (t) => {
  t.alike(buildRepairDashboardBuckets('3m', END, 'UTC').map(span), [
    '2026-09-01..2026-09-15', '2026-09-16..2026-09-30', '2026-10-01..2026-10-15',
    '2026-10-16..2026-10-31', '2026-11-01..2026-11-15', '2026-11-16..2026-11-23'
  ])
  t.alike(buildRepairDashboardBuckets('3m', at(2026, 11, 10), 'UTC').map(span), [
    '2026-09-01..2026-09-15', '2026-09-16..2026-09-30', '2026-10-01..2026-10-15',
    '2026-10-16..2026-10-31', '2026-11-01..2026-11-10'
  ], 'five bars when the end date is in the first half')
  t.alike(buildRepairDashboardBuckets('3m', at(2027, 1, 5), 'UTC').map(span), [
    '2026-11-01..2026-11-15', '2026-11-16..2026-11-30', '2026-12-01..2026-12-15',
    '2026-12-16..2026-12-31', '2027-01-01..2027-01-05'
  ], 'crosses the year')
})

test('repair-dashboard buckets: 6m is the current and five previous months', (t) => {
  t.alike(buildRepairDashboardBuckets('6m', END, 'UTC').map(span), [
    '2026-06-01..2026-06-30', '2026-07-01..2026-07-31', '2026-08-01..2026-08-31',
    '2026-09-01..2026-09-30', '2026-10-01..2026-10-31', '2026-11-01..2026-11-23'
  ])
})

test('repair-dashboard buckets: days are cut in the site timezone', (t) => {
  const tz = 'America/Campo_Grande' // UTC-4
  const end = Date.UTC(2026, 10, 24, 2) // 23 Nov, 22:00 local
  const b = buildRepairDashboardBuckets('weekly', end, tz)
  t.is(b[6].from, '2026-11-23')
  t.is(b[6].start, Date.UTC(2026, 10, 23, 4))
  t.is(b[6].end, Date.UTC(2026, 10, 24, 4))
})

test('repair-dashboard buckets: an unknown range is a 400', (t) => {
  try {
    buildRepairDashboardBuckets('yearly', END, 'UTC')
    t.fail('should throw')
  } catch (err) {
    t.is(err.message, 'ERR_REPAIR_DASHBOARD_RANGE_INVALID')
    t.is(err.statusCode, 400)
  }
})

test('repair-dashboard model: miner model, HBM, or the miner model of the part brand', (t) => {
  const model = (w) => repairDashboardModelOf(w)
  t.is(model(miner('a', 1, [])), M63)
  t.is(model(wo('a', 3, 1, [])), 'unknown', 'a miner WO with no model')
  t.is(model(hbm('a', 1, [])), 'hbm')
  t.is(model(spare('a', 'PS-WM-APW12-01', 1, [])), M63)
  t.is(model(wo('a', 4, 1, [], { info: { deviceCode: 'CB-wm-CB6V2-03' } })), M63, 'falls back to deviceCode')
  t.is(model(spare('a', 'HB-AV-A3197-01', 1, [])), 'unknown', 'an unmapped brand')
  t.is(model(wo('a', 4, 1, [])), 'unknown', 'no part code')
  t.is(model(spare('a', 'PS-CONSTRUCTOR-X-01', 1, [])), 'unknown', 'no prototype lookups')
})

for (const c of CASES) {
  const name = [c.range, c.model || 'Lab Total', c.sub || c.parent || 'top'].join(' / ')
  test(`repair-dashboard acceptance: ${name}`, (t) => {
    const res = compute(c)
    t.alike(res.totals, c.totals, 'totals per key')
    t.alike(res.workOrders.map(w => w.code), c.codes, 'contributing WOs, newest first')
    t.alike(res.series.map(s => s.key), Object.keys(c.totals), 'series in taxonomy order')
    for (const key of Object.keys(c.totals)) {
      t.is(res.buckets.reduce((sum, b) => sum + b.counts[key], 0), c.totals[key], `${key} bars add up to its total`)
    }
    const events = res.workOrders.reduce((sum, w) => sum + w.keys.length, 0)
    t.is(events, Object.values(c.totals).reduce((a, b) => a + b, 0), 'WO labels carry exactly the counted events')
  })
}

test('repair-dashboard: bars hold each WO on its closure day', (t) => {
  const weekly = compute({ range: 'weekly' })
  const byDay = Object.fromEntries(weekly.buckets.map(b => [b.from, b.counts]))
  t.alike(byDay['2026-11-17'], { ...zero, hb_repair: 1, other: 1 }, 'midnight belongs to the day it starts')
  t.alike(byDay['2026-11-18'], { ...zero, psu_replace: 1 })
  t.alike(byDay['2026-11-19'], zero)
  t.alike(byDay['2026-11-23'], { ...zero, hb_repair: 1, psu_replace: 1 })

  const sixMonths = compute({ range: '6m' })
  t.alike(sixMonths.buckets.map(b => b.counts.hb_repair), [0, 0, 0, 1, 1, 3])
  t.alike(sixMonths.buckets.map(b => b.counts.cb_replace), [1, 0, 0, 0, 0, 1])
})

test('repair-dashboard: one event per parent per WO, one per subcategory inside it', (t) => {
  const top = compute({ range: '3m' }).workOrders.find(w => w.code === 'IVI-5-0003')
  t.alike(top.keys, ['hb_repair'])
  t.alike(top.labels, ['HB repair'])
  const inside = compute({ range: '3m', parent: 'hb_repair' }).workOrders.find(w => w.code === 'IVI-5-0003')
  t.alike(inside.keys, ['hb_repair.i2c_bus', 'hb_repair.asic_group_short'], 'taxonomy order')
  t.alike(inside.labels, ['I2C bus', 'Asic group - Asic chip short (signal or power)'])
})

test('repair-dashboard: model keys present ignore the active tab', (t) => {
  t.alike(compute({ range: 'weekly' }).models, ['hbm', M63])
  t.alike(compute({ range: '3m', model: 'hbm' }).models, ['hbm', M63, 'unknown'])
})

test('repair-dashboard: drill echo and granularity', (t) => {
  const top = compute({ range: 'weekly' })
  t.is(top.granularity, 'parent')
  t.is(top.parent, null)
  const isolated = compute({ range: 'weekly', sub: 'hb_repair.i2c_bus' })
  t.is(isolated.granularity, 'sub')
  t.is(isolated.parent, 'hb_repair', 'an isolated subcategory names its parent')
  t.alike(isolated.totals, { 'hb_repair.i2c_bus': 1 })
})

test('repair-dashboard: a subcategory outside the chosen parent, or an unknown key, is a 400', (t) => {
  for (const [opts, code] of [
    [{ parent: 'cb_replace', sub: 'hb_repair.i2c_bus' }, 'ERR_REPAIR_DASHBOARD_SUB_PARENT_MISMATCH'],
    [{ parent: 'nope' }, 'ERR_REPAIR_DASHBOARD_PARENT_INVALID'],
    [{ sub: 'hb_repair' }, 'ERR_REPAIR_DASHBOARD_SUB_INVALID']
  ]) {
    try {
      compute({ range: 'weekly', ...opts })
      t.fail(code)
    } catch (err) {
      t.is(err.message, code)
      t.is(err.statusCode, 400)
    }
  }
})

function mockCtx (pages, conf = { featureConfig: { lockedTimezone: 'UTC' } }) {
  const calls = []
  const ctx = {
    ...createMockRouteCache(),
    conf,
    dataProxy: {
      requestDataMap: async (method, params) => {
        calls.push({ method, params })
        return params.offset === 0 ? pages() : [[]]
      }
    }
  }
  return { ctx, calls }
}

test('repair-dashboard load: asks the rack for closed repair WOs closed inside the window', async (t) => {
  const { ctx, calls } = mockCtx(() => [DATASET])
  const res = await getRepairDashboard(ctx, { range: 'weekly', end: END })
  t.is(calls[0].method, 'listThings')
  const q = calls[0].params.query
  t.is(q.type, 'inventory-work_order')
  t.is(q['info.status'], 'closed')
  t.alike(q['info.type'], { $in: [3, 4, 5] })
  t.alike(q['info.closedAt'], { $gte: Date.UTC(2026, 10, 17), $lt: Date.UTC(2026, 10, 24) })
  t.ok(calls[0].params.fields['info.confirmedIssues'], 'projects the fields it reads')
  t.absent(calls[0].params.fields.comments, 'leaves comments out')
  t.is(res.timezone, 'UTC')
  t.is(res.workOrders.length, 4)
})

test('repair-dashboard load: a WO served by two orks counts once', async (t) => {
  const { ctx } = mockCtx(() => [DATASET, DATASET])
  const res = await getRepairDashboard(ctx, { range: 'weekly', end: END })
  t.is(res.totals.hb_repair, 2)
})

test('repair-dashboard load: cuts days in the site timezone', async (t) => {
  const { ctx, calls } = mockCtx(() => [DATASET], { featureConfig: { lockedTimezone: 'America/Campo_Grande' } })
  const res = await getRepairDashboard(ctx, { range: 'weekly', end: END })
  t.is(res.timezone, 'America/Campo_Grande')
  t.is(calls[0].params.query['info.closedAt'].$gte, Date.UTC(2026, 10, 17, 4))
})

test('repair-dashboard load: model tabs and drill levels of a window share one rack read', async (t) => {
  const { ctx, calls } = mockCtx(() => [DATASET])
  const full = await getRepairDashboard(ctx, { range: 'weekly', end: END })
  await getRepairDashboard(ctx, { range: 'weekly', end: END, model: M63 })
  await getRepairDashboard(ctx, { range: 'weekly', end: END, parent: 'hb_repair' })
  await getRepairDashboard(ctx, { range: 'weekly', end: END - 3600000 })
  t.is(calls.length, 1, 'one rack read for the whole window')
  t.is(full.workOrders.length, 4)

  await getRepairDashboard(ctx, { range: 'monthly', end: END })
  t.is(calls.length, 2, 'another window reads the rack again')
})

test('repair-dashboard load: a reopened WO drops out once the cache is cleared', async (t) => {
  let data = DATASET
  const { ctx } = mockCtx(() => [data])
  t.is((await getRepairDashboard(ctx, { range: 'weekly', end: END })).workOrders.length, 4)
  data = DATASET.filter(w => w.code !== 'IVI-3-0002')
  t.is((await getRepairDashboard(ctx, { range: 'weekly', end: END })).workOrders.length, 4, 'served from the cache')
  clearRepairDashboardCache(ctx)
  t.is((await getRepairDashboard(ctx, { range: 'weekly', end: END })).workOrders.length, 3)
})

test('repair-dashboard load: logs a spare-part brand with no model mapping once', async (t) => {
  const part = (id, partCode) => ({ id, code: id, info: { type: 4, status: 'closed', closedAt: END - 86400000, confirmedIssues: ['hb_repair.i2c_bus'], partsMoves: [{ role: 'diagnosis', partCode }] } })
  // Brands are logged once per process, so these are ones no other test uses.
  const wos = [part('p-1', 'PS-ZZ-1-01'), part('p-2', 'PS-ZZ-2-01'), part('p-3', 'PS-WM-APW12-01'), part('p-4', 'HB-YY-1-01')]
  const logged = []
  const original = console.error
  console.error = (...args) => logged.push(args)
  try {
    await getRepairDashboard(mockCtx(() => [wos]).ctx, { range: 'weekly', end: END })
    await getRepairDashboard(mockCtx(() => [wos]).ctx, { range: 'weekly', end: END })
  } finally {
    console.error = original
  }
  const brands = logged.filter(a => a[1] === 'ERR_REPAIR_DASHBOARD_BRAND_UNMAPPED').map(a => [a[2], a[3]])
  t.alike(brands, [['zz', 'p-1'], ['yy', 'p-4']], 'once per brand, mapped brands not logged')
})
