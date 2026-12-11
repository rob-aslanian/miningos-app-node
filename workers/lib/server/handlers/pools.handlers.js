'use strict'

const mingo = require('mingo')
const {
  RPC_METHODS,
  WORKER_TYPES,
  MINERPOOL_EXT_DATA_KEYS,
  MINER_FIELD_MAP,
  POOL_DEFAULT_LIMIT,
  POOL_MAX_LIMIT,
  POOL_SEARCH_FIELDS
} = require('../../constants')
const {
  parseJsonQueryParam,
  flattenRpcResults,
  localDayStart,
  localWeekStart,
  toFiniteOrNull
} = require('../../utils')
const {
  resolveStartEnd,
  localMonthStartTs,
  localMonthKey
} = require('../../metrics.utils')
const { buildSearchQuery } = require('../lib/queryUtils')

async function getPools (ctx, req) {
  const filter = req.query.query ? parseJsonQueryParam(req.query.query, 'ERR_QUERY_INVALID_JSON') : null
  const sort = req.query.sort ? parseJsonQueryParam(req.query.sort, 'ERR_SORT_INVALID_JSON') : null
  const fields = req.query.fields ? parseJsonQueryParam(req.query.fields, 'ERR_FIELDS_INVALID_JSON') : null
  const search = typeof req.query.search === 'string' ? req.query.search.trim() : ''
  const offset = req.query.offset || 0
  const limit = Math.min(req.query.limit || POOL_DEFAULT_LIMIT, POOL_MAX_LIMIT)

  const statsResults = await ctx.dataProxy.requestDataMap(RPC_METHODS.GET_WRK_EXT_DATA, {
    type: 'minerpool',
    query: { key: MINERPOOL_EXT_DATA_KEYS.STATS }
  })

  const pools = flattenPoolStats(statsResults)

  // `search` narrows on what the operator reads in the pool column; `query` is
  // the structured filter. Both apply, so a search within a filter still works.
  const criteria = search
    ? { $and: [filter || {}, buildSearchQuery(search, POOL_SEARCH_FIELDS)] }
    : (filter || {})

  const query = new mingo.Query(criteria)
  let cursor = query.find(pools, fields || {})
  if (sort) cursor = cursor.sort(sort)
  const matched = cursor.all()

  // The summary is a site-wide figure, so it is deliberately calculated over
  // every pool rather than over the filtered page.
  const summary = calculatePoolsSummary(pools)

  return {
    pools: matched.slice(offset, offset + limit),
    summary,
    total: matched.length,
    offset,
    limit,
    hasMore: offset + limit < matched.length
  }
}

function flattenPoolStats (results) {
  const pools = []
  const seen = new Set()
  if (!Array.isArray(results)) return pools

  for (const orkResult of results) {
    if (!orkResult || orkResult.error) continue
    const items = Array.isArray(orkResult) ? orkResult : (orkResult.data || orkResult.result || [])
    if (!Array.isArray(items)) continue

    for (const item of items) {
      if (!item) continue
      const stats = item.stats || item.data || []
      if (!Array.isArray(stats)) continue

      for (const stat of stats) {
        if (!stat) continue
        const poolKey = `${stat.poolType}:${stat.username}`
        if (seen.has(poolKey)) continue
        seen.add(poolKey)

        pools.push({
          name: stat.username || stat.poolType,
          pool: stat.poolType,
          account: stat.username,
          status: 'active',
          // A stat the pool did not report, or reported unreadably (NaN, which the
          // workers can produce and JSON would send as null anyway), stays null so clients
          // can show it as missing rather than as a pool that has stopped; a real 0 is kept.
          hashrate: toFiniteOrNull(stat.hashrate),
          hashrate1h: toFiniteOrNull(stat.hashrate_1h),
          hashrate24h: toFiniteOrNull(stat.hashrate_24h),
          workerCount: toFiniteOrNull(stat.worker_count),
          activeWorkerCount: toFiniteOrNull(stat.active_workers_count),
          balance: toFiniteOrNull(stat.balance),
          unsettled: toFiniteOrNull(stat.unsettled),
          revenue24h: toFiniteOrNull(stat.revenue_24h) ?? toFiniteOrNull(stat.estimated_today_income),
          yearlyBalances: stat.yearlyBalances || [],
          lastUpdated: stat.timestamp || null
        })
      }
    }
  }

  return pools
}

// Each total adds the pools that reported that stat. When no pool reported it, the total
// is null rather than 0, so a site with no readings does not read as a dead site.
function calculatePoolsSummary (pools) {
  const addStat = (total, value) => {
    const v = toFiniteOrNull(value)
    return v === null ? total : (total ?? 0) + v
  }
  const totals = pools.reduce((acc, pool) => {
    acc.totalHashrate = addStat(acc.totalHashrate, pool.hashrate)
    acc.totalWorkers = addStat(acc.totalWorkers, pool.workerCount ?? pool.worker_count)
    acc.totalBalance = addStat(acc.totalBalance, pool.balance)
    return acc
  }, { totalHashrate: null, totalWorkers: null, totalBalance: null })

  return {
    poolCount: pools.length,
    ...totals
  }
}

async function getPoolBalanceHistory (ctx, req) {
  const { start, end, timezone } = resolveStartEnd(ctx, req)
  const range = req.query.range || '1D'
  const poolParam = req.params.pool || null
  const poolFilter = poolParam === 'all' ? null : poolParam

  const results = await ctx.dataProxy.requestData(RPC_METHODS.GET_WRK_EXT_DATA, {
    type: 'minerpool',
    query: { key: MINERPOOL_EXT_DATA_KEYS.TRANSACTIONS, start, end, pool: poolFilter }
  })

  const dailyEntries = flattenTransactionResults(results, timezone)

  const buckets = groupByBucket(dailyEntries, range, timezone)

  const log = Object.entries(buckets)
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([ts, entries]) => {
      const totalRevenue = entries.reduce((sum, e) => sum + (e.revenue || 0), 0)
      const hashrates = entries.filter(e => e.hashrate > 0)
      const avgHashrate = hashrates.length
        ? hashrates.reduce((sum, e) => sum + e.hashrate, 0) / hashrates.length
        : 0

      return {
        ts: Number(ts),
        balance: totalRevenue,
        hashrate: avgHashrate,
        revenue: totalRevenue
      }
    })

  return { log }
}

function flattenTransactionResults (results, timezone) {
  const daily = []
  for (const res of results) {
    if (res.error || !res) continue
    const data = Array.isArray(res) ? res : (res.data || res.result || [])
    if (!Array.isArray(data)) continue

    for (const entry of data) {
      if (!entry) continue
      const ts = Number(entry.ts)
      if (!ts) continue

      const txs = entry.transactions || []
      if (!Array.isArray(txs) || txs.length === 0) continue

      let revenue = 0
      let hashrate = 0
      let hashCount = 0

      for (const tx of txs) {
        if (!tx) continue
        revenue += Math.abs(tx.changed_balance || 0)
        if (tx.mining_extra?.hash_rate) {
          hashrate += tx.mining_extra.hash_rate
          hashCount++
        }
      }

      if (revenue === 0 && hashCount === 0) continue

      daily.push({
        ts: localDayStart(ts, timezone),
        revenue,
        hashrate: hashCount > 0 ? hashrate / hashCount : 0
      })
    }
  }

  return daily
}

function localBucketStartTs (ts, range, timezone) {
  if (range === '1W') return localWeekStart(ts, timezone)
  if (range === '1M') {
    const [year, month] = localMonthKey(ts, timezone).split('-').map(Number)
    return localMonthStartTs(year, month, timezone)
  }
  return localDayStart(ts, timezone)
}

function groupByBucket (entries, range, timezone) {
  const buckets = {}
  for (const entry of entries) {
    const ts = entry.ts
    if (!ts) continue
    const bucketTs = localBucketStartTs(ts, range, timezone)
    if (!buckets[bucketTs]) buckets[bucketTs] = []
    buckets[bucketTs].push(entry)
  }
  return buckets
}

function flattenPoolHashrateHistory (results) {
  const samples = []
  if (!Array.isArray(results)) return samples

  for (const res of results) {
    if (!res || res.error) continue
    const data = Array.isArray(res) ? res : (res.data || res.result || [])
    if (!Array.isArray(data)) continue

    for (const entry of data) {
      if (!entry || !Array.isArray(entry.hashrateHistory)) continue
      for (const sample of entry.hashrateHistory) {
        if (!sample) continue
        const ts = Number(sample.ts)
        if (!ts) continue
        samples.push({
          ts,
          poolType: sample.poolType,
          username: sample.username,
          hashrate: sample.hashrate
        })
      }
    }
  }

  return samples
}

/**
 * Site-wide pool-reported hashrate per report bucket, from the minerpool
 * workers' hashrate-history samples (H/s). Each account's samples are averaged
 * within the bucket before summing across accounts, so accounts polling at
 * different rates (or served by different racks) don't skew the site total.
 *
 * `buckets` are `{ ts, startTs, endTs }` windows; returns a Map keyed by
 * bucket `ts` with the pool hashrate in MH/s, or null for windows without
 * samples.
 */
async function resolvePoolHashrateForBuckets (ctx, { start, end, buckets, accounts }) {
  const byBucket = new Map()
  if (!Array.isArray(buckets) || !buckets.length) return byBucket

  const results = await ctx.dataProxy.requestData(RPC_METHODS.GET_WRK_EXT_DATA, {
    type: WORKER_TYPES.MINERPOOL,
    query: {
      key: MINERPOOL_EXT_DATA_KEYS.HASHRATE_HISTORY,
      start,
      end
    }
  })

  const sorted = buckets.slice().sort((a, b) => a.startTs - b.startTs)
  const accountsPerBucket = sorted.map(() => new Map())

  const findBucketIdx = (ts) => {
    let lo = 0
    let hi = sorted.length - 1
    let idx = -1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (sorted[mid].startTs <= ts) {
        idx = mid
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
    return idx >= 0 && ts <= sorted[idx].endTs ? idx : -1
  }

  for (const sample of flattenPoolHashrateHistory(results)) {
    const account = `${sample.poolType}:${sample.username}`
    if (accounts && !accounts.has(account)) continue

    const idx = findBucketIdx(sample.ts)
    if (idx === -1) continue

    const hashrate = Number(sample.hashrate)
    if (!Number.isFinite(hashrate)) continue
    const acc = accountsPerBucket[idx].get(account) || { total: 0, count: 0 }
    acc.total += hashrate
    acc.count++
    accountsPerBucket[idx].set(account, acc)
  }

  sorted.forEach((bucket, idx) => {
    const accounts = accountsPerBucket[idx]
    if (!accounts.size) {
      byBucket.set(bucket.ts, null)
      return
    }
    let totalHs = 0
    for (const { total, count } of accounts.values()) totalHs += total / count
    byBucket.set(bucket.ts, totalHs / 1e6)
  })

  return byBucket
}

const getPoolThingConfig = async (ctx, req) => {
  const thing = await ctx.dataProxy.requestData(RPC_METHODS.LIST_THINGS, {
    query: { id: req.params.id }, fields: { info: 1 }
  })
  const rack = thing?.[0]?.[0]?.rack
  const info = thing?.[0]?.[0]?.info
  if (!rack || !info) throw new Error('ERR_THING_NOT_FOUND')
  if (rack?.startsWith(WORKER_TYPES.MINER)) {
    return { poolConfig: info?.poolConfig || null, overriddenConfig: 0 }
  }

  const miners = await ctx.dataProxy.requestDataAllPages(RPC_METHODS.LIST_THINGS, {
    query: { tags: { $in: [`container-${info.container}`] } },
    fields: { 'info.poolConfig': 1 }
  })
  const overriddenConfig = flattenRpcResults(miners).filter(m => m.info?.poolConfig && m.info?.poolConfig !== info?.poolConfig).length
  return { poolConfig: info?.poolConfig || null, overriddenConfig }
}

const getPoolStatsContainers = async (ctx, req) => {
  const fields = { [MINER_FIELD_MAP.container]: 1, [MINER_FIELD_MAP.poolConfig]: 1 }
  const containers = await ctx.dataProxy.requestDataAllPages(RPC_METHODS.LIST_THINGS, {
    fields, query: { tags: { $in: ['t-container'] } }
  })
  const flatContainers = flattenRpcResults(containers)
  const containerIds = flatContainers.filter(m => m.info?.poolConfig).map(m => m.info.container)
  const miners = await ctx.dataProxy.requestDataAllPages(RPC_METHODS.LIST_THINGS, {
    fields, query: { [MINER_FIELD_MAP.container]: { $in: containerIds } }
  })
  const flatMiners = flattenRpcResults(miners)

  return flatContainers.map(data => {
    if (!data.info?.poolConfig) return { container: data.info.container, overriddenConfig: 0 }
    return {
      container: data.info.container,
      overriddenConfig: flatMiners.filter(m => m.info?.poolConfig && m.info?.container === data.info?.container && m.info?.poolConfig !== data.info?.poolConfig).length
    }
  })
}

module.exports = {
  getPools,
  flattenPoolStats,
  calculatePoolsSummary,
  getPoolBalanceHistory,
  flattenTransactionResults,
  flattenPoolHashrateHistory,
  resolvePoolHashrateForBuckets,
  groupByBucket,
  localBucketStartTs,
  getPoolThingConfig,
  getPoolStatsContainers
}
