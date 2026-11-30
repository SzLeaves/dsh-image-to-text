// 保证 read_image 的按 agent 限制跟随模型切换：纯文本路由 deny，多模态路由
// 解除 deny；模型选择事件切到另一侧时翻动限制；无法判定时不动（保留可见）。
// 与 visibility 共用 isTextOnlyRoute，能力判定也共用同一个缓存。
import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'

import { installReadImageRestriction } from '../lib/restrict.js'
import { __routeCacheClear } from '../lib/visibility.js'

beforeEach(() => {
  __routeCacheClear()
})

/** Flush the enqueueSync promise chain (chained microtasks) after firing an event. */
function settle() {
  return new Promise(resolve => setImmediate(resolve))
}

function restrictHost({ prepare, resolve, noLlm = false, noAgents = false } = {}) {
  const state = {
    restrictCalls: [],
    disposers: [],
    warnings: [],
    prepareCalls: [],
    resolveCalls: [],
    events: new Map(),
  }
  const agents = noAgents ? undefined : new Map()
  const ctx = {
    get(name) {
      if (name === 'agents') return agents
      if (name === 'agentDefaultModel') return state.defaultModel
      return undefined
    },
    on(event, handler) {
      state.events.set(event, handler)
      return () => state.disposers.push(`on:${event}`)
    },
    ...(noLlm ? {} : {
      llm: {
        ...(prepare === undefined ? {} : {
          async prepareCall(config) {
            state.prepareCalls.push(config)
            return { inputModalities: prepare(config.provider, config.model) }
          },
        }),
        async resolveModelInfo(provider, model) {
          state.resolveCalls.push([provider, model])
          if (resolve !== undefined) return resolve(provider, model)
          return { provider, id: model, inputModalities: ['text'] }
        },
      },
    }),
    logger: () => ({
      info() {},
      warn(message) {
        state.warnings.push(message)
      },
    }),
  }
  return { ctx, agents, state }
}

function makeAgent(session, { options, restrictUnsupported = false } = {}) {
  const restrictCalls = []
  const agent = {
    id: `agent-${session.id}`,
    session,
    ...(options === undefined ? {} : { options }),
    ctx: {
      tools: {
        restrict(call) {
          restrictCalls.push(call)
          if (restrictUnsupported) throw new Error('restrict unsupported')
          return () => {
            agent.disposed = true
          }
        },
      },
    },
  }
  agent.__restrictCalls = restrictCalls
  return agent
}

function install(host) {
  const dispose = installReadImageRestriction(host.ctx)
  return dispose
}

test('agent/created restricts read_image when the initial route is text-only', async () => {
  const host = restrictHost({ prepare: () => ['text'] })
  const dispose = install(host)
  const session = { id: 's1' }
  const agent = makeAgent(session, { options: { provider: 'p', model: 'text-model' } })

  await host.state.events.get('agent/created')({ agent })
  await settle()

  assert.deepEqual(agent.__restrictCalls, [{ deny: ['read_image'] }])
  assert.deepEqual(host.state.prepareCalls, [{ provider: 'p', model: 'text-model' }])
  assert.equal(agent.disposed, undefined, 'the restriction stays applied for a text-only model')
  dispose()
})

test('agent/created leaves read_image visible for a multimodal or unknown route', async () => {
  for (const [label, options, prepare] of [
    ['multimodal options', { provider: 'p', model: 'vision-model' }, () => ['text', 'image']],
    ['unknown modalities', { provider: 'p', model: 'mystery-model' }, () => undefined],
    ['no route at all', undefined, () => ['text']],
  ]) {
    __routeCacheClear()
    const host = restrictHost({ prepare })
    const dispose = install(host)
    const session = { id: `s-${label}` }
    const agent = makeAgent(session, options === undefined ? {} : { options })

    await host.state.events.get('agent/created')({ agent })
    await settle()

    assert.deepEqual(agent.__restrictCalls, [], `${label}: no restriction applied`)
    assert.equal(agent.disposed, undefined)
    dispose()
  }
})

test('agent/created falls back to the deployment default for an agent without options', async () => {
  const host = restrictHost({ prepare: () => ['text'] })
  host.state.defaultModel = { currentSelection: () => ({ provider: 'p', model: 'text-model' }) }
  const dispose = install(host)
  const agent = makeAgent({ id: 's-default' })

  await host.state.events.get('agent/created')({ agent })
  await settle()

  assert.deepEqual(agent.__restrictCalls, [{ deny: ['read_image'] }])
  dispose()
})

test('agent/created without a session does nothing', async () => {
  const host = restrictHost({ prepare: () => ['text'] })
  const dispose = install(host)
  const agent = { id: 'no-session', ctx: { tools: { restrict() {} } } }

  await host.state.events.get('agent/created')({ agent })
  await settle()

  assert.equal(host.state.prepareCalls.length, 0, 'no capability lookup without a session')
  dispose()
})

test('a text-only agent created twice is restricted only once', async () => {
  const host = restrictHost({ prepare: () => ['text'] })
  const dispose = install(host)
  const session = { id: 's-dedupe' }
  const agent = makeAgent(session, { options: { provider: 'p', model: 'text-model' } })
  const created = host.state.events.get('agent/created')

  await created({ agent })
  await settle()
  await created({ agent })
  await settle()

  assert.equal(agent.__restrictCalls.length, 1, 'the same session is not restricted twice')
  dispose()
})

test('a model/selection event restricts a text-only route and lifts it on multimodal', async () => {
  // Model-aware capabilities: vision-model sees images, everything else is
  // text-only, so switching the route flips the judgement.
  const host = restrictHost({ prepare: (provider, model) => (model === 'vision-model' ? ['text', 'image'] : ['text']) })
  const dispose = install(host)
  const session = { id: 's-flip' }
  const agent = makeAgent(session)
  host.agents.set(session.id, agent)
  const event = host.state.events.get('session/event')

  // Start on a text-only model: the restriction is applied.
  await event(session, { type: 'model/selection', data: { provider: 'p', model: 'text-model' } })
  await settle()
  assert.deepEqual(agent.__restrictCalls, [{ deny: ['read_image'] }])

  // Switch to a multimodal model: the restriction disposer is invoked and the
  // session stops carrying a denial.
  await event(session, { type: 'model/selection', data: { provider: 'p', model: 'vision-model' } })
  await settle()
  assert.equal(agent.disposed, true, 'the previous restriction was lifted')
  assert.equal(host.state.prepareCalls.length, 2)

  // A further multimodal event does not lift anything again.
  await event(session, { type: 'model/selection', data: { provider: 'p', model: 'vision-model' } })
  await settle()
  assert.equal(agent.__restrictCalls.length, 1, 'no restriction added or lifted after the flip')
  dispose()
})

test('a model/selection event back to text-only restricts again after a multimodal phase', async () => {
  const host = restrictHost({ prepare: (provider, model) => (model === 'vision-model' ? ['text', 'image'] : ['text']) })
  const dispose = install(host)
  const session = { id: 's-reflip' }
  const agent = makeAgent(session)
  host.agents.set(session.id, agent)
  const event = host.state.events.get('session/event')

  await event(session, { type: 'model/selection', data: { provider: 'p', model: 'vision-model' } })
  await settle()
  assert.deepEqual(agent.__restrictCalls, [])

  await event(session, { type: 'model/selection', data: { provider: 'p', model: 'text-model' } })
  await settle()
  assert.deepEqual(agent.__restrictCalls, [{ deny: ['read_image'] }])
  assert.equal(agent.disposed, undefined)
  dispose()
})

test('a model/selection event with no live agent in the registry does nothing', async () => {
  const host = restrictHost({ prepare: () => ['text'] })
  const dispose = install(host)
  const session = { id: 's-orphan' }
  const event = host.state.events.get('session/event')

  await event(session, { type: 'model/selection', data: { provider: 'p', model: 'text-model' } })
  await settle()

  assert.equal(host.state.prepareCalls.length, 0, 'no lookup happens without a live agent')
  dispose()
})

test('non-selection events and unusable routes are ignored', async () => {
  const host = restrictHost({ prepare: () => ['text'] })
  const dispose = install(host)
  const session = { id: 's-ignore' }
  const agent = makeAgent(session)
  host.agents.set(session.id, agent)
  const event = host.state.events.get('session/event')

  await event(session, { type: 'message/sent' })
  await event(session, { type: 'model/selection', data: {} })
  await event(session, { type: 'model/selection', data: { provider: 'p' } })
  await settle()

  assert.deepEqual(agent.__restrictCalls, [])
  assert.equal(host.state.prepareCalls.length, 0, 'no capability lookup for ignored events')
  dispose()
})

test('an unjudgeable route leaves read_image visible and never throws', async () => {
  // No llm service at all: the capability lookup cannot run; the safe direction
  // is to keep read_image visible, and the lifecycle must not throw.
  const host = restrictHost({ noLlm: true })
  const dispose = install(host)
  const session = { id: 's-nollm' }
  const agent = makeAgent(session, { options: { provider: 'p', model: 'text-model' } })

  await host.state.events.get('agent/created')({ agent })
  await settle()

  assert.deepEqual(agent.__restrictCalls, [], 'a failed lookup must not restrict')
  assert.ok(host.state.warnings.some(message => /restriction sync failed/.test(message)))
  dispose()
})

test('a failing restrict call is contained and read_image stays visible', async () => {
  const host = restrictHost({ prepare: () => ['text'] })
  const dispose = install(host)
  const session = { id: 's-fail' }
  const agent = makeAgent(session, { options: { provider: 'p', model: 'text-model' }, restrictUnsupported: true })

  await host.state.events.get('agent/created')({ agent })
  await settle()

  assert.equal(agent.__restrictCalls.length, 1)
  assert.ok(host.state.warnings.some(message => /cannot restrict read_image/.test(message)))
  dispose()
})

test('without an agents service a selection event is ignored', async () => {
  const host = restrictHost({ prepare: () => ['text'], noAgents: true })
  const dispose = install(host)
  const session = { id: 's-noagents' }
  const event = host.state.events.get('session/event')

  await event(session, { type: 'model/selection', data: { provider: 'p', model: 'text-model' } })
  await settle()

  assert.equal(host.state.prepareCalls.length, 0)
  dispose()
})

test('the disposer removes both lifecycle listeners', () => {
  const host = restrictHost({ prepare: () => ['text'] })
  const dispose = install(host)

  dispose()

  assert.deepEqual(
    host.state.disposers.sort(),
    ['on:agent/created', 'on:session/event'].sort(),
  )
})
