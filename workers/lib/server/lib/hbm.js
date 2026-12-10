'use strict'

const {
  MINER_PART_THING_TYPE,
  SPARE_PART_SCOPES,
  WORK_ORDER_HBM_DEVICE_TYPES,
  HBM_VENDOR_EXEMPT_PART_TYPES,
  HBM_CONFIG_CACHE_MS,
  IN_OPERATION_STATUS,
  FAULTY_STATUS
} = require('../../constants')
const { flattenRpcResults, escapeRegex } = require('../../utils')

const MINER_PART_TAG = `t-${MINER_PART_THING_TYPE}`

const SEAT_RX = /^([1-9]\d*)_([1-9]\d*)$/

const normalize = (value) => String(value).trim().toLowerCase()

function badRequest (code) {
  const err = new Error(code)
  err.statusCode = 400
  return err
}

function _flattenConfigs (res) {
  const flat = []
  const walk = (value) => {
    if (Array.isArray(value)) value.forEach(walk)
    else if (value && typeof value === 'object') flat.push(value)
  }
  walk(res)
  return flat
}

function _normalizeConfig (raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.location !== 'string' || !Array.isArray(raw.tanks)) return null

  const tanks = raw.tanks
    .filter(tank => Number.isSafeInteger(tank?.number) && Number.isSafeInteger(tank?.positions) && tank.positions > 0)
    .map(tank => ({ number: tank.number, type: tank.type, positions: tank.positions }))
    .sort((a, b) => a.number - b.number)
  if (!tanks.length) return null

  const brands = {}
  for (const [brand, tankType] of Object.entries(raw.brands || {})) brands[normalize(brand)] = tankType

  const models = {}
  for (const kind of WORK_ORDER_HBM_DEVICE_TYPES) {
    const list = Array.isArray(raw.models?.[kind]) ? raw.models[kind] : []
    models[kind] = list.filter(model => typeof model === 'string' && model.trim()).map(model => model.trim())
  }

  return { location: raw.location, tanks, brands, models }
}

async function getHbmConfig (ctx) {
  const cached = ctx._hbmConfig
  if (cached && Date.now() - cached.ts < HBM_CONFIG_CACHE_MS) return cached.value

  let answers = []
  try {
    const res = await ctx.dataProxy.requestDataMap('getWrkConf', {
      type: MINER_PART_THING_TYPE,
      fields: { hbm: 1 }
    })
    answers = _flattenConfigs(res)
  } catch (err) {
    answers = []
  }
  if (!answers.length && cached?.value) return cached.value

  const value = _normalizeConfig(answers.find(conf => conf.hbm)?.hbm)
  ctx._hbmConfig = { ts: Date.now(), value }
  return value
}

function partKind (thing) {
  const type = String(thing?.type || '')
  if (!type.startsWith(`${MINER_PART_THING_TYPE}-`)) return null
  const kind = type.slice(MINER_PART_THING_TYPE.length + 1)
  return WORK_ORDER_HBM_DEVICE_TYPES.includes(kind) ? kind : null
}

function seatOf (thing) {
  const pos = thing?.info?.pos
  return pos === undefined || pos === null || pos === '' ? null : pos
}

function isSeated (hbm, thing) {
  return Boolean(hbm && thing?.info?.location === hbm.location && parseSeat(hbm, seatOf(thing)))
}

function isAttached (thing) {
  const info = thing?.info || {}
  return Boolean(info.parentDeviceId || info.parentDeviceCode || info.parentDeviceSN)
}

function isHbmModel (hbm, kind, model) {
  if (!hbm || !kind || typeof model !== 'string') return false
  const wanted = normalize(model)
  return (hbm.models[kind] || []).some(m => normalize(m) === wanted)
}

function isHbmPart (hbm, thing) {
  const kind = partKind(thing)
  if (!hbm || !kind) return false
  return thing.info?.location === hbm.location || isHbmModel(hbm, kind, thing.info?.subType)
}

function parseSeat (hbm, pos) {
  const match = typeof pos === 'string' ? SEAT_RX.exec(pos) : null
  if (!match) return null
  const number = Number(match[1])
  const position = Number(match[2])
  const tank = hbm.tanks.find(t => t.number === number)
  if (!tank || !Number.isSafeInteger(position) || position > tank.positions) return null
  return { tank, position }
}

function assertSeatFits (hbm, part, pos) {
  const kind = partKind(part)
  if (!kind) throw badRequest('ERR_PART_POS_NOT_ALLOWED')
  const seat = parseSeat(hbm, pos)
  if (!seat) throw badRequest('ERR_PART_POS_INVALID')
  if (HBM_VENDOR_EXEMPT_PART_TYPES.includes(kind)) return
  const brand = part.info?.parentDeviceModel
  const tankType = typeof brand === 'string' ? hbm.brands[normalize(brand)] : undefined
  if (tankType !== seat.tank.type) throw badRequest('ERR_PART_TANK_VENDOR_MISMATCH')
}

async function listSeatHolders (ctx, hbm, kind, seats) {
  if (!seats.length) return []
  const results = await ctx.dataProxy.requestData('listThings', {
    query: {
      type: `${MINER_PART_THING_TYPE}-${kind}`,
      'info.location': hbm.location,
      'info.pos': { $in: seats }
    },
    limit: seats.length * 2 + 10
  })
  if (results.some(res => res && !Array.isArray(res) && res.error)) {
    const err = new Error('ERR_TANK_OCCUPANCY_UNAVAILABLE')
    err.statusCode = 503
    throw err
  }
  return flattenRpcResults(results)
}

async function assertPlacementsFree (ctx, hbm, placements) {
  const wanted = new Map()
  for (const { part, pos } of placements) {
    assertSeatFits(hbm, part, pos)
    const kind = partKind(part)
    const seats = wanted.get(kind) || new Map()
    if (seats.has(pos)) throw badRequest('ERR_WO_TANK_POSITION_DUPLICATE')
    seats.set(pos, part.id)
    wanted.set(kind, seats)
  }

  for (const [kind, seats] of wanted) {
    const holders = await listSeatHolders(ctx, hbm, kind, [...seats.keys()])
    if (holders.some(holder => holder.id !== seats.get(holder.info?.pos))) {
      throw badRequest('ERR_PART_POS_OCCUPIED')
    }
  }
}

function resolveTankMove (hbm, thing, toLocation, pos, status) {
  if (!hbm || toLocation == null) return null
  const kind = partKind(thing)
  if (!kind) {
    if (toLocation === hbm.location) throw badRequest('ERR_WO_TANK_MINER_NOT_ALLOWED')
    return null
  }
  const seat = pos === undefined || pos === null || pos === '' ? null : pos
  if (toLocation === hbm.location) {
    if (seat === null) throw badRequest('ERR_WO_TANK_PLACEMENT_REQUIRED')
    if (isAttached(thing)) throw badRequest('ERR_WO_TANK_ATTACHED_PART_NOT_ALLOWED')
  } else if (thing.info?.location !== hbm.location) {
    return null
  }
  return tankMove(hbm, thing, toLocation, seat, status)
}

function tankMove (hbm, part, toLocation, pos, status) {
  const fromPos = part.info?.location === hbm.location ? seatOf(part) : null
  const wasInTank = part.info?.location === hbm.location
  const entersTank = toLocation === hbm.location

  if (entersTank) {
    return {
      entersTank,
      fromPos,
      toPos: pos,
      status: status ?? (wasInTank ? null : IN_OPERATION_STATUS),
      info: { pos }
    }
  }
  return {
    entersTank,
    fromPos,
    toPos: null,
    status: status ?? (wasInTank ? FAULTY_STATUS : null),
    info: wasInTank ? { pos: null } : {}
  }
}

function scopeClause (hbm, scope) {
  if (!hbm) return scope === SPARE_PART_SCOPES.HBM ? { id: { $in: [] } } : null

  const byModel = Object.entries(hbm.models)
    .filter(([, models]) => models.length)
    .map(([kind, models]) => ({
      type: `${MINER_PART_THING_TYPE}-${kind}`,
      'info.subType': { $regex: `^\\s*(${models.map(escapeRegex).join('|')})\\s*$`, $options: 'i' }
    }))
  const hbmPart = {
    tags: MINER_PART_TAG,
    $or: [{ 'info.location': hbm.location }, ...byModel]
  }
  return scope === SPARE_PART_SCOPES.HBM ? hbmPart : { $nor: [hbmPart] }
}

const _viewPart = (thing, kind) => ({
  id: thing.id,
  code: thing.code ?? null,
  rack: thing.rack ?? null,
  type: kind,
  model: thing.info?.subType ?? null,
  serialNum: thing.info?.serialNum ?? null,
  macAddress: thing.info?.macAddress ?? null,
  status: thing.info?.status ?? null,
  pos: seatOf(thing)
})

function buildContainerView (hbm, things) {
  const tanks = hbm.tanks.map(tank => ({
    number: tank.number,
    type: tank.type,
    positions: tank.positions,
    occupied: Object.fromEntries(WORK_ORDER_HBM_DEVICE_TYPES.map(kind => [kind, 0])),
    seats: Array.from({ length: tank.positions }, (_, i) => ({
      position: i + 1,
      pos: `${tank.number}_${i + 1}`,
      ...Object.fromEntries(WORK_ORDER_HBM_DEVICE_TYPES.map(kind => [kind, null]))
    }))
  }))
  const byNumber = new Map(tanks.map(tank => [tank.number, tank]))
  const unplaced = []

  const sorted = [...things].sort((a, b) => String(a.id).localeCompare(String(b.id)))
  for (const thing of sorted) {
    const kind = partKind(thing)
    if (!kind || thing.info?.location !== hbm.location) continue
    const seat = parseSeat(hbm, seatOf(thing))
    const tank = seat && byNumber.get(seat.tank.number)
    const row = tank?.seats[seat.position - 1]
    if (!row || row[kind]) {
      unplaced.push(_viewPart(thing, kind))
      continue
    }
    row[kind] = _viewPart(thing, kind)
    tank.occupied[kind]++
  }

  return { location: hbm.location, tanks, unplaced }
}

async function assertRegistrationsFit (ctx, parts) {
  const hbm = await getHbmConfig(ctx)
  if (!hbm) return

  const placements = []
  for (const { id, deviceType, info } of parts) {
    const thing = { id, type: `${MINER_PART_THING_TYPE}-${deviceType}`, info }
    const inTank = info.location === hbm.location
    if (!partKind(thing)) {
      if (inTank) throw badRequest('ERR_WO_TANK_MINER_NOT_ALLOWED')
      continue
    }
    const pos = seatOf({ info })
    if (inTank && pos === null) throw badRequest('ERR_WO_TANK_PLACEMENT_REQUIRED')
    if (inTank && isAttached(thing)) throw badRequest('ERR_WO_TANK_ATTACHED_PART_NOT_ALLOWED')
    if (!inTank && pos !== null) throw badRequest('ERR_PART_POS_NOT_ALLOWED')
    if (inTank) placements.push({ part: thing, pos })
  }
  if (placements.length) await assertPlacementsFree(ctx, hbm, placements)
}

module.exports = {
  getHbmConfig,
  assertRegistrationsFit,
  scopeClause,
  buildContainerView,
  MINER_PART_TAG,
  partKind,
  seatOf,
  isSeated,
  isAttached,
  isHbmModel,
  isHbmPart,
  parseSeat,
  assertSeatFits,
  assertPlacementsFree,
  resolveTankMove
}
