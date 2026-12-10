'use strict'

const { createMockCtxWithOrks } = require('./mockHelpers')

const HBM_BLOCK = {
  location: 'acme.container',
  tanks: [
    { number: 1, type: 'canaan', positions: 150 },
    { number: 2, type: 'whatsminer', positions: 150 }
  ],
  brands: { av: 'canaan', wm: 'whatsminer' },
  models: {
    hashboard: ['A3197', 'M66S'],
    controller: ['CB-AVA', 'CB6V2'],
    psu: ['PS273A']
  }
}

const WO_RACK = 'inventory-work_order-rack-x'
const RACKS = {
  psu: 'inventory-miner_part-psu-rack-1',
  hashboard: 'inventory-miner_part-hashboard-rack-1',
  controller: 'inventory-miner_part-controller-rack-1'
}

const userMeta = (email = 'op@test') => ({
  _info: { authToken: 'tok', user: { metadata: { email } } }
})

function part (kind, id, info = {}, extra = {}) {
  return {
    id,
    code: `${kind.toUpperCase()}-${id}`,
    type: `inventory-miner_part-${kind}`,
    rack: RACKS[kind],
    tags: ['t-inventory', 't-inventory-miner_part', `t-inventory-miner_part-${kind}`, `id-${id}`],
    info: { location: 'site.warehouse', status: 'ok_brand_new', ...info },
    ...extra
  }
}

function matches (thing, query) {
  return Object.entries(query).every(([key, cond]) => {
    if (key === '$or') return cond.some(sub => matches(thing, sub))
    if (key === '$and') return cond.every(sub => matches(thing, sub))
    if (key === '$nor') return !cond.some(sub => matches(thing, sub))
    const value = key.split('.').reduce((acc, k) => {
      if (Array.isArray(acc)) return acc.flatMap(item => (item == null ? [] : item[k]))
      return acc == null ? undefined : acc[k]
    }, thing)
    if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
      if ('$in' in cond) return Array.isArray(value) ? value.some(v => cond.$in.includes(v)) : cond.$in.includes(value)
      if ('$ne' in cond) return value !== cond.$ne
      if ('$regex' in cond) return typeof value === 'string' && new RegExp(cond.$regex, cond.$options).test(value)
      return false
    }
    return Array.isArray(value) ? value.includes(cond) : value === cond
  })
}

// A small stand-in for the ork: things are filtered by the query the handler
// sends, pushed actions are recorded, and rack refusals can be scripted.
function buildHbmCtx ({ things = [], hbm = HBM_BLOCK, confReply, callErrors = {}, pushErrors = {} } = {}) {
  const pushed = []
  const outcomes = []
  const calls = []
  const handler = async (_key, method, params) => {
    calls.push({ method, params })
    if (method === 'getWrkConf') {
      if (confReply) return confReply()
      return hbm ? [{ hbm }] : []
    }
    if (method === 'listThings') {
      const found = things.filter(thing => matches(thing, params.query || {}))
      const offset = params.offset ?? 0
      return structuredClone(found.slice(offset, params.limit != null ? offset + params.limit : undefined))
    }
    if (method === 'getThingsCount') return things.filter(thing => matches(thing, params.query || {})).length
    if (method === 'pushAction') {
      pushed.push(params)
      const call = params.params[0]
      const target = call.id
      if (pushErrors[target]) {
        outcomes.push(undefined)
        return { id: null, errors: [pushErrors[target]] }
      }
      const scripted = callErrors[target]
      const error = typeof scripted === 'function' ? scripted(call) : scripted
      outcomes.push(error)
      const thing = things.find(candidate => candidate.id === target)
      if (!error && thing && params.action === 'updateThing') thing.info = { ...thing.info, ...call.info }
      return { id: pushed.length, errors: [] }
    }
    if (method === 'getActionsBatch') {
      return params.ids.map(id => {
        const push = pushed[id - 1]
        const target = push.params[0].id
        const error = outcomes[id - 1]
        return { type: 'done', action: { targets: { [push.params[0].rackId]: { calls: [{ id: target, ...(error ? { error } : {}) }] } } } }
      })
    }
    return null
  }
  const ctx = createMockCtxWithOrks([{ rpcPublicKey: 'k' }], handler)
  ctx.authLib = { getTokenPerms: async () => ({ permissions: ['inventory:rw', 'work_order:rw', 'actions:rw'] }) }
  ctx._workOrderRackId = WO_RACK
  return {
    ctx,
    pushed,
    calls,
    updates: () => pushed.filter(p => p.action === 'updateThing').map(p => p.params[0]),
    registered: () => pushed.filter(p => p.action === 'registerThing').map(p => p.params[0]),
    workOrder: () => pushed.filter(p => p.action === 'registerThing' && p.params[0].rackId === WO_RACK).map(p => p.params[0])[0]
  }
}

async function rejects (t, promise, code, statusCode = 400) {
  try {
    await promise
    t.fail(`expected ${code}`)
  } catch (err) {
    t.is(err.message, code)
    t.is(err.statusCode, statusCode)
  }
}

module.exports = { HBM_BLOCK, WO_RACK, RACKS, userMeta, part, buildHbmCtx, rejects }
