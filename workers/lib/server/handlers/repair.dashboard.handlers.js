'use strict'

const { getRepairDashboard } = require('../lib/repair.dashboard')

async function getRepairDashboardRoute (ctx, req) {
  return getRepairDashboard(ctx, req.query)
}

module.exports = { getRepairDashboardRoute }
