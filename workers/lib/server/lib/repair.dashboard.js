'use strict'

const {
  WORK_ORDER_THING_TYPE,
  WORK_ORDER_TYPES,
  WORK_ORDER_REPAIR_TYPES,
  WORK_ORDER_CONFIRMED_ISSUES,
  REPAIR_DASHBOARD_RANGES,
  REPAIR_DASHBOARD_HBM_MODEL,
  REPAIR_DASHBOARD_UNKNOWN_MODEL,
  REPAIR_DASHBOARD_BRAND_MINER_MODELS,
  LOCKED_TIMEZONE_DEFAULT,
  ENDPOINTS
} = require('../../constants')
const { localDateStart, localDateParts } = require('../../period.utils')
const { pagedListThings } = require('./export/types/pagedListThings')
const { cachedRoute, clearCachedRoute } = require('./cachedRoute')

const CACHE_PREFIX = 'work-orders/repair-dashboard'

const PARENTS = new Map(WORK_ORDER_CONFIRMED_ISSUES.map(parent => [parent.key, parent]))
const SUBS = new Map(WORK_ORDER_CONFIRMED_ISSUES.flatMap(parent =>
  parent.subs.map(sub => [sub.key, { ...sub, parent: parent.key }])))
// Taxonomy order, so series and labels always come out in the same order.
const ORDER = new Map(WORK_ORDER_CONFIRMED_ISSUES.flatMap(parent =>
  [parent.key, ...parent.subs.map(sub => sub.key)]).map((key, i) => [key, i]))
const REPAIR_TYPES = new Set(WORK_ORDER_REPAIR_TYPES)

const WO_FIELDS = {
  id: 1,
  code: 1,
  'info.type': 1,
  'info.status': 1,
  'info.closedAt': 1,
  'info.confirmedIssues': 1,
  'info.deviceModel': 1,
  'info.deviceCode': 1,
  'info.partsMoves': 1
}

function badRequest (code) {
  const err = new Error(code)
  err.statusCode = 400
  return err
}

const pad = (n) => String(n).padStart(2, '0')

function localDateKey (ts, timeZone) {
  const { year, month, day } = localDateParts(ts, timeZone)
  return `${year}-${pad(month)}-${pad(day)}`
}

// Bars of a range, oldest first, all cut at the end of end's local day. Each
// bar is [start, end) in ms with from / to as inclusive local dates.
function buildRepairDashboardBuckets (range, end, timeZone) {
  const { year, month, day } = localDateParts(end, timeZone)
  const at = (m, d) => localDateStart(year, m, d, timeZone)
  const spans = []
  if (range === REPAIR_DASHBOARD_RANGES.WEEKLY) {
    for (let k = 6; k >= 0; k--) spans.push([at(month, day - k), at(month, day - k + 1)])
  } else if (range === REPAIR_DASHBOARD_RANGES.MONTHLY) {
    for (let b = 3; b >= 0; b--) spans.push([at(month, day - 7 * b - 6), at(month, day - 7 * b + 1)])
  } else if (range === REPAIR_DASHBOARD_RANGES.THREE_MONTHS) {
    for (let i = 2; i >= 0; i--) {
      spans.push([at(month - i, 1), at(month - i, 16)])
      spans.push([at(month - i, 16), at(month - i + 1, 1)])
    }
  } else if (range === REPAIR_DASHBOARD_RANGES.SIX_MONTHS) {
    for (let i = 5; i >= 0; i--) spans.push([at(month - i, 1), at(month - i + 1, 1)])
  } else {
    throw badRequest('ERR_REPAIR_DASHBOARD_RANGE_INVALID')
  }

  const windowEnd = at(month, day + 1)
  return spans
    .filter(([start]) => start < windowEnd)
    .map(([start, stop]) => {
      const bucketEnd = Math.min(stop, windowEnd)
      return {
        start,
        end: bucketEnd,
        from: localDateKey(start, timeZone),
        to: localDateKey(bucketEnd - 1, timeZone)
      }
    })
}

// Brand code of a spare-part WO's part: the second segment of its code
// (PS-WM-APW12-01). The diagnosis move names the part the WO applies to.
function brandOfWorkOrder (info) {
  const diagnosis = (info.partsMoves || []).find(move => move?.role === 'diagnosis')
  const code = diagnosis?.partCode || info.deviceCode
  const brand = typeof code === 'string' ? code.split('-')[1] : null
  return brand ? brand.toLowerCase() : null
}

// Tab a WO counts under: the miner model for a miner WO, HBM for an HBM WO,
// the miner model of the part's brand for a spare-part WO.
function repairDashboardModelOf (wo) {
  const info = wo.info || {}
  if (info.type === WORK_ORDER_TYPES.HBM) return REPAIR_DASHBOARD_HBM_MODEL
  if (info.type === WORK_ORDER_TYPES.MICROBT_MINER) return info.deviceModel || REPAIR_DASHBOARD_UNKNOWN_MODEL
  const brand = brandOfWorkOrder(info)
  return brand && Object.hasOwn(REPAIR_DASHBOARD_BRAND_MINER_MODELS, brand)
    ? REPAIR_DASHBOARD_BRAND_MINER_MODELS[brand]
    : REPAIR_DASHBOARD_UNKNOWN_MODEL
}

function assertRepairDashboardDrill (parent, sub) {
  if (parent && !PARENTS.has(parent)) throw badRequest('ERR_REPAIR_DASHBOARD_PARENT_INVALID')
  if (sub && !SUBS.has(sub)) throw badRequest('ERR_REPAIR_DASHBOARD_SUB_INVALID')
  if (parent && sub && SUBS.get(sub).parent !== parent) {
    throw badRequest('ERR_REPAIR_DASHBOARD_SUB_PARENT_MISMATCH')
  }
}

const byTaxonomy = (a, b) => ORDER.get(a) - ORDER.get(b)
const labelOf = (key) => (PARENTS.get(key) || SUBS.get(key)).label

// Series shown at a drill level: every parent at the top, the subcategories
// of a parent inside it, one subcategory when it is isolated.
function seriesKeysFor (parent, sub) {
  if (sub) return [sub]
  if (parent) return PARENTS.get(parent).subs.map(s => s.key)
  return [...PARENTS.keys()]
}

// Events one WO adds at a drill level: one per distinct parent at the top, one
// per subcategory inside a parent, one when its subcategory is isolated.
function eventKeysOf (issueKeys, parent, sub) {
  if (sub) return issueKeys.includes(sub) ? [sub] : []
  if (parent) return issueKeys.filter(key => SUBS.get(key).parent === parent)
  return [...new Set(issueKeys.map(key => SUBS.get(key).parent))].sort(byTaxonomy)
}

// Known keys only, once each. The WO rack refuses unknown keys on write.
function issueKeysOf (info) {
  if (!Array.isArray(info.confirmedIssues)) return []
  return [...new Set(info.confirmedIssues.filter(key => SUBS.has(key)))].sort(byTaxonomy)
}

// The one computation behind the chart, the category totals, the WO list and
// the CSV export, so they cannot disagree. model null is Lab Total.
function computeRepairDashboard (wos, {
  range,
  end,
  timezone,
  model = null,
  parent = null,
  sub = null
}) {
  assertRepairDashboardDrill(parent, sub)
  const drillParent = parent || (sub ? SUBS.get(sub).parent : null)
  const seriesKeys = seriesKeysFor(drillParent, sub)
  const zeros = () => Object.fromEntries(seriesKeys.map(key => [key, 0]))

  const buckets = buildRepairDashboardBuckets(range, end, timezone).map(b => ({ ...b, counts: zeros() }))
  const windowStart = buckets[0].start
  const windowEnd = buckets[buckets.length - 1].end
  const totals = zeros()
  const models = new Set()
  const workOrders = []

  for (const wo of wos) {
    const info = wo?.info || {}
    if (info.status !== 'closed' || !REPAIR_TYPES.has(info.type)) continue
    const closedAt = info.closedAt
    if (!Number.isFinite(closedAt) || closedAt < windowStart || closedAt >= windowEnd) continue
    const issueKeys = issueKeysOf(info)
    if (!issueKeys.length) continue

    const woModel = repairDashboardModelOf(wo)
    models.add(woModel)
    if (model && woModel !== model) continue

    const keys = eventKeysOf(issueKeys, drillParent, sub)
    if (!keys.length) continue

    const bucket = buckets.find(b => closedAt >= b.start && closedAt < b.end)
    for (const key of keys) {
      bucket.counts[key]++
      totals[key]++
    }
    workOrders.push({
      id: wo.id,
      code: wo.code,
      type: info.type,
      model: woModel,
      closedAt,
      closedDate: localDateKey(closedAt, timezone),
      keys,
      labels: keys.map(labelOf)
    })
  }

  workOrders.sort((a, b) => b.closedAt - a.closedAt || String(a.code).localeCompare(String(b.code)))

  return {
    range,
    timezone,
    start: windowStart,
    end: windowEnd,
    model,
    parent: drillParent,
    sub,
    granularity: drillParent ? 'sub' : 'parent',
    models: [...models].sort(),
    series: seriesKeys.map(key => ({ key, label: labelOf(key) })),
    buckets,
    totals,
    workOrders
  }
}

function siteTimezone (ctx) {
  return ctx.conf?.featureConfig?.lockedTimezone || LOCKED_TIMEZONE_DEFAULT
}

async function loadRepairDashboardWorkOrders (ctx, start, end) {
  const query = {
    type: WORK_ORDER_THING_TYPE,
    'info.status': 'closed',
    'info.type': { $in: WORK_ORDER_REPAIR_TYPES },
    'info.closedAt': { $gte: start, $lt: end }
  }
  const byId = new Map()
  for await (const wo of pagedListThings(ctx, query, WO_FIELDS)) {
    if (wo?.id && !byId.has(wo.id)) byId.set(wo.id, wo)
  }
  return [...byId.values()]
}

const loggedBrands = new Set()

// A spare-part WO whose brand has no entry in REPAIR_DASHBOARD_BRAND_MINER_MODELS
// counts under the unknown model. Logged once per brand, so a missing mapping
// can be told from missing data.
function logUnmappedBrands (wos) {
  for (const wo of wos) {
    const info = wo?.info || {}
    if (info.type === WORK_ORDER_TYPES.HBM || info.type === WORK_ORDER_TYPES.MICROBT_MINER) continue
    const brand = brandOfWorkOrder(info)
    if (brand && Object.hasOwn(REPAIR_DASHBOARD_BRAND_MINER_MODELS, brand)) continue
    const key = brand || '-'
    if (loggedBrands.has(key)) continue
    loggedBrands.add(key)
    console.error(new Date().toISOString(), 'ERR_REPAIR_DASHBOARD_BRAND_UNMAPPED', key, wo.code || wo.id)
  }
}

// Drops the cached rack reads after a WO write that can move a WO in or out
// of the dashboard (close, reopen, update), so this node shows it on the next
// load. Writes made elsewhere show once the short cache entry expires.
function clearRepairDashboardCache (ctx) {
  clearCachedRoute(ctx, ENDPOINTS.WORK_ORDER_REPAIR_DASHBOARD, CACHE_PREFIX)
}

// The rack read depends only on the window, which is cut at whole local days,
// so every model tab, drill level and the CSV export of a window share it.
// Days are cut in the site timezone.
async function getRepairDashboard (ctx, { range, end, model, parent, sub } = {}) {
  const timezone = siteTimezone(ctx)
  const opts = {
    range,
    end: end ?? Date.now(),
    timezone,
    model: model || null,
    parent: parent || null,
    sub: sub || null
  }
  assertRepairDashboardDrill(opts.parent, opts.sub)
  const buckets = buildRepairDashboardBuckets(opts.range, opts.end, timezone)
  const start = buckets[0].start
  const windowEnd = buckets[buckets.length - 1].end
  const wos = await cachedRoute(ctx, [CACHE_PREFIX, start, windowEnd], ENDPOINTS.WORK_ORDER_REPAIR_DASHBOARD, async () => {
    const loaded = await loadRepairDashboardWorkOrders(ctx, start, windowEnd)
    logUnmappedBrands(loaded)
    return loaded
  })
  return computeRepairDashboard(wos, opts)
}

module.exports = {
  buildRepairDashboardBuckets,
  repairDashboardModelOf,
  assertRepairDashboardDrill,
  computeRepairDashboard,
  loadRepairDashboardWorkOrders,
  clearRepairDashboardCache,
  getRepairDashboard
}
