'use strict'

const { AUTH_PERMISSIONS, REPAIR_DASHBOARD_RANGES } = require('../../../../constants')
const { formatDateTime } = require('../mappers')
const { getRepairDashboard, assertRepairDashboardDrill } = require('../../repair.dashboard')

const COLUMNS = ['Closure Date', 'WO Number', 'Labels']
const RANGES = new Set(Object.values(REPAIR_DASHBOARD_RANGES))

// dd/mm/yy from the local date the dashboard already resolved.
function shortDate (closedDate) {
  const [year, month, day] = closedDate.split('-')
  return `${day}/${month}/${year.slice(2)}`
}

// The Repair Dashboard WO list as CSV: same parameters, same computation, so
// its rows are the list's rows. Days are cut in the site timezone, like the
// dashboard, so a timezone parameter is refused as on routes that ignore it.
// Gated by the dashboard's permission, checked by exportRoute.
module.exports = {
  type: 'repair-dashboard',
  perms: [`${AUTH_PERMISSIONS.REPAIR_DASHBOARD}:r`],
  jsonRootKey: 'workOrders',
  columns: COLUMNS,
  filenamePrefix (params) {
    return `repair_dashboard_${params.range}_`
  },
  assertParams (params) {
    if (!RANGES.has(params.range)) throw new Error('ERR_REPAIR_DASHBOARD_RANGE_INVALID')
    if (params.timezone !== undefined) throw new Error('ERR_TIMEZONE_UNSUPPORTED')
    assertRepairDashboardDrill(params.parent, params.sub)
  },
  async fetchExport (ctx, { params, now }) {
    const dashboard = await getRepairDashboard(ctx, params)

    async function * rows () {
      for (const wo of dashboard.workOrders) {
        yield {
          'Closure Date': shortDate(wo.closedDate),
          'WO Number': wo.code,
          Labels: wo.labels.join(', ')
        }
      }
    }

    return {
      rows: rows(),
      jsonMeta: { dateExported: formatDateTime(now, dashboard.timezone) }
    }
  }
}
