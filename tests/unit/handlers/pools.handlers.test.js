'use strict'

const test = require('brittle')
const { RPC_METHODS, WORKER_TYPES, MINER_CATEGORIES, POOL_MAX_LIMIT } = require('../../../workers/lib/constants')
const {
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
} = require('../../../workers/lib/server/handlers/pools.handlers')
const { withDataProxy } = require('../helpers/mockHelpers')

test('getPools - happy path', async (t) => {
  const mockCtx = withDataProxy({
    conf: {
      orks: [{ rpcPublicKey: 'key1' }]
    },
    net_r0: {
      jRequest: async (key, method, payload) => {
        if (method === 'getWrkExtData') {
          return [{
            ts: '1770000000000',
            stats: [
              { poolType: 'f2pool', username: 'user1', hashrate: 100000, worker_count: 5, balance: 0.5, timestamp: 1770000000000 },
              { poolType: 'ocean', username: 'user2', hashrate: 200000, worker_count: 10, balance: 1.2, timestamp: 1770000000000 }
            ]
          }]
        }
        return []
      }
    }
  })

  const mockReq = { query: {} }
  const result = await getPools(mockCtx, mockReq, {})
  t.ok(result.pools, 'should return pools array')
  t.ok(result.summary, 'should return summary')
  t.ok(Array.isArray(result.pools), 'pools should be array')
  t.is(result.pools.length, 2, 'should have 2 pools')
  t.is(result.summary.poolCount, 2, 'summary should count 2 pools')
  t.pass()
})

test('getPools - with filter', async (t) => {
  const mockCtx = withDataProxy({
    conf: { orks: [{ rpcPublicKey: 'key1' }] },
    net_r0: {
      jRequest: async () => [{
        ts: '1770000000000',
        stats: [
          { poolType: 'f2pool', username: 'user1', hashrate: 100000, worker_count: 5, balance: 0.5 },
          { poolType: 'ocean', username: 'user2', hashrate: 200000, worker_count: 10, balance: 0 }
        ]
      }]
    }
  })

  const mockReq = { query: { query: '{"pool":"f2pool"}' } }
  const result = await getPools(mockCtx, mockReq, {})
  t.ok(result.pools, 'should return filtered pools')
  t.is(result.pools.length, 1, 'should have 1 pool after filter')
  t.is(result.pools[0].pool, 'f2pool', 'should match filter')
  t.pass()
})

test('getPools - empty ork results', async (t) => {
  const mockCtx = withDataProxy({
    conf: { orks: [{ rpcPublicKey: 'key1' }] },
    net_r0: { jRequest: async () => ([]) }
  })

  const result = await getPools(mockCtx, { query: {} }, {})
  t.ok(result.pools, 'should return pools array')
  t.is(result.pools.length, 0, 'pools should be empty')
  t.is(result.summary.poolCount, 0, 'pool count should be 0')
  t.pass()
})

// --- getPools: search / offset / limit / total ---

const poolsCtx = (count) => withDataProxy({
  conf: { orks: [{ rpcPublicKey: 'key1' }] },
  net_r0: {
    jRequest: async () => [{
      ts: '1770000000000',
      stats: Array.from({ length: count }, (_, i) => ({
        poolType: i % 2 === 0 ? 'f2pool' : 'ocean',
        username: `user${String(i + 1).padStart(2, '0')}`,
        hashrate: 1000 * (i + 1),
        worker_count: i + 1,
        balance: i
      }))
    }]
  }
})

test('getPools - reports the matched total alongside the page', async (t) => {
  const result = await getPools(poolsCtx(12), { query: { offset: 0, limit: 5 } }, {})
  t.is(result.pools.length, 5, 'returns one page')
  t.is(result.total, 12, 'total counts every match, not the page')
  t.is(result.offset, 0)
  t.is(result.limit, 5)
  t.is(result.hasMore, true)
  t.pass()
})

test('getPools - offset selects a later page', async (t) => {
  const first = await getPools(poolsCtx(12), { query: { offset: 0, limit: 5 } }, {})
  const second = await getPools(poolsCtx(12), { query: { offset: 5, limit: 5 } }, {})
  const last = await getPools(poolsCtx(12), { query: { offset: 10, limit: 5 } }, {})

  t.is(second.pools.length, 5)
  t.is(last.pools.length, 2, 'final page is short')
  t.is(last.hasMore, false)
  t.absent(
    first.pools.some(p => second.pools.some(q => q.account === p.account)),
    'pages do not overlap'
  )
  t.pass()
})

test('getPools - search narrows on the account the operator reads', async (t) => {
  const result = await getPools(poolsCtx(12), { query: { search: 'user03' } }, {})
  t.is(result.total, 1)
  t.is(result.pools[0].account, 'user03')
  t.pass()
})

test('getPools - search is case-insensitive and matches the pool type', async (t) => {
  const result = await getPools(poolsCtx(12), { query: { search: 'OCEAN' } }, {})
  t.is(result.total, 6, 'matches every ocean pool regardless of case')
  t.ok(result.pools.every(p => p.pool === 'ocean'))
  t.pass()
})

test('getPools - search escapes regex metacharacters', async (t) => {
  const result = await getPools(poolsCtx(12), { query: { search: 'user.1' } }, {})
  t.is(result.total, 0, 'the dot is a literal, not a wildcard')
  t.pass()
})

test('getPools - total reflects the search, the summary stays site-wide', async (t) => {
  const result = await getPools(poolsCtx(12), { query: { search: 'ocean', limit: 2 } }, {})
  t.is(result.total, 6, 'total is the matched count')
  t.is(result.pools.length, 2, 'limit still applies')
  t.is(result.summary.poolCount, 12, 'summary covers every pool, not the filtered page')
  t.pass()
})

test('getPools - a client that sends no paging params still gets the list', async (t) => {
  const result = await getPools(poolsCtx(12), { query: {} }, {})
  t.is(result.pools.length, 12, 'unchanged for an older client')
  t.is(result.total, 12)
  t.is(result.hasMore, false)
  t.pass()
})

test('getPools - limit is clamped to the maximum', async (t) => {
  const result = await getPools(poolsCtx(12), { query: { limit: 9999 } }, {})
  t.is(result.limit, POOL_MAX_LIMIT, 'an oversized limit is clamped')
  t.pass()
})

test('getPools - search applies on top of the structured filter', async (t) => {
  const result = await getPools(
    poolsCtx(12),
    { query: { query: JSON.stringify({ pool: 'ocean' }), search: 'user04' } },
    {}
  )
  t.is(result.total, 1, 'both narrow the list')
  t.is(result.pools[0].account, 'user04')
  t.pass()
})

test('flattenPoolStats - extracts pools from ext-data stats array', (t) => {
  const results = [
    [{
      ts: '1770000000000',
      stats: [
        { poolType: 'f2pool', username: 'user1', hashrate: 100000, worker_count: 5, balance: 0.5 },
        { poolType: 'ocean', username: 'user2', hashrate: 200000, worker_count: 10, balance: 1.2 }
      ]
    }]
  ]
  const pools = flattenPoolStats(results)
  t.is(pools.length, 2, 'should extract 2 pools')
  t.is(pools[0].pool, 'f2pool', 'should have correct pool type')
  t.is(pools[0].account, 'user1', 'should have correct account')
  t.is(pools[0].hashrate, 100000, 'should have correct hashrate')
  t.is(pools[1].pool, 'ocean', 'should have correct pool type')
  t.pass()
})

test('flattenPoolStats - deduplicates pools across orks', (t) => {
  const results = [
    [{ ts: '1770000000000', stats: [{ poolType: 'f2pool', username: 'user1', hashrate: 100 }] }],
    [{ ts: '1770000000000', stats: [{ poolType: 'f2pool', username: 'user1', hashrate: 200 }] }]
  ]
  const pools = flattenPoolStats(results)
  t.is(pools.length, 1, 'should deduplicate by poolType:username')
  t.pass()
})

test('flattenPoolStats - keeps missing stats null and a real 0 as 0', (t) => {
  const results = [
    [{
      ts: '1770000000000',
      stats: [
        { poolType: 'f2pool', username: 'silent' },
        { poolType: 'ocean', username: 'idle', hashrate: 0, balance: 0, revenue_24h: 0, estimated_today_income: 5 }
      ]
    }]
  ]
  const [silent, idle] = flattenPoolStats(results)

  for (const field of ['hashrate', 'hashrate1h', 'hashrate24h', 'workerCount', 'activeWorkerCount', 'balance', 'unsettled', 'revenue24h']) {
    t.is(silent[field], null, `missing ${field} should be null`)
  }
  t.is(idle.hashrate, 0, 'a real 0 hashrate stays 0')
  t.is(idle.balance, 0, 'a real 0 balance stays 0')
  t.is(idle.revenue24h, 0, 'a real 0 revenue is not replaced by the estimate')
})

test('flattenPoolStats - an unreadable stat (NaN) is null, not passed through', (t) => {
  const results = [[{
    ts: '1770000000000',
    stats: [{ poolType: 'f2pool', username: 'u', hashrate: NaN, unsettled: NaN, balance: '0.5', revenue_24h: NaN, estimated_today_income: 0.2 }]
  }]]
  const [pool] = flattenPoolStats(results)

  t.is(pool.hashrate, null)
  t.is(pool.unsettled, null)
  t.is(pool.balance, 0.5, 'a numeric string still counts')
  t.is(pool.revenue24h, 0.2, 'an unreadable revenue_24h falls back to the estimate')
})

test('flattenPoolStats - falls back to the estimate only when revenue_24h is missing', (t) => {
  const results = [[{ ts: '1770000000000', stats: [{ poolType: 'f2pool', username: 'u', estimated_today_income: 0.2 }] }]]
  t.is(flattenPoolStats(results)[0].revenue24h, 0.2)
})

test('calculatePoolsSummary - treats a missing stat as nothing to add', (t) => {
  const summary = calculatePoolsSummary([
    { hashrate: 100, workerCount: 5, balance: 1 },
    { hashrate: null, workerCount: null, balance: null }
  ])
  t.is(summary.totalHashrate, 100)
  t.is(summary.totalWorkers, 5)
  t.is(summary.totalBalance, 1)
})

test('flattenPoolStats - handles error results', (t) => {
  const results = [{ error: 'timeout' }]
  const pools = flattenPoolStats(results)
  t.is(pools.length, 0, 'should be empty')
  t.pass()
})

test('flattenPoolStats - handles non-array input', (t) => {
  const pools = flattenPoolStats(null)
  t.is(pools.length, 0, 'should return empty array')
  t.pass()
})

test('calculatePoolsSummary - calculates totals', (t) => {
  const pools = [
    { hashrate: 100, workerCount: 5, balance: 50000 },
    { hashrate: 200, workerCount: 10, balance: 30000 }
  ]

  const summary = calculatePoolsSummary(pools)
  t.is(summary.poolCount, 2, 'should count pools')
  t.is(summary.totalHashrate, 300, 'should sum hashrate')
  t.is(summary.totalWorkers, 15, 'should sum workers')
  t.is(summary.totalBalance, 80000, 'should sum balance')
  t.pass()
})

test('calculatePoolsSummary - handles empty pools', (t) => {
  const summary = calculatePoolsSummary([])
  t.is(summary.poolCount, 0, 'should be zero')
  t.is(summary.totalHashrate, null, 'nothing reported, so no total rather than a 0')
  t.pass()
})

test('calculatePoolsSummary - a total is null when no pool reported that stat', (t) => {
  const summary = calculatePoolsSummary([
    { hashrate: null, workerCount: null, balance: 0 },
    { hashrate: null, workerCount: null, balance: null }
  ])
  t.is(summary.poolCount, 2)
  t.is(summary.totalHashrate, null, 'no pool reported hashrate: not a dead site')
  t.is(summary.totalWorkers, null)
  t.is(summary.totalBalance, 0, 'a real 0 balance is still a total')
})

test('getPoolBalanceHistory - happy path', async (t) => {
  const mockCtx = withDataProxy({
    conf: {
      orks: [{ rpcPublicKey: 'key1' }]
    },
    net_r0: {
      jRequest: async () => {
        return [{
          ts: '1700006400000',
          transactions: [{
            username: 'user1',
            changed_balance: 0.001,
            mining_extra: { hash_rate: 611000000000000 }
          }]
        }]
      }
    }
  })

  const mockReq = {
    query: { start: 1700000000000, end: 1700100000000, range: '1D' },
    params: {}
  }

  const result = await getPoolBalanceHistory(mockCtx, mockReq, {})
  t.ok(result.log, 'should return log array')
  t.ok(Array.isArray(result.log), 'log should be array')
  t.ok(result.log.length > 0, 'should have entries')
  const entry = result.log[0]
  t.ok(entry.hashrate > 0, 'should include hashrate')
  t.ok(entry.revenue > 0, 'should include revenue')
  t.pass()
})

test('getPoolBalanceHistory - with pool filter', async (t) => {
  let capturedPayload = null
  const mockCtx = withDataProxy({
    conf: { orks: [{ rpcPublicKey: 'key1' }] },
    net_r0: {
      jRequest: async (key, method, payload) => {
        capturedPayload = payload
        return [{
          ts: '1700006400000',
          transactions: [
            { username: 'user1', changed_balance: 0.001 },
            { username: 'user2', changed_balance: 0.002 }
          ]
        }]
      }
    }
  })

  const mockReq = {
    query: { start: 1700000000000, end: 1700100000000 },
    params: { pool: 'user1' }
  }

  const result = await getPoolBalanceHistory(mockCtx, mockReq, {})
  t.ok(result.log, 'should return log array')
  t.is(capturedPayload.query.pool, 'user1', 'should pass pool filter in RPC payload')
  t.pass()
})

test('getPoolBalanceHistory - "all" pool filter returns all pools', async (t) => {
  const mockCtx = withDataProxy({
    conf: { orks: [{ rpcPublicKey: 'key1' }] },
    net_r0: {
      jRequest: async () => {
        return [{
          ts: '1700006400000',
          transactions: [
            { username: 'user1', changed_balance: 0.001 },
            { username: 'user2', changed_balance: 0.002 }
          ]
        }]
      }
    }
  })

  const mockReq = {
    query: { start: 1700000000000, end: 1700100000000 },
    params: { pool: 'all' }
  }

  const result = await getPoolBalanceHistory(mockCtx, mockReq, {})
  t.ok(result.log.length > 0, 'should return entries for all pools')
  t.pass()
})

test('getPoolBalanceHistory - missing start throws', async (t) => {
  const mockCtx = {
    conf: { orks: [] },
    net_r0: { jRequest: async () => ({}) }
  }

  try {
    await getPoolBalanceHistory(mockCtx, { query: { end: 1700100000000 }, params: {} }, {})
    t.fail('should have thrown')
  } catch (err) {
    t.is(err.message, 'ERR_MISSING_START_END', 'should throw missing start/end error')
  }
  t.pass()
})

test('getPoolBalanceHistory - invalid range throws', async (t) => {
  const mockCtx = {
    conf: { orks: [] },
    net_r0: { jRequest: async () => ({}) }
  }

  try {
    await getPoolBalanceHistory(mockCtx, { query: { start: 1700100000000, end: 1700000000000 }, params: {} }, {})
    t.fail('should have thrown')
  } catch (err) {
    t.is(err.message, 'ERR_INVALID_DATE_RANGE', 'should throw invalid range error')
  }
  t.pass()
})

test('getPoolBalanceHistory - empty ork results', async (t) => {
  const mockCtx = withDataProxy({
    conf: { orks: [{ rpcPublicKey: 'key1' }] },
    net_r0: { jRequest: async () => ({}) }
  })

  const result = await getPoolBalanceHistory(mockCtx, { query: { start: 1700000000000, end: 1700100000000 }, params: {} }, {})
  t.ok(result.log, 'should return log array')
  t.is(result.log.length, 0, 'log should be empty')
  t.pass()
})

test('flattenTransactionResults - extracts daily entries from ext-data', (t) => {
  const results = [
    [{
      ts: '1700006400000',
      transactions: [
        { username: 'user1', changed_balance: 0.001, mining_extra: { hash_rate: 500000 } },
        { username: 'user2', changed_balance: 0.002, mining_extra: { hash_rate: 600000 } }
      ]
    }]
  ]
  const entries = flattenTransactionResults(results, 'UTC')
  t.is(entries.length, 1, 'should have 1 daily entry')
  t.ok(entries[0].revenue > 0, 'should have revenue')
  t.ok(entries[0].hashrate > 0, 'should have hashrate')
  t.pass()
})

test('flattenTransactionResults - handles error results', (t) => {
  const results = [{ error: 'timeout' }]
  const entries = flattenTransactionResults(results, 'UTC')
  t.is(entries.length, 0, 'should be empty for errors')
  t.pass()
})

test('groupByBucket - groups by daily bucket', (t) => {
  const entries = [
    { ts: 1700006400000, revenue: 100 },
    { ts: 1700050000000, revenue: 200 },
    { ts: 1700092800000, revenue: 300 }
  ]
  const buckets = groupByBucket(entries, '1D', 'UTC')
  t.ok(typeof buckets === 'object', 'should return object')
  t.ok(Object.keys(buckets).length >= 1, 'should have at least one bucket')
  t.pass()
})

test('groupByBucket - groups by local calendar week/month', (t) => {
  const entries = [
    { ts: Date.UTC(2026, 0, 5), revenue: 100 }, // Monday
    { ts: Date.UTC(2026, 0, 6), revenue: 200 }, // Tuesday, same week
    { ts: Date.UTC(2026, 1, 1), revenue: 300 } // different month
  ]
  const weekly = groupByBucket(entries, '1W', 'UTC')
  t.is(Object.keys(weekly).length, 2, 'first two entries share a week bucket')

  const monthly = groupByBucket(entries, '1M', 'UTC')
  t.is(Object.keys(monthly).length, 2, 'entries split across two month buckets')
  t.pass()
})

test('groupByBucket - handles empty entries', (t) => {
  const buckets = groupByBucket([], '1D', 'UTC')
  t.is(Object.keys(buckets).length, 0, 'should be empty')
  t.pass()
})

test('groupByBucket - handles missing timestamps', (t) => {
  const entries = [
    { revenue: 100 },
    { ts: 1700006400000, revenue: 200 }
  ]
  const buckets = groupByBucket(entries, '1D', 'UTC')
  t.ok(Object.keys(buckets).length >= 1, 'should skip items without ts')
  t.pass()
})

test('localBucketStartTs - dispatches by range', (t) => {
  const ts = Date.UTC(2026, 0, 15, 6)
  t.is(localBucketStartTs(ts, '1D', 'UTC'), Date.UTC(2026, 0, 15), '1D uses day start')
  t.is(localBucketStartTs(ts, '1W', 'UTC'), Date.UTC(2026, 0, 12), '1W uses the Monday-start week')
  t.is(localBucketStartTs(ts, '1M', 'UTC'), Date.UTC(2026, 0, 1), '1M uses month start')
  t.pass()
})

test('getPoolBalanceHistory - timezone param never reinterprets start/end', async (t) => {
  let capturedPayload = null
  const mockCtx = withDataProxy({
    conf: { orks: [{ rpcPublicKey: 'key1' }] },
    net_r0: {
      jRequest: async (key, method, payload) => {
        capturedPayload = payload
        return [{ ts: '1700006400000', transactions: [] }]
      }
    }
  })

  const mockReq = {
    query: { start: Date.UTC(2026, 0, 5), end: Date.UTC(2026, 0, 6), range: '1D', timezone: 'America/New_York' },
    params: {}
  }

  await getPoolBalanceHistory(mockCtx, mockReq, {})
  t.is(capturedPayload.query.start, Date.UTC(2026, 0, 5), 'start is a true UTC instant, same as export')
  t.is(capturedPayload.query.end, Date.UTC(2026, 0, 6), 'end is a true UTC instant, same as export')
  t.pass()
})

test('flattenPoolHashrateHistory - extracts timestamped hashrate samples', (t) => {
  const results = [
    [
      {
        ts: 'undefined',
        hashrateHistory: [
          { poolType: 'f2pool', ts: '1770000000000', username: 'a', hashrate: 1e6 },
          { poolType: 'ocean', ts: 1770000300000, username: 'b', hashrate: 2e6 },
          { poolType: 'f2pool', username: 'c', hashrate: 3e6 }, // no ts
          null
        ]
      },
      { ts: 1770000600000 }, // no hashrateHistory
      { hashrateHistory: [] }
    ],
    { error: 'ERR_ORK_DOWN' },
    null
  ]

  const samples = flattenPoolHashrateHistory(results)
  t.is(samples.length, 2, 'should keep only valid samples')
  t.is(samples[0].ts, 1770000000000, 'should coerce string timestamps')
  t.is(samples[1].username, 'b')
  t.pass()
})

test('flattenPoolHashrateHistory - handles non-array input', (t) => {
  t.alike(flattenPoolHashrateHistory(null), [])
  t.alike(flattenPoolHashrateHistory(undefined), [])
  t.pass()
})

test('resolvePoolHashrateForBuckets - averages per account then sums accounts', async (t) => {
  let capturedPayload = null
  const mockCtx = withDataProxy({
    conf: { orks: [{ rpcPublicKey: 'key1' }] },
    net_r0: {
      jRequest: async (key, method, payload) => {
        capturedPayload = payload
        return [{
          ts: 'undefined',
          hashrateHistory: [
            { poolType: 'f2pool', ts: 1770000060000, username: 'a', hashrate: 100e6 },
            { poolType: 'f2pool', ts: 1770000360000, username: 'a', hashrate: 300e6 },
            { poolType: 'ocean', ts: 1770000360000, username: 'b', hashrate: 50e6 },
            { poolType: 'f2pool', ts: 1770003660000, username: 'a', hashrate: 500e6 }
          ]
        }]
      }
    }
  })

  const buckets = [
    { ts: 1770000000000, startTs: 1770000000000, endTs: 1770003599999 },
    { ts: 1770003600000, startTs: 1770003600000, endTs: 1770007199999 },
    { ts: 1770007200000, startTs: 1770007200000, endTs: 1770010799999 }
  ]
  const byBucket = await resolvePoolHashrateForBuckets(mockCtx, {
    start: 1770000000000, end: 1770010800000, buckets
  })

  t.is(capturedPayload.type, WORKER_TYPES.MINERPOOL, 'should query minerpool workers')
  t.is(capturedPayload.query.key, 'hashrate-history', 'should read hashrate history samples')
  t.is(byBucket.get(1770000000000), 250, 'avg of a (200e6) plus b (50e6), in MH/s')
  t.is(byBucket.get(1770003600000), 500, 'single sample bucket')
  t.is(byBucket.get(1770007200000), null, 'bucket without samples is null')
  t.pass()
})

test('resolvePoolHashrateForBuckets - unsorted buckets and boundary samples', async (t) => {
  const mockCtx = withDataProxy({
    conf: { orks: [{ rpcPublicKey: 'key1' }] },
    net_r0: {
      jRequest: async () => [{
        hashrateHistory: [
          { poolType: 'f2pool', ts: 1770000000000, username: 'a', hashrate: 100e6 }, // == startTs
          { poolType: 'f2pool', ts: 1770003599999, username: 'a', hashrate: 300e6 }, // == endTs
          { poolType: 'f2pool', ts: 1770003600000, username: 'a', hashrate: 900e6 } // next bucket
        ]
      }]
    }
  })

  const buckets = [
    { ts: 1770003600000, startTs: 1770003600000, endTs: 1770007199999 },
    { ts: 1770000000000, startTs: 1770000000000, endTs: 1770003599999 }
  ]
  const byBucket = await resolvePoolHashrateForBuckets(mockCtx, {
    start: 1770000000000, end: 1770007200000, buckets
  })

  t.is(byBucket.get(1770000000000), 200, 'window is inclusive of both bounds')
  t.is(byBucket.get(1770003600000), 900, 'boundary sample lands in the later bucket')
  t.pass()
})

test('resolvePoolHashrateForBuckets - empty buckets or failed orks degrade to null/empty', async (t) => {
  const failingCtx = withDataProxy({
    conf: { orks: [{ rpcPublicKey: 'key1' }] },
    net_r0: { jRequest: async () => { throw new Error('ERR_ORK_DOWN') } }
  })

  const noBuckets = await resolvePoolHashrateForBuckets(failingCtx, {
    start: 1, end: 2, buckets: []
  })
  t.is(noBuckets.size, 0, 'no buckets yields an empty map without an RPC call')

  const buckets = [{ ts: 1770000000000, startTs: 1770000000000, endTs: 1770003599999 }]
  const byBucket = await resolvePoolHashrateForBuckets(failingCtx, {
    start: 1770000000000, end: 1770003600000, buckets
  })
  t.is(byBucket.get(1770000000000), null, 'a failed ork yields null buckets, not a crash')
  t.pass()
})

test('getPoolThingConfig - thing not found when no rack or info', async (t) => {
  const mockCtx = withDataProxy({
    conf: { orks: [{ rpcPublicKey: 'key1' }] },
    net_r0: {
      jRequest: async (key, method) => {
        if (method === RPC_METHODS.LIST_THINGS) return []
        return []
      }
    }
  })

  const mockReq = { params: { id: 'thing-1' } }

  try {
    await getPoolThingConfig(mockCtx, mockReq)
    t.fail('should have thrown ERR_THING_NOT_FOUND')
  } catch (err) {
    t.is(err.message, 'ERR_THING_NOT_FOUND', 'should throw when thing missing rack/info')
  }
  t.pass()
})

test('getPoolThingConfig - miner thing returns poolConfig and overriddenConfig 0', async (t) => {
  const mockCtx = withDataProxy({
    conf: { orks: [{ rpcPublicKey: 'key1' }] },
    net_r0: {
      jRequest: async (key, method, params) => {
        if (method === RPC_METHODS.LIST_THINGS && params?.query?.id) {
          return [{ id: 'miner-1', rack: 'miner-am-s19xp', info: { container: 'unit-1', poolConfig: 'cfg1' } }]
        }
        return []
      }
    }
  })

  const mockReq = { params: { id: 'miner-1' } }
  const result = await getPoolThingConfig(mockCtx, mockReq)

  t.ok(result, 'should return result')
  t.is(result.poolConfig, 'cfg1', 'should return poolConfig from info')
  t.is(result.overriddenConfig, 0, 'should not fetch miners for miner thing')
  t.pass()
})

test('getPoolThingConfig - maintenance container returns overriddenConfig 0', async (t) => {
  const mockCtx = withDataProxy({
    conf: { orks: [{ rpcPublicKey: 'key1' }] },
    net_r0: {
      jRequest: async (key, method, params) => {
        if (method === RPC_METHODS.LIST_THINGS && params?.query?.id) {
          return [{ id: 'container-1', rack: 'container-x', info: { container: MINER_CATEGORIES.MAINTENANCE, poolConfig: 'cfg2' } }]
        }
        return []
      }
    }
  })

  const mockReq = { params: { id: 'container-1' } }
  const result = await getPoolThingConfig(mockCtx, mockReq)

  t.is(result.poolConfig, 'cfg2', 'should return poolConfig')
  t.is(result.overriddenConfig, 0, 'should not fetch miners for maintenance container')
  t.pass()
})

test('getPoolThingConfig - container thing returns overriddenConfig count', async (t) => {
  const mockCtx = withDataProxy({
    conf: { orks: [{ rpcPublicKey: 'key1' }] },
    net_r0: {
      jRequest: async (key, method, params) => {
        if (method === RPC_METHODS.LIST_THINGS && params?.query?.id) {
          return [{ id: 'container-1', rack: 'container-unit-a', info: { container: 'unit-a', poolConfig: 'shared-cfg' } }]
        }
        if (method === RPC_METHODS.LIST_THINGS && params?.query?.tags) {
          return [
            { id: 'm1', info: { poolConfig: 'shared-cfg' } },
            { id: 'm2', info: { poolConfig: 'shared-cfg' } },
            { id: 'm3', info: { poolConfig: 'other-cfg' } },
            { id: 'm4', info: { poolConfig: 'other-cfg' } }
          ]
        }
        return []
      }
    }
  })

  const mockReq = { params: { id: 'container-1' } }
  const result = await getPoolThingConfig(mockCtx, mockReq)

  t.is(result.poolConfig, 'shared-cfg', 'should return container poolConfig')
  t.is(result.overriddenConfig, 2, 'should count miners with same poolConfig')
  t.pass()
})

test('getPoolThingConfig - counts overridden miners beyond the single-page limit', async (t) => {
  const TOTAL_MINERS = 150
  const mockCtx = withDataProxy({
    conf: { orks: [{ rpcPublicKey: 'key1' }] },
    net_r0: {
      jRequest: async (key, method, params) => {
        if (method !== RPC_METHODS.LIST_THINGS) return []
        if (params?.query?.id) {
          return [{ id: 'container-1', rack: 'container-unit-a', info: { container: 'unit-a', poolConfig: 'shared-cfg' } }]
        }
        if (params?.query?.tags) {
          const offset = params.offset || 0
          const remaining = TOTAL_MINERS - offset
          const pageSize = Math.max(0, Math.min(params.limit, remaining))
          return Array.from({ length: pageSize }, (_, i) => ({ id: `m${offset + i}`, info: { poolConfig: 'other-cfg' } }))
        }
        return []
      }
    }
  })

  const mockReq = { params: { id: 'container-1' } }
  const result = await getPoolThingConfig(mockCtx, mockReq)

  t.is(result.overriddenConfig, TOTAL_MINERS, 'should count all overridden miners, not capped at a single page')
  t.pass()
})

test('getPoolThingConfig - container with no poolConfig returns null and zero overriden', async (t) => {
  const mockCtx = withDataProxy({
    conf: { orks: [{ rpcPublicKey: 'key1' }] },
    net_r0: {
      jRequest: async (key, method, params) => {
        if (method === RPC_METHODS.LIST_THINGS && params?.query?.id) {
          return [{ id: 'container-2', rack: 'container-unit-b', info: { container: 'unit-b' } }]
        }
        if (method === RPC_METHODS.LIST_THINGS && params?.type === WORKER_TYPES.MINER) {
          return []
        }
        return []
      }
    }
  })

  const mockReq = { params: { id: 'container-2' } }
  const result = await getPoolThingConfig(mockCtx, mockReq)

  t.is(result.poolConfig, null, 'should return null when no poolConfig')
  t.is(result.overriddenConfig, 0, 'should be 0 when no miners match')
  t.pass()
})

// --- getPoolStatsContainers ---

test('getPoolStatsContainers - returns container stats with overriddenConfig', async (t) => {
  const mockCtx = withDataProxy({
    conf: { orks: [{ rpcPublicKey: 'key1' }] },
    net_r0: {
      jRequest: async (key, method, params) => {
        if (method !== 'listThings') return []
        if (params?.query?.tags?.$in?.includes('t-container')) {
          return [
            { info: { container: 'unit-a', poolConfig: 'shared-cfg' } },
            { info: { container: 'unit-b', poolConfig: 'other-cfg' } }
          ]
        }
        if (params?.query?.['info.container']?.$in) {
          return [
            { info: { container: 'unit-a', poolConfig: 'shared-cfg' } },
            { info: { container: 'unit-a', poolConfig: 'other-cfg' } },
            { info: { container: 'unit-b', poolConfig: 'other-cfg' } }
          ]
        }
        return []
      }
    }
  })

  const result = await getPoolStatsContainers(mockCtx, {})

  t.ok(Array.isArray(result), 'should return array')
  t.is(result.length, 2, 'should return one entry per container')
  const unitA = result.find(r => r.container === 'unit-a')
  const unitB = result.find(r => r.container === 'unit-b')
  t.ok(unitA, 'should have unit-a')
  t.ok(unitB, 'should have unit-b')
  t.is(unitA.overriddenConfig, 1, 'unit-a should have 1 miner with overridden config')
  t.is(unitB.overriddenConfig, 0, 'unit-b should have 0 overridden')
  t.pass()
})

test('getPoolStatsContainers - counts overridden miners beyond the single-page limit', async (t) => {
  const TOTAL_MINERS = 150
  const mockCtx = withDataProxy({
    conf: { orks: [{ rpcPublicKey: 'key1' }] },
    net_r0: {
      jRequest: async (key, method, params) => {
        if (method !== 'listThings') return []
        if (params?.query?.tags?.$in?.includes('t-container')) {
          return [{ info: { container: 'unit-a', poolConfig: 'shared-cfg' } }]
        }
        if (params?.query?.['info.container']?.$in) {
          const offset = params.offset || 0
          const remaining = TOTAL_MINERS - offset
          const pageSize = Math.max(0, Math.min(params.limit, remaining))
          return Array.from({ length: pageSize }, (_, i) => ({ info: { container: 'unit-a', poolConfig: 'other-cfg' } }))
        }
        return []
      }
    }
  })

  const result = await getPoolStatsContainers(mockCtx, {})

  t.is(result.length, 1, 'should return one entry')
  t.is(result[0].overriddenConfig, TOTAL_MINERS, 'should count all overridden miners, not capped at a single page')
  t.pass()
})

test('getPoolStatsContainers - container without poolConfig returns overriddenConfig 0', async (t) => {
  const mockCtx = withDataProxy({
    conf: { orks: [{ rpcPublicKey: 'key1' }] },
    net_r0: {
      jRequest: async (key, method, params) => {
        if (method !== 'listThings') return []
        if (params?.query?.tags?.$in?.includes('t-container')) {
          return [
            { info: { container: 'unit-a' } },
            { info: { container: 'unit-b', poolConfig: 'cfg' } }
          ]
        }
        if (params?.query?.['info.container']?.$in) {
          return [{ info: { container: 'unit-b', poolConfig: 'cfg' } }]
        }
        return []
      }
    }
  })

  const result = await getPoolStatsContainers(mockCtx, {})

  t.is(result.length, 2, 'should return two entries')
  const unitA = result.find(r => r.container === 'unit-a')
  const unitB = result.find(r => r.container === 'unit-b')
  t.is(unitA.overriddenConfig, 0, 'container without poolConfig should have overriddenConfig 0')
  t.is(unitB.overriddenConfig, 0, 'unit-b with no overrides should be 0')
  t.pass()
})

test('getPoolStatsContainers - empty containers returns empty array', async (t) => {
  const mockCtx = withDataProxy({
    conf: { orks: [{ rpcPublicKey: 'key1' }] },
    net_r0: {
      jRequest: async (key, method) => {
        if (method === 'listThings') return []
        return []
      }
    }
  })

  const result = await getPoolStatsContainers(mockCtx, {})

  t.ok(Array.isArray(result), 'should return array')
  t.is(result.length, 0, 'should be empty')
  t.pass()
})

test('getPoolStatsContainers - handles empty containers from RPC', async (t) => {
  const mockCtx = withDataProxy({
    conf: { orks: [{ rpcPublicKey: 'key1' }] },
    net_r0: {
      jRequest: async (key, method) => {
        if (method === 'listThings') return []
        return []
      }
    }
  })

  const result = await getPoolStatsContainers(mockCtx, {})

  t.ok(Array.isArray(result), 'should return array')
  t.is(result.length, 0, 'should be empty when no containers')
  t.pass()
})
