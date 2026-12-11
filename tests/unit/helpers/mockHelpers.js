'use strict'

const async = require('async')

const buildDataProxy = (orks = [], jRequestImpl = async () => ({})) => {
  const eachLimit = async (method, params, errorHandler = null) => {
    const results = []
    await async.eachLimit(orks, 2, async (store) => {
      try {
        const res = await jRequestImpl(store.rpcPublicKey, method, params, {})
        if (errorHandler) errorHandler(res, results)
        else results.push(res)
      } catch (err) {
        if (errorHandler) errorHandler({ error: err.message }, results)
        else results.push({ error: err.message })
      }
    })
    return results
  }

  const mapLimit = async (method, params) => {
    return async.mapLimit(orks, 2, async (store) => {
      return jRequestImpl(store.rpcPublicKey, method, params, {})
    })
  }

  const mapAllPages = async (method, params, pageLimit = 100) => {
    return async.mapLimit(orks, 2, async (store) => {
      const allItems = []
      let offset = 0
      while (true) {
        const batch = await jRequestImpl(store.rpcPublicKey, method, { ...params, limit: pageLimit, offset }, {})
        if (!Array.isArray(batch) || batch.length === 0) break
        allItems.push(...batch)
        if (batch.length < pageLimit) break
        offset += pageLimit
      }
      return allItems
    })
  }

  return {
    requestData: eachLimit,
    requestDataMap: mapLimit,
    requestDataAllPages: mapAllPages
  }
}

// Defaults featureConfig.lockedTimezone to 'UTC' unless the test sets its own, since
// resolveTimezone now falls back to it (then LOCKED_TIMEZONE_DEFAULT) whenever a test
// doesn't pass `timezone` explicitly - without this default, every mock ctx would
// silently pick up LOCKED_TIMEZONE_DEFAULT ('America/Campo_Grande') and shift response
// ts / day-bucketed values in tests that were never about timezones at all.
const withDataProxy = (ctx) => {
  const orks = ctx.conf?.orks || []
  const jRequestImpl = ctx.net_r0?.jRequest || (async () => ({}))
  return {
    ...ctx,
    conf: {
      ...ctx.conf,
      featureConfig: {
        lockedTimezone: 'UTC',
        ...ctx.conf?.featureConfig
      }
    },
    dataProxy: buildDataProxy(orks, jRequestImpl)
  }
}

const createMockCtxWithOrks = (orks = [{ rpcPublicKey: 'key1' }], jRequestImpl = async () => ({})) => {
  return withDataProxy({
    conf: { orks, featureConfig: {} },
    net_r0: { jRequest: jRequestImpl },
    globalDataLib: { getGlobalData: async () => [{}] }
  })
}

const createMockCtxWithOrksAndNet = (orks, netImpl) => {
  return {
    conf: {
      orks
    },
    net_r0: netImpl
  }
}

const createMockAuthCtx = (authLib = {}, userService = {}, globalDataLib = {}) => {
  return {
    authLib,
    userService,
    globalDataLib,
    auth_a0: {
      conf: {
        roles: {},
        roleManagement: {}
      }
    }
  }
}

const createMockUserInfo = (userId = 'user123', email = 'user@example.com', roles = '["user"]') => {
  return {
    _info: {
      user: {
        userId,
        metadata: {
          email,
          roles
        }
      },
      authToken: 'test-token'
    }
  }
}

const createMockReq = (query = {}, body = {}, userInfo = null) => {
  const req = {
    query,
    body
  }
  if (userInfo) {
    req._info = userInfo
  }
  return req
}

const createMockReqWithUser = (query = {}, body = {}, userId = 'user123', email = 'user@example.com', roles = '["user"]') => {
  return {
    query,
    body,
    _info: {
      user: {
        userId,
        metadata: {
          email,
          roles
        }
      },
      authToken: 'test-token'
    }
  }
}

const createMockAuthCtxWithRoles = (roles = { admin: {} }, roleManagement = { admin: ['admin', 'user'] }) => {
  return {
    auth_a0: {
      conf: {
        roles,
        roleManagement
      }
    }
  }
}

const createMockUserCtx = (userService = {}, authCtx = null) => {
  const baseCtx = { userService }
  if (authCtx) {
    return { ...baseCtx, ...authCtx }
  }
  return { ...baseCtx, ...createMockAuthCtxWithRoles() }
}

const createRoutesForTest = (routesPath) => {
  const mockCtx = {}
  return require(routesPath)(mockCtx)
}

// Loads a WO handler module against a copy of lib/work.orders that polls the
// ork every 1ms, so a test can let assertActionsExecuted run out of attempts.
function requireWithFastActionPolling (modulePath) {
  const constants = require('../../../workers/lib/constants')
  const libPath = require.resolve('../../../workers/lib/server/lib/work.orders')
  const target = require.resolve(modulePath)
  const waitMs = constants.WORK_ORDER_ACTION_WAIT_MS
  const cached = { lib: require.cache[libPath], target: require.cache[target] }
  constants.WORK_ORDER_ACTION_WAIT_MS = 1
  delete require.cache[libPath]
  delete require.cache[target]
  try {
    return require(target)
  } finally {
    constants.WORK_ORDER_ACTION_WAIT_MS = waitMs
    require.cache[libPath] = cached.lib
    require.cache[target] = cached.target
  }
}

// The parts of a worker ctx cachedRoute reads: a 30s LRU (the default bucket)
// backed by a Map, and the request queue.
function createMockRouteCache () {
  const store = new Map()
  return {
    lru_30s: {
      get: (key) => store.get(key),
      set: (key, value) => { store.set(key, value) },
      cache: { get keys () { return [...store.keys()] }, remove: (key) => store.delete(key) }
    },
    queuedRequests: new Map()
  }
}

module.exports = {
  requireWithFastActionPolling,
  createMockRouteCache,
  buildDataProxy,
  withDataProxy,
  createMockCtxWithOrks,
  createMockCtxWithOrksAndNet,
  createMockAuthCtx,
  createMockUserInfo,
  createMockReq,
  createMockReqWithUser,
  createMockAuthCtxWithRoles,
  createMockUserCtx,
  createRoutesForTest
}
