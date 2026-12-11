'use strict'

const test = require('brittle')
const Ajv = require('ajv')
const schemas = require('../../../workers/lib/server/schemas/work.orders.schemas')
const {
  WORK_ORDER_TYPES,
  WORK_ORDER_REPAIR_TYPES,
  WORK_ORDER_HBM_DEVICE_TYPES,
  WORK_ORDER_VALID_DEVICE_TYPES,
  RACK_VALIDATION_ERRORS,
  MINER_LOCATIONS,
  WORK_ORDER_CONFIRMED_ISSUES,
  WORK_ORDER_CONFIRMED_ISSUE_KEYS
} = require('../../../workers/lib/constants')

const ajv = new Ajv({ allErrors: true })
const validateCreate = ajv.compile(schemas.create.body)
const validateBatch = ajv.compile(schemas.createBatch.body)
const validateList = ajv.compile(schemas.list.querystring)
const validateUpdate = ajv.compile(schemas.update.body)

const part = { deviceType: 'hashboard', deviceModel: 'A3197', deviceIdentifier: 'HB-1' }

test('contract: HBM is work order type 5 and a repair type', (t) => {
  t.is(WORK_ORDER_TYPES.HBM, 5)
  t.alike(WORK_ORDER_REPAIR_TYPES, [3, 4, 5])
  t.is(new Set(Object.values(WORK_ORDER_TYPES)).size, Object.keys(WORK_ORDER_TYPES).length)
})

test('contract: HBM work orders cover parts only', (t) => {
  t.alike(WORK_ORDER_HBM_DEVICE_TYPES, ['psu', 'hashboard', 'controller'])
  t.ok(WORK_ORDER_HBM_DEVICE_TYPES.every(type => WORK_ORDER_VALID_DEVICE_TYPES.includes(type)))
})

test('contract: the container location is spelled like the inventory worker spells it', (t) => {
  t.ok(MINER_LOCATIONS.includes('acme.container'))
  t.absent(MINER_LOCATIONS.includes('emca.container'))
})

test('contract: rack validation codes are unique', (t) => {
  t.is(new Set(RACK_VALIDATION_ERRORS).size, RACK_VALIDATION_ERRORS.length)
  t.ok(RACK_VALIDATION_ERRORS.every(code => /^ERR_[A-Z_]+$/.test(code)))
})

test('contract: the create schema accepts type 5 and requires an issue for every repair type', (t) => {
  for (const type of WORK_ORDER_REPAIR_TYPES) {
    t.ok(validateCreate({ type, ...part, issue: 'no hash' }), `type ${type} with an issue`)
    t.absent(validateCreate({ type, ...part }), `type ${type} without an issue`)
    t.ok(validateBatch({ type, devices: [part], issue: 'no hash' }), `batch type ${type} with an issue`)
    t.absent(validateBatch({ type, devices: [part] }), `batch type ${type} without an issue`)
  }
})

test('contract: register and move work orders still need no issue', (t) => {
  for (const type of [WORK_ORDER_TYPES.REGISTER, WORK_ORDER_TYPES.MOVE]) {
    t.ok(validateCreate({ type, ...part }))
    t.ok(validateBatch({ type, devices: [part] }))
  }
})

test('contract: unknown work order types are still refused', (t) => {
  t.absent(validateCreate({ type: 6, ...part, issue: 'x' }))
  t.absent(validateCreate({ type: 0, ...part, issue: 'x' }))
  t.ok(validateList({ type: 5 }))
  t.absent(validateList({ type: 6 }))
})

test('contract: confirmed issue keys are the 15 subcategories, unique and prefixed by their parent', (t) => {
  t.is(WORK_ORDER_CONFIRMED_ISSUE_KEYS.length, 15)
  t.is(new Set(WORK_ORDER_CONFIRMED_ISSUE_KEYS).size, 15)
  for (const parent of WORK_ORDER_CONFIRMED_ISSUES) {
    t.ok(parent.subs.every(sub => sub.key.startsWith(`${parent.key}.`)), parent.key)
  }
})

test('contract: the PATCH schema accepts confirmedIssues of known unique keys only', (t) => {
  t.ok(validateUpdate({ confirmedIssues: ['hb_repair.i2c_bus', 'other.clarify_in_remarks'] }))
  t.ok(validateUpdate({ confirmedIssues: [] }), 'empty passes here; the rack refuses it on a closed WO')
  t.absent(validateUpdate({ confirmedIssues: ['hb_repair'] }), 'a parent key is not selectable')
  t.absent(validateUpdate({ confirmedIssues: ['nope'] }))
  t.absent(validateUpdate({ confirmedIssues: ['hb_repair.i2c_bus', 'hb_repair.i2c_bus'] }))
  t.absent(validateUpdate({ confirmedIssues: 'hb_repair.i2c_bus' }))
})

test('contract: confirmed issue refusals from the rack map to a 400', (t) => {
  for (const code of ['ERR_WO_CLOSE_ISSUE_REQUIRED', 'ERR_WO_CLOSE_CONFIRMED_ISSUES_REQUIRED', 'ERR_WO_CLOSE_REMARKS_REQUIRED', 'ERR_WO_CONFIRMED_ISSUES_INVALID']) {
    t.ok(RACK_VALIDATION_ERRORS.includes(code), code)
  }
})
