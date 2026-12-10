'use strict'

const test = require('brittle')
const { getExportType, resolveExport, EXPORT_TYPES } = require('../../../workers/lib/server/lib/export/registry')
const { getRepairDashboard } = require('../../../workers/lib/server/lib/repair.dashboard')
const { createMockRouteCache } = require('../helpers/mockHelpers')

const END = Date.UTC(2026, 10, 23, 15)
const at = (m, d) => Date.UTC(2026, m - 1, d, 10)

const DATASET = [
  { id: 'a', code: 'IVI-3-0001', info: { type: 3, status: 'closed', deviceModel: 'miner-wm-m63spp', closedAt: at(11, 23), confirmedIssues: ['hb_repair.i2c_bus', 'hb_repair.uart_io', 'psu_replace.no_power_to_hb'] } },
  { id: 'b', code: 'IVI-5-0001', info: { type: 5, status: 'closed', closedAt: at(11, 17), confirmedIssues: ['hb_repair.single_asic', 'other.clarify_in_remarks'] } },
  { id: 'c', code: 'IVI-3-0002', info: { type: 3, status: 'closed', deviceModel: 'miner-wm-m63spp', closedAt: at(11, 20), confirmedIssues: ['cb_replace.network_fail'] } }
]

function mockCtx (dataset = DATASET) {
  return {
    ...createMockRouteCache(),
    conf: { featureConfig: { lockedTimezone: 'UTC' } },
    dataProxy: { requestDataMap: async (_m, params) => (params.offset === 0 ? [dataset] : [[]]) }
  }
}

async function readCsv (params, ctx = mockCtx()) {
  const entry = getExportType('repair-dashboard')
  entry.assertParams(params)
  const file = await resolveExport(ctx, entry, params)
  let out = ''
  for await (const chunk of file.stream) out += chunk
  return { file, lines: out.split('\n') }
}

test('repair-dashboard export: registered with the dashboard permission', (t) => {
  t.ok(EXPORT_TYPES.includes('repair-dashboard'))
  t.alike(getExportType('repair-dashboard').perms, ['repair_dashboard:r'])
})

test('repair-dashboard export: header and three quoted columns, labels in one cell', async (t) => {
  const { file, lines } = await readCsv({ type: 'repair-dashboard', range: 'weekly', end: END })
  t.is(lines[0], 'Closure Date,WO Number,Labels')
  t.alike(lines.slice(1), [
    '"23/11/26","IVI-3-0001","PSU replace, HB repair"',
    '"20/11/26","IVI-3-0002","CB replace"',
    '"17/11/26","IVI-5-0001","HB repair, Other"'
  ])
  t.ok(file.filename.startsWith('repair_dashboard_weekly_'))
  t.ok(file.filename.endsWith('.csv'))
})

test('repair-dashboard export: labels switch to subcategories with the drill level', async (t) => {
  const { lines } = await readCsv({ type: 'repair-dashboard', range: 'weekly', end: END, parent: 'hb_repair' })
  t.alike(lines.slice(1), [
    '"23/11/26","IVI-3-0001","I2C bus, UART I/O"',
    '"17/11/26","IVI-5-0001","Single Asic chip (no short)"'
  ])
  const other = await readCsv({ type: 'repair-dashboard', range: 'weekly', end: END, sub: 'other.clarify_in_remarks' })
  t.alike(other.lines.slice(1), ['"17/11/26","IVI-5-0001","Clarify in ""Remarks"""'], 'quotes inside a label are escaped')
})

test('repair-dashboard export: row count equals the dashboard WO list for the same parameters', async (t) => {
  for (const params of [
    { range: 'weekly' },
    { range: 'weekly', model: 'hbm' },
    { range: 'weekly', parent: 'hb_repair' },
    { range: 'weekly', model: 'miner-wm-m63spp', parent: 'cb_replace', sub: 'cb_replace.network_fail' },
    { range: '6m' }
  ]) {
    const dashboard = await getRepairDashboard(mockCtx(), { ...params, end: END })
    const { lines } = await readCsv({ type: 'repair-dashboard', ...params, end: END })
    t.is(lines.length - 1, dashboard.workOrders.length, JSON.stringify(params))
    t.alike(lines.slice(1).map(l => l.split('","')[1]), dashboard.workOrders.map(w => w.code), 'same WOs in the same order')
  }
})

test('repair-dashboard export: bad parameters are refused before any fetch', (t) => {
  const entry = getExportType('repair-dashboard')
  t.exception(() => entry.assertParams({ type: 'repair-dashboard' }), /ERR_REPAIR_DASHBOARD_RANGE_INVALID/)
  t.exception(() => entry.assertParams({ type: 'repair-dashboard', range: 'weekly', timezone: 'UTC' }), /ERR_TIMEZONE_UNSUPPORTED/)
  t.exception(() => entry.assertParams({ type: 'repair-dashboard', range: 'weekly', parent: 'cb_replace', sub: 'hb_repair.i2c_bus' }), /ERR_REPAIR_DASHBOARD_SUB_PARENT_MISMATCH/)
})

test('repair-dashboard export: an empty window is ERR_EXPORT_NO_DATA, like every export', async (t) => {
  await t.exception(() => readCsv({ type: 'repair-dashboard', range: 'weekly', end: END }, mockCtx([])), /ERR_EXPORT_NO_DATA/)
})
