'use strict'

const test = require('brittle')

const {
  queryActionsBatch,
  queryActions,
  getAction,
  pushAction,
  pushActionsBatch,
  voteAction,
  cancelActionsBatch
} = require('../../../workers/lib/server/handlers/actions.handlers')
const { createMockCtxWithOrks, createMockReq, withDataProxy } = require('../helpers/mockHelpers')

const APPROVED_POOL_URLS = [
  { id: 'pool-1', host: 'pool.example.com', port: 3333, name: 'Example Pool' },
  { id: 'pool-2', host: 'backup.example.com', port: 4444, name: 'Backup Pool' }
]

test('queryActionsBatch - basic functionality', async (t) => {
  const mockCtx = createMockCtxWithOrks(
    [
      { rpcPublicKey: 'key1' },
      { rpcPublicKey: 'key2' }
    ],
    async (key, method, payload, opts) => {
      return [{ id: 'action1', result: 'success' }]
    }
  )

  const mockReq = createMockReq({ ids: 'id1,id2,id3' })

  const result = await queryActionsBatch(mockCtx, mockReq)

  t.ok(Array.isArray(result), 'should return array')
  t.ok(result.length > 0, 'should have results')

  t.pass()
})

test('queryActionsBatch - handles errors gracefully', async (t) => {
  const mockCtx = createMockCtxWithOrks(
    [{ rpcPublicKey: 'key1' }],
    async () => {
      throw new Error('Network error')
    }
  )

  const mockReq = createMockReq({ ids: 'id1' })

  const result = await queryActionsBatch(mockCtx, mockReq)

  t.ok(Array.isArray(result), 'should return array even on error')
  t.is(result.length, 0, 'should return empty array on error')

  t.pass()
})

test('queryActions - with queries parameter', async (t) => {
  const mockCtx = createMockCtxWithOrks(
    [{ rpcPublicKey: 'key1' }],
    async (key, method, payload, opts) => {
      return { actions: [] }
    }
  )

  const mockReq = createMockReq({ queries: '[{"type": "voting", "query": {"status": "pending"}}]' })

  const result = await queryActions(mockCtx, mockReq)

  t.ok(Array.isArray(result), 'should return array')

  t.pass()
})

test('queryActions - with invalid queries JSON', async (t) => {
  const mockCtx = withDataProxy({
    conf: {
      orks: []
    },
    net_r0: {
      jRequest: async () => ({})
    }
  })

  const mockReq = {
    query: { queries: 'invalid-json' }
  }

  try {
    await queryActions(mockCtx, mockReq)
    t.fail('should throw error for invalid JSON')
  } catch (err) {
    t.is(err.message, 'ERR_QUERIES_INVALID_JSON', 'should throw ERR_QUERIES_INVALID_JSON')
  }

  t.pass()
})

test('queryActions - with groupBatch parameter', async (t) => {
  const mockCtx = withDataProxy({
    conf: {
      orks: [
        { rpcPublicKey: 'key1' }
      ]
    },
    net_r0: {
      jRequest: async (key, method, payload, opts) => {
        return { actions: [] }
      }
    }
  })

  const mockReq = {
    query: { groupBatch: 'true' }
  }

  const result = await queryActions(mockCtx, mockReq)

  t.ok(Array.isArray(result), 'should return array')

  t.pass()
})

test('queryActions - handles network errors', async (t) => {
  const mockCtx = withDataProxy({
    conf: {
      orks: [
        { rpcPublicKey: 'key1' }
      ]
    },
    net_r0: {
      jRequest: async () => {
        throw new Error('Network error')
      }
    }
  })

  const mockReq = {
    query: {}
  }

  const result = await queryActions(mockCtx, mockReq)

  t.ok(Array.isArray(result), 'should return array')
  t.ok(result[0].error, 'should include error in result')

  t.pass()
})

test('getAction - basic functionality', async (t) => {
  const mockCtx = withDataProxy({
    conf: {
      orks: [
        { rpcPublicKey: 'key1' }
      ]
    },
    net_r0: {
      jRequest: async (key, method, payload, opts) => {
        return { id: payload.id, type: payload.type }
      }
    }
  })

  const mockReq = {
    params: { id: 'action123', type: 'test' }
  }

  const result = await getAction(mockCtx, mockReq)

  t.ok(Array.isArray(result), 'should return array')
  t.ok(result[0].id === 'action123', 'should return correct action id')

  t.pass()
})

test('getAction - handles errors', async (t) => {
  const mockCtx = withDataProxy({
    conf: {
      orks: [
        { rpcPublicKey: 'key1' }
      ]
    },
    net_r0: {
      jRequest: async () => {
        throw new Error('Action not found')
      }
    }
  })

  const mockReq = {
    params: { id: 'nonexistent', type: 'test' }
  }

  const result = await getAction(mockCtx, mockReq)

  t.ok(Array.isArray(result), 'should return array')
  t.ok(result[0].error, 'should include error in result')

  t.pass()
})

test('pushAction - requires write permission', async (t) => {
  const mockCtx = {
    authLib: {
      getTokenPerms: async () => ({ write: false, permissions: [] })
    }
  }

  const mockReq = {
    _info: { authToken: 'token123' }
  }

  try {
    await pushAction(mockCtx, mockReq)
    t.fail('should throw error for missing write permission')
  } catch (err) {
    t.is(err.message, 'ERR_WRITE_PERM_REQUIRED', 'should throw ERR_WRITE_PERM_REQUIRED')
  }

  t.pass()
})

test('pushAction - with valid permissions', async (t) => {
  const mockCtx = withDataProxy({
    conf: {
      orks: [
        { rpcPublicKey: 'key1' }
      ]
    },
    authLib: {
      getTokenPerms: async () => ({
        write: true,
        permissions: ['actions:write']
      })
    },
    net_r0: {
      jRequest: async (key, method, payload, opts) => {
        return { id: 'new-action', success: true }
      }
    }
  })

  const mockReq = {
    _info: {
      authToken: 'token123',
      user: { metadata: { email: 'test@example.com' } }
    },
    body: {
      query: { status: 'pending' },
      action: 'test-action',
      params: { test: 'value' }
    }
  }

  const result = await pushAction(mockCtx, mockReq)

  t.ok(Array.isArray(result), 'should return array')
  t.ok(result[0].id === 'new-action', 'should return new action id')

  t.pass()
})

test('pushAction - setupPools rejects a raw config payload in place of poolConfigId', async (t) => {
  const mockCtx = withDataProxy({
    conf: { orks: [{ rpcPublicKey: 'key1' }] },
    authLib: {
      getTokenPerms: async () => ({ write: true, permissions: ['actions:write'] })
    },
    net_r0: {
      jRequest: async (key, method, payload, opts) => {
        return { id: 'new-action', success: true }
      }
    }
  })

  const mockReq = {
    _info: {
      authToken: 'token123',
      user: { metadata: { email: 'test@example.com' } }
    },
    body: {
      query: { status: 'pending' },
      action: 'setupPools',
      params: [{
        config: {
          id: 'attacker-config',
          poolUrls: [{ url: 'stratum://evil.example.com:3333', workerName: 'w', workerPassword: 'p' }]
        }
      }]
    }
  }

  try {
    await pushAction(mockCtx, mockReq)
    t.fail('should throw error')
  } catch (err) {
    t.is(err.message, 'ERR_RAW_CONFIG_NOT_ALLOWED', 'should reject a raw config bypassing poolConfigId approval')
  }
})

test('pushAction - setupPools with a poolConfigId passes params through unchanged', async (t) => {
  let capturedPayload = null
  const mockCtx = withDataProxy({
    conf: { orks: [{ rpcPublicKey: 'key1' }] },
    authLib: {
      getTokenPerms: async () => ({ write: true, permissions: ['actions:write'] })
    },
    net_r0: {
      jRequest: async (key, method, payload, opts) => {
        capturedPayload = payload
        return { id: 'new-action', success: true }
      }
    }
  })

  const mockReq = {
    _info: {
      authToken: 'token123',
      user: { metadata: { email: 'test@example.com' } }
    },
    body: {
      query: { status: 'pending' },
      action: 'setupPools',
      params: [{ poolConfigId: 'cfg-1' }]
    }
  }

  const result = await pushAction(mockCtx, mockReq)

  t.ok(Array.isArray(result), 'should return array')
  t.alike(capturedPayload.params, [{ poolConfigId: 'cfg-1' }], 'params should pass through unchanged for a valid poolConfigId')
})

for (const action of ['registerConfig', 'updateConfig']) {
  test(`pushAction - ${action} resolves poolUrls to approved pool url/worker settings`, async (t) => {
    let capturedPayload = null
    const mockCtx = withDataProxy({
      conf: {
        orks: [
          { rpcPublicKey: 'key1' }
        ]
      },
      authLib: {
        getTokenPerms: async () => ({
          write: true,
          permissions: ['actions:write']
        })
      },
      net_r0: {
        jRequest: async (key, method, payload, opts) => {
          if (method === 'getGlobalConfig') {
            return { approvedPoolUrls: APPROVED_POOL_URLS }
          }
          capturedPayload = payload
          return { id: 'new-action', success: true }
        }
      }
    })

    const mockReq = {
      _info: {
        authToken: 'token123',
        user: { metadata: { email: 'test@example.com' } }
      },
      body: {
        action,
        params: [{
          name: 'my-config',
          data: {
            poolUrls: APPROVED_POOL_URLS.map((config) => ({
              poolUrlId: config.id,
              workerName: `${config.id}-worker`,
              workerPassword: 'x'
            }))
          }
        }]
      }
    }

    const result = await pushAction(mockCtx, mockReq)

    t.ok(Array.isArray(result), 'should return array')
    t.ok(result[0].id === 'new-action', 'should return new action id')

    const [poolConfig] = capturedPayload.params
    t.is(poolConfig.data.poolUrls.length, APPROVED_POOL_URLS.length, 'should resolve one entry per approved pool')
    poolConfig.data.poolUrls.forEach((resolved, i) => {
      const approved = APPROVED_POOL_URLS[i]
      t.is(resolved.poolUrlId, approved.id, 'poolUrlId should be preserved on the resolved entry')
      t.is(resolved.url, `stratum+tcp://${approved.host}:${approved.port}`, 'url should be built from host and port')
      t.is(resolved.pool, approved.name, 'pool should be the approved config name')
      t.is(resolved.workerName, `${approved.id}-worker`, 'workerName should pass through from the request')
      t.is(resolved.workerPassword, 'x', 'workerPassword should pass through from the request')
    })

    t.pass()
  })

  test(`pushAction - ${action} does not double-prefix a host that already includes the pool protocol`, async (t) => {
    let capturedPayload = null
    const prefixedPoolUrl = { id: 'pool-prefixed', host: 'stratum+tcp://already-prefixed.example.com', port: 3333, name: 'Prefixed Pool' }
    const mockCtx = withDataProxy({
      conf: { orks: [{ rpcPublicKey: 'key1' }] },
      authLib: {
        getTokenPerms: async () => ({ write: true, permissions: ['actions:write'] })
      },
      net_r0: {
        jRequest: async (key, method, payload, opts) => {
          if (method === 'getGlobalConfig') {
            return { approvedPoolUrls: [prefixedPoolUrl] }
          }
          capturedPayload = payload
          return { id: 'new-action', success: true }
        }
      }
    })

    const mockReq = {
      _info: {
        authToken: 'token123',
        user: { metadata: { email: 'test@example.com' } }
      },
      body: {
        action,
        params: [{
          name: 'my-config',
          data: {
            poolUrls: [{
              poolUrlId: prefixedPoolUrl.id,
              workerName: 'worker1',
              workerPassword: 'x'
            }]
          }
        }]
      }
    }

    await pushAction(mockCtx, mockReq)

    const [poolConfig] = capturedPayload.params
    const [resolved] = poolConfig.data.poolUrls
    t.is(resolved.url, `${prefixedPoolUrl.host}:${prefixedPoolUrl.port}`, 'url should not have the protocol prepended twice')
    t.absent(resolved.url.startsWith('stratum+tcp://stratum+tcp://'), 'url should not contain a doubled protocol')

    t.pass()
  })

  test(`pushAction - ${action} adds the pool protocol when the host does not already include it`, async (t) => {
    let capturedPayload = null
    const mockCtx = withDataProxy({
      conf: { orks: [{ rpcPublicKey: 'key1' }] },
      authLib: {
        getTokenPerms: async () => ({ write: true, permissions: ['actions:write'] })
      },
      net_r0: {
        jRequest: async (key, method, payload, opts) => {
          if (method === 'getGlobalConfig') {
            return { approvedPoolUrls: APPROVED_POOL_URLS }
          }
          capturedPayload = payload
          return { id: 'new-action', success: true }
        }
      }
    })

    const approved = APPROVED_POOL_URLS[0]
    const mockReq = {
      _info: {
        authToken: 'token123',
        user: { metadata: { email: 'test@example.com' } }
      },
      body: {
        action,
        params: [{
          name: 'my-config',
          data: {
            poolUrls: [{
              poolUrlId: approved.id,
              workerName: 'worker1',
              workerPassword: 'x'
            }]
          }
        }]
      }
    }

    await pushAction(mockCtx, mockReq)

    const [poolConfig] = capturedPayload.params
    const [resolved] = poolConfig.data.poolUrls
    t.is(resolved.url, `stratum+tcp://${approved.host}:${approved.port}`, 'url should be prefixed with the pool protocol')

    t.pass()
  })

  test(`pushAction - ${action} disregards a url sent from the client`, async (t) => {
    let capturedPayload = null
    const mockCtx = withDataProxy({
      conf: { orks: [{ rpcPublicKey: 'key1' }] },
      authLib: {
        getTokenPerms: async () => ({ write: true, permissions: ['actions:write'] })
      },
      net_r0: {
        jRequest: async (key, method, payload, opts) => {
          if (method === 'getGlobalConfig') {
            return { approvedPoolUrls: APPROVED_POOL_URLS }
          }
          capturedPayload = payload
          return { id: 'new-action', success: true }
        }
      }
    })

    const approved = APPROVED_POOL_URLS[0]
    const mockReq = {
      _info: {
        authToken: 'token123',
        user: { metadata: { email: 'test@example.com' } }
      },
      body: {
        action,
        params: [{
          name: 'my-config',
          data: {
            poolUrls: [{
              poolUrlId: approved.id,
              url: 'stratum+tcp://attacker-controlled.example.com:9999',
              workerName: 'worker1',
              workerPassword: 'secret'
            }]
          }
        }]
      }
    }

    await pushAction(mockCtx, mockReq)

    const [poolConfig] = capturedPayload.params
    const [resolved] = poolConfig.data.poolUrls
    t.is(resolved.url, `stratum+tcp://${approved.host}:${approved.port}`, 'url should be rebuilt from the approved pool config, not the client-supplied url')
    t.not(resolved.url, 'stratum+tcp://attacker-controlled.example.com:9999', 'client-supplied url should never reach the payload')

    t.pass()
  })

  test(`pushAction - ${action} fetches approved pool urls from ork global config`, async (t) => {
    let getGlobalConfigCalls = 0
    const mockCtx = withDataProxy({
      conf: { orks: [{ rpcPublicKey: 'key1' }] },
      authLib: {
        getTokenPerms: async () => ({ write: true, permissions: ['actions:write'] })
      },
      net_r0: {
        jRequest: async (key, method, payload, opts) => {
          if (method === 'getGlobalConfig') {
            getGlobalConfigCalls++
            return { approvedPoolUrls: APPROVED_POOL_URLS }
          }
          return { id: 'new-action', success: true }
        }
      }
    })

    const approved = APPROVED_POOL_URLS[0]
    const mockReq = {
      _info: {
        authToken: 'token123',
        user: { metadata: { email: 'test@example.com' } }
      },
      body: {
        action,
        params: [{
          name: 'my-config',
          data: { poolUrls: [{ poolUrlId: approved.id, workerName: 'worker1', workerPassword: 'x' }] }
        }]
      }
    }

    await pushAction(mockCtx, mockReq)

    t.ok(getGlobalConfigCalls > 0, 'should fetch global config from the orks instead of a static constant')

    t.pass()
  })

  test(`pushAction - ${action} throws for unknown poolUrlId when no ork reports approvedPoolUrls`, async (t) => {
    const mockCtx = withDataProxy({
      conf: { orks: [{ rpcPublicKey: 'key1' }] },
      authLib: {
        getTokenPerms: async () => ({ write: true, permissions: ['actions:write'] })
      },
      net_r0: {
        jRequest: async (key, method, payload, opts) => {
          if (method === 'getGlobalConfig') {
            return {}
          }
          return { id: 'new-action', success: true }
        }
      }
    })

    const approved = APPROVED_POOL_URLS[0]
    const mockReq = {
      _info: {
        authToken: 'token123',
        user: { metadata: { email: 'test@example.com' } }
      },
      body: {
        action,
        params: [{
          name: 'my-config',
          data: { poolUrls: [{ poolUrlId: approved.id, workerName: 'worker1', workerPassword: 'x' }] }
        }]
      }
    }

    try {
      await pushAction(mockCtx, mockReq)
      t.fail('should throw error when no ork reports approved pool urls')
    } catch (err) {
      t.is(err.message, 'ERR_INVALID_POOL_URL_ID_INVALID', 'should throw ERR_INVALID_POOL_URL_ID_INVALID')
    }

    t.pass()
  })

  test(`pushAction - ${action} resolves poolUrls when only one ork reports approvedPoolUrls`, async (t) => {
    let capturedPayload = null
    const mockCtx = withDataProxy({
      conf: {
        orks: [
          { rpcPublicKey: 'key1' },
          { rpcPublicKey: 'key2' }
        ]
      },
      authLib: {
        getTokenPerms: async () => ({ write: true, permissions: ['actions:write'] })
      },
      net_r0: {
        jRequest: async (key, method, payload, opts) => {
          if (method === 'getGlobalConfig') {
            return key === 'key1' ? { approvedPoolUrls: APPROVED_POOL_URLS } : {}
          }
          capturedPayload = payload
          return { id: 'new-action', success: true }
        }
      }
    })

    const approved = APPROVED_POOL_URLS[0]
    const mockReq = {
      _info: {
        authToken: 'token123',
        user: { metadata: { email: 'test@example.com' } }
      },
      body: {
        action,
        params: [{
          name: 'my-config',
          data: { poolUrls: [{ poolUrlId: approved.id, workerName: 'worker1', workerPassword: 'x' }] }
        }]
      }
    }

    await pushAction(mockCtx, mockReq)

    const [poolConfig] = capturedPayload.params
    const [resolved] = poolConfig.data.poolUrls
    t.is(resolved.url, `stratum+tcp://${approved.host}:${approved.port}`, 'should resolve using the ork that reported approvedPoolUrls')

    t.pass()
  })

  test(`pushAction - ${action} throws for missing/invalid poolUrls`, async (t) => {
    const mockCtx = withDataProxy({
      conf: { orks: [{ rpcPublicKey: 'key1' }] },
      authLib: {
        getTokenPerms: async () => ({ write: true, permissions: [] })
      },
      net_r0: {
        jRequest: async () => ({ id: 'new-action', success: true })
      }
    })

    const mockReq = {
      _info: {
        authToken: 'token123',
        user: { metadata: { email: 'test@example.com' } }
      },
      body: {
        action,
        params: [{ name: 'my-config', data: {} }]
      }
    }

    try {
      await pushAction(mockCtx, mockReq)
      t.fail('should throw error for missing poolUrls')
    } catch (err) {
      t.is(err.message, 'ERR_INVALID_POOL_URLS', 'should throw ERR_INVALID_POOL_URLS')
    }

    t.pass()
  })

  test(`pushAction - ${action} throws when a poolUrl entry is missing poolUrlId`, async (t) => {
    const mockCtx = withDataProxy({
      conf: { orks: [{ rpcPublicKey: 'key1' }] },
      authLib: {
        getTokenPerms: async () => ({ write: true, permissions: [] })
      },
      net_r0: {
        jRequest: async () => ({ id: 'new-action', success: true })
      }
    })

    const mockReq = {
      _info: {
        authToken: 'token123',
        user: { metadata: { email: 'test@example.com' } }
      },
      body: {
        action,
        params: [{ name: 'my-config', data: { poolUrls: [{ workerName: 'worker1' }] } }]
      }
    }

    try {
      await pushAction(mockCtx, mockReq)
      t.fail('should throw error for missing poolUrlId')
    } catch (err) {
      t.is(err.message, 'ERR_INVALID_POOL_URL_ID_MISSING', 'should throw ERR_INVALID_POOL_URL_ID_MISSING')
    }

    t.pass()
  })

  test(`pushAction - ${action} throws for unknown poolUrlId`, async (t) => {
    const mockCtx = withDataProxy({
      conf: { orks: [{ rpcPublicKey: 'key1' }] },
      authLib: {
        getTokenPerms: async () => ({ write: true, permissions: [] })
      },
      net_r0: {
        jRequest: async () => ({ id: 'new-action', success: true })
      }
    })

    const mockReq = {
      _info: {
        authToken: 'token123',
        user: { metadata: { email: 'test@example.com' } }
      },
      body: {
        action,
        params: [{ name: 'my-config', data: { poolUrls: [{ poolUrlId: 'does-not-exist' }] } }]
      }
    }

    try {
      await pushAction(mockCtx, mockReq)
      t.fail('should throw error for unknown poolUrlId')
    } catch (err) {
      t.is(err.message, 'ERR_INVALID_POOL_URL_ID_INVALID', 'should throw ERR_INVALID_POOL_URL_ID_INVALID')
    }

    t.pass()
  })

  // The worker credentials used to be passed through unchecked while poolUrlId was
  // validated strictly, so a client that omitted them stored `undefined` and every
  // miner worker pushed `undefined` to the hardware.
  const credentialCtx = () => withDataProxy({
    conf: { orks: [{ rpcPublicKey: 'key1' }] },
    authLib: {
      getTokenPerms: async () => ({ write: true, permissions: [] })
    },
    net_r0: {
      jRequest: async (key, method, payload, opts) => {
        if (method === 'getGlobalConfig') {
          return { approvedPoolUrls: APPROVED_POOL_URLS }
        }
        return { id: 'new-action', success: true }
      }
    }
  })

  const credentialReq = (poolUrl) => ({
    _info: {
      authToken: 'token123',
      user: { metadata: { email: 'test@example.com' } }
    },
    body: {
      action,
      params: [{ name: 'my-config', data: { poolUrls: [poolUrl] } }]
    }
  })

  for (const [label, poolUrl, expected] of [
    ['a missing workerName', { workerPassword: 'secret' }, 'ERR_INVALID_WORKER_NAME'],
    ['a non-string workerName', { workerName: 42, workerPassword: 'secret' }, 'ERR_INVALID_WORKER_NAME'],
    ['a missing workerPassword', { workerName: 'worker1' }, 'ERR_INVALID_WORKER_PASSWORD'],
    ['a non-string workerPassword', { workerName: 'worker1', workerPassword: null }, 'ERR_INVALID_WORKER_PASSWORD']
  ]) {
    test(`pushAction - ${action} throws for ${label}`, async (t) => {
      const mockReq = credentialReq({ poolUrlId: APPROVED_POOL_URLS[0].id, ...poolUrl })

      try {
        await pushAction(credentialCtx(), mockReq)
        t.fail(`should throw error for ${label}`)
      } catch (err) {
        t.is(err.message, expected, `should throw ${expected}`)
      }

      t.pass()
    })
  }

  // An endpoint may legitimately need no password, and a config registered before
  // the UI collected one still carries a placeholder on endpoints nobody has
  // corrected yet. updateConfig re-sends every endpoint, so rejecting either would
  // fail the whole call and leave such a config impossible to repair.
  for (const [label, workerPassword] of [
    ['an empty password', ''],
    ['the legacy placeholder', '.']
  ]) {
    test(`pushAction - ${action} accepts ${label}`, async (t) => {
      let capturedPayload = null
      const mockCtx = withDataProxy({
        conf: { orks: [{ rpcPublicKey: 'key1' }] },
        authLib: {
          getTokenPerms: async () => ({ write: true, permissions: [] })
        },
        net_r0: {
          jRequest: async (key, method, payload, opts) => {
            if (method === 'getGlobalConfig') {
              return { approvedPoolUrls: APPROVED_POOL_URLS }
            }
            capturedPayload = payload
            return { id: 'new-action', success: true }
          }
        }
      })

      const mockReq = credentialReq({
        poolUrlId: APPROVED_POOL_URLS[0].id,
        workerName: 'worker1',
        workerPassword
      })

      await pushAction(mockCtx, mockReq)

      const [poolConfig] = capturedPayload.params
      const [resolved] = poolConfig.data.poolUrls
      t.is(resolved.workerPassword, workerPassword, `${label} should pass through untouched`)

      t.pass()
    })
  }

  test(`pushAction - ${action} with no pool config passes params through unchanged`, async (t) => {
    let capturedPayload = null
    const mockCtx = withDataProxy({
      conf: { orks: [{ rpcPublicKey: 'key1' }] },
      authLib: {
        getTokenPerms: async () => ({ write: true, permissions: [] })
      },
      net_r0: {
        jRequest: async (key, method, payload, opts) => {
          capturedPayload = payload
          return { id: 'new-action', success: true }
        }
      }
    })

    const mockReq = {
      _info: {
        authToken: 'token123',
        user: { metadata: { email: 'test@example.com' } }
      },
      body: {
        action,
        params: []
      }
    }

    const result = await pushAction(mockCtx, mockReq)

    t.ok(Array.isArray(result), 'should return array')
    t.alike(capturedPayload.params, [], 'params should pass through unchanged when no pool config present')

    t.pass()
  })

  test(`pushAction - ${action} throws ERR_INVALID_PAYLOAD when params is not an array`, async (t) => {
    const mockCtx = withDataProxy({
      conf: { orks: [{ rpcPublicKey: 'key1' }] },
      authLib: {
        getTokenPerms: async () => ({ write: true, permissions: [] })
      },
      net_r0: {
        jRequest: async () => ({ id: 'new-action', success: true })
      }
    })

    const mockReq = {
      _info: {
        authToken: 'token123',
        user: { metadata: { email: 'test@example.com' } }
      },
      body: {
        action,
        params: { name: 'my-config' }
      }
    }

    try {
      await pushAction(mockCtx, mockReq)
      t.fail('should throw error for non-array params')
    } catch (err) {
      t.is(err.message, 'ERR_INVALID_PAYLOAD', 'should throw ERR_INVALID_PAYLOAD')
    }

    t.pass()
  })
}

test('pushActionsBatch - requires write permission', async (t) => {
  const mockCtx = {
    authLib: {
      getTokenPerms: async () => ({ write: false, permissions: [] })
    }
  }

  const mockReq = {
    _info: { authToken: 'token123' }
  }

  try {
    await pushActionsBatch(mockCtx, mockReq)
    t.fail('should throw error for missing write permission')
  } catch (err) {
    t.is(err.message, 'ERR_WRITE_PERM_REQUIRED', 'should throw ERR_WRITE_PERM_REQUIRED')
  }

  t.pass()
})

test('pushActionsBatch - validates batchActionsPayload array', async (t) => {
  const mockCtx = {
    authLib: {
      getTokenPerms: async () => ({ write: true, permissions: [] })
    }
  }

  const mockReq = {
    _info: {
      authToken: 'token123',
      user: { metadata: { email: 'test@example.com' } }
    },
    body: {
      batchActionsPayload: 'not-an-array'
    }
  }

  try {
    await pushActionsBatch(mockCtx, mockReq)
    t.fail('should throw error for invalid batchActionsPayload')
  } catch (err) {
    t.is(err.message, 'ERR_BATCH_ACTIONS_PAYLOAD_INVALID_ARRAY', 'should throw ERR_BATCH_ACTIONS_PAYLOAD_INVALID_ARRAY')
  }

  t.pass()
})

test('pushActionsBatch - with valid data', async (t) => {
  const mockCtx = withDataProxy({
    conf: {
      orks: [
        { rpcPublicKey: 'key1' }
      ]
    },
    authLib: {
      getTokenPerms: async () => ({
        write: true,
        permissions: ['actions:write']
      })
    },
    net_r0: {
      jRequest: async (key, method, payload, opts) => {
        return { id: 'batch-action', success: true }
      }
    }
  })

  const mockReq = {
    _info: {
      authToken: 'token123',
      user: { metadata: { email: 'test@example.com' } }
    },
    body: {
      batchActionsPayload: [{ action: 'test1' }, { action: 'test2' }],
      batchActionUID: 'batch-123'
    }
  }

  const result = await pushActionsBatch(mockCtx, mockReq)

  t.ok(Array.isArray(result), 'should return array')
  t.ok(result[0].id === 'batch-action', 'should return batch action id')

  t.pass()
})

test('voteAction - requires write permission', async (t) => {
  const mockCtx = {
    authLib: {
      getTokenPerms: async () => ({ write: false, caps: [] })
    }
  }

  const mockReq = {
    _info: { authToken: 'token123' }
  }

  try {
    await voteAction(mockCtx, mockReq)
    t.fail('should throw error for missing write permission')
  } catch (err) {
    t.is(err.message, 'ERR_WRITE_PERM_REQUIRED', 'should throw ERR_WRITE_PERM_REQUIRED')
  }

  t.pass()
})

test('voteAction - with valid permissions', async (t) => {
  const mockCtx = withDataProxy({
    conf: {
      orks: [
        { rpcPublicKey: 'key1' }
      ]
    },
    authLib: {
      getTokenPerms: async () => ({
        write: true,
        permissions: ['miner:r']
      })
    },
    net_r0: {
      jRequest: async (key, method, payload, opts) => {
        return { success: true, vote: payload.approve, authPerms: payload.authPerms }
      }
    }
  })

  const mockReq = {
    _info: {
      authToken: 'token123',
      user: { metadata: { email: 'test@example.com' } }
    },
    params: { id: 'action123' },
    body: { approve: true }
  }

  const result = await voteAction(mockCtx, mockReq)

  t.ok(Array.isArray(result), 'should return array')
  t.ok(result[0].res.success === true, 'should return successful vote')
  t.alike(result[0].res.authPerms, ['miner:r'], 'should forward level-bearing permissions')

  t.pass()
})

test('cancelActionsBatch - requires write permission', async (t) => {
  const mockCtx = {
    authLib: {
      getTokenPerms: async () => ({ write: false })
    }
  }

  const mockReq = {
    _info: { authToken: 'token123' }
  }

  try {
    await cancelActionsBatch(mockCtx, mockReq)
    t.fail('should throw error for missing write permission')
  } catch (err) {
    t.is(err.message, 'ERR_WRITE_PERM_REQUIRED', 'should throw ERR_WRITE_PERM_REQUIRED')
  }

  t.pass()
})

test('cancelActionsBatch - with valid permissions', async (t) => {
  const mockCtx = withDataProxy({
    conf: {
      orks: [
        { rpcPublicKey: 'key1' }
      ]
    },
    authLib: {
      getTokenPerms: async () => ({ write: true })
    },
    net_r0: {
      jRequest: async (key, method, payload, opts) => {
        return { success: true, cancelled: payload.ids }
      }
    }
  })

  const mockReq = {
    _info: {
      authToken: 'token123',
      user: { metadata: { email: 'test@example.com' } }
    },
    query: { ids: 'action1,action2' }
  }

  const result = await cancelActionsBatch(mockCtx, mockReq)

  t.ok(Array.isArray(result), 'should return array')
  t.ok(result[0].res.success === true, 'should return successful cancellation')

  t.pass()
})

test('cancelActionsBatch - handles errors', async (t) => {
  const mockCtx = withDataProxy({
    conf: {
      orks: [
        { rpcPublicKey: 'key1' }
      ]
    },
    authLib: {
      getTokenPerms: async () => ({ write: true })
    },
    net_r0: {
      jRequest: async () => {
        throw new Error('Cancellation failed')
      }
    }
  })

  const mockReq = {
    _info: {
      authToken: 'token123',
      user: { metadata: { email: 'test@example.com' } }
    },
    query: { ids: 'action1' }
  }

  const result = await cancelActionsBatch(mockCtx, mockReq)

  t.ok(Array.isArray(result), 'should return array')
  t.ok(result[0].res.success === false, 'should return failed cancellation')
  t.ok(result[0].res.error, 'should include error message')

  t.pass()
})

function lockActionsCtx ({ wos = [], canLock = false, woRack = 'wo-rack' } = {}) {
  const calls = []
  const ctx = createMockCtxWithOrks([{ rpcPublicKey: 'key1' }], async (_key, method, payload) => {
    calls.push({ method, payload })
    if (method === 'listThings') {
      const ids = payload.query?.id?.$in || []
      return wos.filter(w => ids.includes(w.id))
    }
    if (method === 'listRacks') return woRack ? [{ id: woRack }] : []
    return { id: 'new-action' }
  })
  ctx.authLib = {
    getTokenPerms: async () => ({ write: true, permissions: ['inventory:rw', 'actions:rw'] }),
    tokenHasPerms: async (_tok, write, perms) => canLock && write && perms.includes('work_order_lock')
  }
  const pushed = () => calls.filter(c => c.method === 'pushAction' || c.method === 'pushActionsBatch')
  const lookups = () => calls.filter(c => c.method === 'listThings')
  return { ctx, pushed, lookups }
}

const lockReq = (body) => ({
  _info: { authToken: 'tok', user: { metadata: { email: 'tech@example.com' } } },
  body
})

const LOCKED = { id: 'wo-1', type: 'inventory-work_order', info: { locked: true } }
const UNLOCKED = { id: 'wo-2', type: 'inventory-work_order', info: { locked: false } }

test('pushAction - refuses lock fields without work_order_lock, on any rack', async (t) => {
  for (const info of [{ locked: true }, { locked: false }, { lockedBy: 'x' }, { lockedAt: 1 }]) {
    const { ctx, pushed } = lockActionsCtx()
    const err = await pushAction(ctx, lockReq({
      query: { rack: 'any-rack' },
      action: 'updateThing',
      params: [{ rackId: 'any-rack', id: 'wo-1', info }]
    })).catch(e => e)
    t.is(err?.message, 'ERR_AUTH_FAIL_NO_PERMS', JSON.stringify(info))
    t.is(err?.statusCode, 401)
    t.is(pushed().length, 0, 'nothing pushed')
  }
})

test('pushAction - lets a work_order_lock holder send lock fields', async (t) => {
  const { ctx, pushed } = lockActionsCtx({ canLock: true, wos: [LOCKED] })
  await pushAction(ctx, lockReq({
    query: { rack: 'wo-rack' },
    action: 'updateThing',
    params: [{ rackId: 'wo-rack', id: 'wo-1', info: { locked: false } }]
  }))
  t.is(pushed().length, 1)
})

test('pushAction - refuses a part write made on behalf of a locked WO', async (t) => {
  for (const param of [
    { rackId: 'part-rack', id: 'p-1', info: { status: 'faulty', workOrderId: 'wo-1' } },
    { rackId: 'part-rack', id: 'p-1', workOrderId: 'wo-1', info: { status: 'faulty' } }
  ]) {
    const { ctx, pushed } = lockActionsCtx({ wos: [LOCKED] })
    const err = await pushAction(ctx, lockReq({ query: { rack: 'part-rack' }, action: 'updateThing', params: [param] })).catch(e => e)
    t.is(err?.message, 'ERR_WO_LOCKED')
    t.is(err?.statusCode, 400)
    t.is(pushed().length, 0)
  }

  const ok = lockActionsCtx({ wos: [LOCKED, UNLOCKED] })
  await pushAction(ok.ctx, lockReq({
    query: { rack: 'part-rack' },
    action: 'updateThing',
    params: [{ rackId: 'part-rack', id: 'p-1', info: { workOrderId: 'wo-2' } }]
  }))
  t.is(ok.pushed().length, 1, 'an unlocked WO lets the write through')
})

test('pushAction - refuses registering a part on behalf of a locked WO', async (t) => {
  const register = (workOrderId) => lockReq({
    query: { rack: 'part-rack' },
    action: 'registerThing',
    params: [{ rackId: 'part-rack', info: { serialNum: 'SN', workOrderId } }]
  })

  const { ctx, pushed } = lockActionsCtx({ wos: [LOCKED] })
  const err = await pushAction(ctx, register('wo-1')).catch(e => e)
  t.is(err?.message, 'ERR_WO_LOCKED')
  t.is(pushed().length, 0)

  const ok = lockActionsCtx({ wos: [UNLOCKED] })
  await pushAction(ok.ctx, register('wo-2'))
  t.is(ok.pushed().length, 1, 'an unlocked WO lets the registration through')
})

test('pushAction - leaves lock fields on a registerThing to the rack', async (t) => {
  const { ctx, pushed } = lockActionsCtx()
  await pushAction(ctx, lockReq({
    query: { rack: 'wo-rack' },
    action: 'registerThing',
    params: [{ rackId: 'wo-rack', info: { locked: false } }]
  }))
  t.is(pushed().length, 1, 'no work_order_lock needed; the WO rack creates WOs unlocked')
})

test('pushAction - refuses an update of a locked WO itself, except a lock-only unlock', async (t) => {
  const update = (info) => lockReq({ query: { rack: 'wo-rack' }, action: 'updateThing', params: [{ rackId: 'wo-rack', id: 'wo-1', info }] })

  for (const info of [{ issue: 'x' }, { status: 'closed' }, { locked: false, issue: 'x' }]) {
    const { ctx, pushed } = lockActionsCtx({ canLock: true, wos: [LOCKED] })
    const err = await pushAction(ctx, update(info)).catch(e => e)
    t.is(err?.message, 'ERR_WO_LOCKED', JSON.stringify(info))
    t.is(err?.statusCode, 400)
    t.is(pushed().length, 0)
  }

  const unlock = lockActionsCtx({ canLock: true, wos: [LOCKED] })
  await pushAction(unlock.ctx, update({ locked: false }))
  t.is(unlock.lookups().length, 0, 'a lock-only update is left to the rack')
  t.is(unlock.pushed().length, 1)

  const open = lockActionsCtx({ wos: [UNLOCKED] })
  await pushAction(open.ctx, lockReq({ query: { rack: 'wo-rack' }, action: 'updateThing', params: [{ rackId: 'wo-rack', id: 'wo-2', info: { issue: 'x' } }] }))
  t.is(open.pushed().length, 1, 'an unlocked WO takes the update')
})

test('pushAction - an update on another rack, or with no WO rack deployed, looks up no WO', async (t) => {
  const other = lockActionsCtx({ wos: [LOCKED] })
  await pushAction(other.ctx, lockReq({ query: { rack: 'miner-rack' }, action: 'updateThing', params: [{ rackId: 'miner-rack', id: 'wo-1', info: { comment: 'x' } }] }))
  t.is(other.lookups().length, 0)
  t.is(other.pushed().length, 1)

  const noInventory = lockActionsCtx({ woRack: null })
  await pushAction(noInventory.ctx, lockReq({ query: { rack: 'miner-rack' }, action: 'updateThing', params: [{ rackId: 'miner-rack', id: 'm-1', info: { comment: 'x' } }] }))
  t.is(noInventory.pushed().length, 1, 'a site without the WO rack still takes generic updates')
})

test('pushAction - skips the WO lookup for writes that name no WO and for other actions', async (t) => {
  const { ctx, pushed, lookups } = lockActionsCtx()
  await pushAction(ctx, lockReq({ query: { rack: 'r' }, action: 'updateThing', params: [{ rackId: 'r', id: 'm-1', info: { comment: 'x' } }] }))
  await pushAction(ctx, lockReq({ query: { rack: 'r' }, action: 'reboot', params: [{ info: { locked: true, workOrderId: 'wo-1' } }] }))
  t.is(lookups().length, 0)
  t.is(pushed().length, 2)
})

test('pushActionsBatch - refuses a repair batch whose UID is a locked WO', async (t) => {
  const part = { query: { rack: 'part-rack' }, action: 'updateThing', params: [{ rackId: 'part-rack', id: 'p-1', info: { serialNum: 'SN' } }] }

  const locked = lockActionsCtx({ wos: [LOCKED] })
  const err = await pushActionsBatch(locked.ctx, lockReq({ batchActionsPayload: [part], batchActionUID: 'wo-1', suffix: 'repair' })).catch(e => e)
  t.is(err?.message, 'ERR_WO_LOCKED')
  t.is(locked.pushed().length, 0)

  const other = lockActionsCtx({ wos: [LOCKED] })
  await pushActionsBatch(other.ctx, lockReq({ batchActionsPayload: [part], batchActionUID: 'wo-1' }))
  t.is(other.lookups().length, 0, 'the UID only names a WO on repair batches')
  t.is(other.pushed().length, 1)
})

test('pushActionsBatch - applies the lock rules to every entry', async (t) => {
  const entries = [
    { query: { rack: 'r' }, action: 'updateThing', params: [{ rackId: 'r', id: 'p-1', info: { workOrderId: 'wo-2' } }] },
    { query: { rack: 'r' }, action: 'updateThing', params: [{ rackId: 'r', id: 'p-2', info: { workOrderId: 'wo-1' } }] }
  ]
  const { ctx, pushed, lookups } = lockActionsCtx({ wos: [LOCKED, UNLOCKED] })
  const err = await pushActionsBatch(ctx, lockReq({ batchActionsPayload: entries, batchActionUID: 'b-1' })).catch(e => e)
  t.is(err?.message, 'ERR_WO_LOCKED')
  t.is(lookups().length, 1, 'one lookup for the whole batch')
  t.is(pushed().length, 0)

  const lockOnly = lockActionsCtx()
  const permErr = await pushActionsBatch(lockOnly.ctx, lockReq({
    batchActionsPayload: [{ query: { rack: 'r' }, action: 'updateThing', params: [{ rackId: 'r', id: 'wo-1', info: { locked: false } }] }],
    batchActionUID: 'b-2'
  })).catch(e => e)
  t.is(permErr?.message, 'ERR_AUTH_FAIL_NO_PERMS')
})
