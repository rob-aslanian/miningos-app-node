'use strict'

const {
  ENDPOINTS,
  HTTP_METHODS,
  REPAIR_DASHBOARD_RANGES,
  WORK_ORDER_CONFIRMED_ISSUES,
  WORK_ORDER_CONFIRMED_ISSUE_KEYS
} = require('../../constants')
const { EXPORT_TYPES, EXPORT_FORMATS } = require('../lib/export/registry')
const { exportRoute } = require('../handlers/export.handlers')
const { createAuthOnRequest, AUTH_ONLY } = require('../lib/routeHelpers')

module.exports = (ctx) => [
  {
    method: HTTP_METHODS.GET,
    url: ENDPOINTS.EXPORT,
    schema: {
      querystring: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: EXPORT_TYPES },
          format: { type: 'string', enum: EXPORT_FORMATS, default: 'csv' },
          container: { type: 'string', maxLength: 200 },
          statKey: { type: 'string', enum: ['stat-1m', 'stat-5m', 'stat-3h'] },
          start: { type: 'integer', minimum: 0 },
          end: { type: 'integer', minimum: 0 },
          timezone: { type: 'string', maxLength: 100 },
          valuation: { type: 'string', enum: ['receipt', 'report'] },
          bucket: { type: 'string', enum: ['monthly', 'quarterly', 'yearly'] },
          range: { type: 'string', enum: Object.values(REPAIR_DASHBOARD_RANGES) },
          model: { type: 'string', minLength: 1, maxLength: 200 },
          parent: { type: 'string', enum: WORK_ORDER_CONFIRMED_ISSUES.map(parent => parent.key) },
          sub: { type: 'string', enum: WORK_ORDER_CONFIRMED_ISSUE_KEYS }
        },
        required: ['type']
      }
    },
    onRequest: createAuthOnRequest(ctx, AUTH_ONLY),
    handler: (req, reply) => exportRoute(ctx, req, reply)
  }
]
