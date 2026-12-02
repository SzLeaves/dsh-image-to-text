// 保证 read_image 的可见性跟随每个 step 的模型选择，与 ask_image_for_llm 互斥：
// 纯文本路由下 read_image 对模型不可见（when=false + guard 拒绝执行），多模态
// 路由下保持可见。按 agent 的 scoped shadow 注册在 agent/created 与安装时清扫
// 中建立；read_image 尚未注册时推迟到 llm/adapters-updated 重试；dispose 清理
// shadow、guard、监听器与模块级状态。能力判定与 visibility 共用 isTextOnlyRoute
// 与 normaliseRoute，所以两侧永远不可能对同一路由给出相反的判定。
import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'

import { installReadImageVisibility, readImageWhen } from '../lib/read-image-visibility.js'
import { __routeCacheClear, askImageWhen } from '../lib/visibility.js'

beforeEach(() => {
  __routeCacheClear()
})

// Every install stays live until the last test disposes them all; module-level
// state is only dropped when the final instance goes away.
const liveDisposers = []

/** The kernel-global read_image definition as dsh-tool-fs would register it. */
const READ_IMAGE_DEF = { name: 'read_image', description: 'kernel read_image', parameters: { type: 'object' }, output: { schema: { type: 'object' }, render: () => [] } }

function setup({ prepare, resolve, noLlm = false, noAgents = false, agents = null, registered = true } = {}) {
  const services = {}
  const state = {
    sections: [],
    events: new Map(),
    guards: [],
    warnings: [],
    resolveCalls: [],
    prepareCalls: [],
    disposers: [],
    shadowRegistrations: [],
    getCalls: [],
    deferrals: [],
    shadows: [],
    installed: false,
  }

  // A live registry is present unless a test opts out; the sweep reads it. It
  // mimics the real AgentRegistry: `.list()` for the install-time sweep, `.get()`
  // for lookup, `.set()` for tests to plant agents.
  const registry = agents === null ? (noAgents ? undefined : new Map()) : agents
  const registryLike = registry === undefined ? undefined : {
    list() {
      return [...registry.values()]
    },
    get(id) {
      return registry.get(id)
    },
    set(id, agent) {
      registry.set(id, agent)
    },
  }
  services.agents = registryLike

  const ctx = {
    get(name) {
      return services[name]
    },
    on(event, handler) {
      state.events.set(event, handler)
      return () => state.disposers.push(`on:${event}`)
    },
    tools: {
      get(name) {
        state.getCalls.push(['ctx', name])
        // The plugin's global view of read_image is the kernel definition.
        return registered ? READ_IMAGE_DEF : undefined
      },
      guard(check) {
        state.guards.push(check)
        return () => state.disposers.push('guard')
      },
    },
    llm: {
      async resolveModelInfo(provider, model) {
        state.resolveCalls.push([provider, model])
        if (resolve !== undefined) return resolve(provider, model)
        const modalities = { 'text-model': ['text'], 'vision-model': ['text', 'image'] }[model]
        return { provider, id: model, inputModalities: modalities }
      },
      ...(prepare === undefined ? {} : {
        async prepareCall(config) {
          state.prepareCalls.push(config)
          return { inputModalities: prepare(config.provider, config.model) }
        },
      }),
    },
    logger: () => ({
      info() {},
      warn(message) {
        state.warnings.push(message)
      },
    }),
  }

  const install = () => {
    state.installed = true
    const dispose = installReadImageVisibility(ctx, {
      onShadow(agent) {
        state.shadows.push(agent)
      },
      onDeferred(agent) {
        state.deferrals.push(agent)
      },
    })
    liveDisposers.push(dispose)
    return dispose
  }

  return { ctx, services, state, install, registry }
}

/**
 * An agent whose own scoped ctx exposes `tools`. `register` records the shadow
 * registration and returns a disposer that un-installs it; `get` returns the
 * definition currently shadowed (a copy of the kernel def, so the shadow
 * records the original definition, not its own wrapper).
 */
function makeAgent(session, { options, registered = true } = {}) {
  const registrations = new Map()
  const agent = {
    id: `agent-${session.id}`,
    session,
    registered,
    ...(options === undefined ? {} : { options }),
    ctx: {
      tools: {
        get(name) {
          agent.__getCalls.push([name])
          return registrations.has(name) ? registrations.get(name).def : (agent.registered ? READ_IMAGE_DEF : undefined)
        },
        register(def, options) {
          agent.__registerCalls.push({ def, options })
          registrations.set(def.name, { def, options })
          return () => {
            agent.disposed = true
            registrations.delete(def.name)
          }
        },
      },
    },
  }
  agent.__registerCalls = []
  agent.__getCalls = []
  agent.__shadowOptions = () => registrations.get('read_image')?.options
  agent.__shadowDef = () => registrations.get('read_image')?.def
  return agent
}

/** Fire the system-prompt/assemble listener, the guard's decision source. */
async function assemble(host, agent, { modelSelection } = {}) {
  const handler = host.state.events.get('system-prompt/assemble')
  assert.equal(typeof handler, 'function')
  const assembly = { sections: [], tools: [], contexts: [], variables: {} }
  await handler(assembly, { agent, ...(modelSelection === undefined ? {} : { modelSelection }) }, async () => assembly)
}

/** The when condition as installed on an agent's shadow (or a fresh one). */
function shadowCondition(host, agent) {
  const options = agent.__shadowOptions()
  assert.ok(options !== undefined && typeof options.when === 'function', 'the shadow carries a when condition')
  return options.when
}

// ---- readImageWhen：工具表可见性的布尔判定（内核按 step 的 modelSelection 调用）----

function whenHost({ prepare, resolve, noLlm = false } = {}) {
  const state = { prepareCalls: [], resolveCalls: [], warnings: [] }
  const ctx = {
    get: () => undefined,
    logger: () => ({ warn(message) { state.warnings.push(message) } }),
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
  }
  return { ctx, state }
}

function readConditionFor(host) {
  const condition = readImageWhen(host.ctx)
  assert.equal(typeof condition, 'function')
  return condition
}

test('readImageWhen answers false for a text-only model and true for a multimodal one', async () => {
  const host = whenHost({ prepare: (provider, model) => (model === 'vision-model' ? ['text', 'image'] : ['text']) })
  const condition = readConditionFor(host)

  assert.equal(await condition({ modelSelection: { provider: 'p', model: 'text-model' } }), false, 'text-only: hidden')
  assert.equal(await condition({ modelSelection: { provider: 'p', model: 'vision-model' } }), true, 'multimodal: visible')
  assert.deepEqual(host.state.prepareCalls, [
    { provider: 'p', model: 'text-model' },
    { provider: 'p', model: 'vision-model' },
  ])
})

test('readImageWhen hides the tool when the route is empty or missing', async () => {
  const host = whenHost({ prepare: () => ['text'] })
  const condition = readConditionFor(host)

  assert.equal(await condition({}), false)
  assert.equal(await condition({ modelSelection: undefined }), false)
  assert.equal(await condition({ modelSelection: null }), false)
  assert.equal(await condition({ modelSelection: {} }), false)
  assert.equal(await condition({ modelSelection: { provider: '' } }), false)
  assert.equal(host.state.prepareCalls.length, 0, 'no capability lookup for a missing route')
})

test('readImageWhen keeps the tool visible for unknown or missing modalities', async () => {
  for (const modalities of [undefined, []]) {
    __routeCacheClear()
    const host = whenHost({ prepare: () => modalities })
    const condition = readConditionFor(host)

    assert.equal(await condition({ modelSelection: { provider: 'p', model: 'mystery-model' } }), true, 'unknown modalities stay visible')
  }
})

test('readImageWhen shares the route cache with askImageWhen', async () => {
  const host = whenHost({ prepare: () => ['text'] })
  const readCondition = readConditionFor(host)
  const askCondition = askImageWhen(host.ctx)
  const modelSelection = { provider: 'p', model: 'text-model' }

  assert.equal(await readCondition({ modelSelection }), false)
  assert.equal(await askCondition({ modelSelection }), true)
  assert.deepEqual(host.state.prepareCalls, [{ provider: 'p', model: 'text-model' }], 'one lookup serves both halves')

  __routeCacheClear()
  assert.equal(await readCondition({ modelSelection }), false)
  assert.equal(host.state.prepareCalls.length, 2, 're-queried after the cache is cleared')
})

// ---- installReadImageVisibility：agent/created、清扫、延迟重试与 guard ----

test('agent/created with a text-only route installs a shadow whose when hides read_image', async () => {
  const host = setup({ prepare: () => ['text'] })
  host.install()
  const session = { id: 's1' }
  const agent = makeAgent(session, { options: { provider: 'p', model: 'text-model' } })

  await host.state.events.get('agent/created')({ agent })

  assert.equal(agent.__registerCalls.length, 1, 'the shadow is registered on the agent ctx')
  assert.equal(agent.__registerCalls[0].def, READ_IMAGE_DEF, 'the kernel definition is reused verbatim')
  const when = shadowCondition(host, agent)
  assert.equal(await when({ modelSelection: { provider: 'p', model: 'text-model' } }), false)
  for (const dispose of liveDisposers.splice(0)) dispose()
})

test('agent/created with a multimodal route installs a shadow whose when keeps read_image visible', async () => {
  const host = setup({ prepare: (provider, model) => (model === 'vision-model' ? ['text', 'image'] : ['text']) })
  host.install()
  const session = { id: 's2' }
  const agent = makeAgent(session, { options: { provider: 'p', model: 'vision-model' } })

  await host.state.events.get('agent/created')({ agent })

  assert.equal(agent.__registerCalls.length, 1, 'a shadow is installed for every agent, visible or not')
  const when = shadowCondition(host, agent)
  assert.equal(await when({ modelSelection: { provider: 'p', model: 'vision-model' } }), true)
  assert.equal(await when({ modelSelection: { provider: 'p', model: 'text-model' } }), false, 'the same shadow flips on a text-only route')
  for (const dispose of liveDisposers.splice(0)) dispose()
})

test('agents already live when the plugin loads get the shadow immediately (old-session fix)', async () => {
  const host = setup({ prepare: () => ['text'] })
  const session = { id: 'old-session' }
  const agent = makeAgent(session, { options: { provider: 'p', model: 'text-model' } })
  host.registry.set(session.id, agent)

  host.install()

  assert.equal(agent.__registerCalls.length, 1, 'the install-time sweep shadows live agents')
  assert.deepEqual(host.state.shadows, [agent])
  const when = shadowCondition(host, agent)
  assert.equal(await when({ modelSelection: { provider: 'p', model: 'text-model' } }), false)
  for (const dispose of liveDisposers.splice(0)) dispose()
})

test('read_image not yet registered defers the shadow and retries on llm/adapters-updated', async () => {
  const host = setup({ prepare: () => ['text'], registered: false })
  host.install()
  const session = { id: 's-defer' }
  const agent = makeAgent(session, { options: { provider: 'p', model: 'text-model' }, registered: false })
  host.registry.set(session.id, agent)

  await host.state.events.get('agent/created')({ agent })

  assert.equal(agent.__registerCalls.length, 0, 'no shadow while read_image is unregistered')
  assert.deepEqual(host.state.deferrals, [agent])

  // The kernel registers read_image; the adapters-updated retry sweeps live
  // agents, and the agent's own get now resolves to the definition.
  agent.registered = true
  host.ctx.tools.get = () => READ_IMAGE_DEF
  host.state.events.get('llm/adapters-updated')()

  assert.equal(agent.__registerCalls.length, 1, 'the deferred shadow lands after the retry')
  const when = shadowCondition(host, agent)
  assert.equal(await when({ modelSelection: { provider: 'p', model: 'text-model' } }), false)
  for (const dispose of liveDisposers.splice(0)) dispose()
})

test('the guard denies read_image for a text-only decision and allows it for multimodal', async () => {
  const host = setup({ prepare: (provider, model) => (model === 'vision-model' ? ['text', 'image'] : ['text']) })
  host.install()
  const guard = host.state.guards[0]
  const textAgent = makeAgent({ id: 's-guard-text' }, { options: { provider: 'p', model: 'text-model' } })
  const visionAgent = makeAgent({ id: 's-guard-vision' }, { options: { provider: 'p', model: 'vision-model' } })
  host.registry.set(textAgent.session.id, textAgent)
  host.registry.set(visionAgent.session.id, visionAgent)
  await host.state.events.get('agent/created')({ agent: textAgent })
  await host.state.events.get('agent/created')({ agent: visionAgent })

  // No decision yet: nothing is denied (a call cannot exist without an assembly).
  assert.equal(guard({ name: 'read_image', agent: textAgent }), undefined)

  await assemble(host, textAgent, { modelSelection: { provider: 'p', model: 'text-model' } })
  await assemble(host, visionAgent, { modelSelection: { provider: 'p', model: 'vision-model' } })

  const reason = guard({ name: 'read_image', agent: textAgent })
  assert.equal(typeof reason, 'string')
  assert.match(reason, /only applies to models that can see images/)
  assert.equal(guard({ name: 'read_image', agent: visionAgent }), undefined, 'multimodal decisions are never denied')
  assert.equal(guard({ name: 'bash', agent: textAgent }), undefined, 'other tools are untouched')
  assert.equal(guard({ name: 'read_image' }), undefined, 'an agent-less execution is allowed')
  assert.equal(guard({ name: 'read_image', agent: { session: { id: 'never-assembled' } } }), undefined)
  for (const dispose of liveDisposers.splice(0)) dispose()
})

test('dispose removes the shadow, guard, listeners, and module-level pending state', async () => {
  // Install #1 defers an agent while read_image is unregistered.
  const host = setup({ prepare: () => ['text'], registered: false })
  const session = { id: 's-dispose' }
  const agent = makeAgent(session, { options: { provider: 'p', model: 'text-model' }, registered: false })
  const dispose = host.install()

  await host.state.events.get('agent/created')({ agent })
  assert.deepEqual(host.state.deferrals, [agent], 'the agent is deferred, not shadowed')

  dispose()

  assert.deepEqual(
    host.state.disposers.sort(),
    ['guard', 'on:agent/created', 'on:llm/adapters-updated', 'on:system-prompt/assemble'].sort(),
    'the guard and all three listeners are disposed',
  )

  // The last dispose resets module-level pending state: a fresh install must
  // not inherit the old agent's deferral.
  const host2 = setup({ prepare: () => ['text'], registered: false })
  const agent2 = makeAgent({ id: 's-dispose2' }, { options: { provider: 'p', model: 'text-model' }, registered: false })
  const dispose2 = host2.install()
  await host2.state.events.get('agent/created')({ agent: agent2 })
  assert.deepEqual(host2.state.deferrals, [agent2], 'only the new agent is deferred, no stale module state')
  for (const dispose of liveDisposers.splice(0)) dispose()
  dispose2()
})

test('a live agent shadow is unwound by its install dispose', () => {
  const host = setup({ prepare: () => ['text'] })
  const session = { id: 's-unwind' }
  const agent = makeAgent(session, { options: { provider: 'p', model: 'text-model' } })
  host.registry.set(session.id, agent)
  const dispose = host.install()

  assert.equal(agent.__registerCalls.length, 1)
  assert.equal(agent.disposed, undefined, 'the shadow is live while the install is')

  dispose()
  assert.equal(agent.disposed, true, 'disposing the install unwinds the agent shadow')
})

test('without an agents service the install still wires agent/created and the guard', async () => {
  const host = setup({ prepare: () => ['text'], noAgents: true })
  host.install()
  const session = { id: 's-noagents' }
  const agent = makeAgent(session, { options: { provider: 'p', model: 'text-model' } })

  await host.state.events.get('agent/created')({ agent })

  assert.equal(agent.__registerCalls.length, 1, 'agent/created still installs a shadow')
  assert.equal(host.state.guards.length, 1)
  for (const dispose of liveDisposers.splice(0)) dispose()
})

// ---- 与 ask_image_for_llm 的互斥一致性：同一路由在两侧判定相反 ----

test('a route flip flips ask_image_for_llm and read_image oppositely', async () => {
  const prepare = (provider, model) => (model === 'vision-model' ? ['text', 'image'] : ['text'])
  const host = setup({ prepare })
  host.install()

  // The ask_image when, exactly as apply() wires it.
  const askWhen = askImageWhen(host.ctx)
  assert.equal(typeof askWhen, 'function')

  const session = { id: 's-flip' }
  const agent = makeAgent(session, { options: { provider: 'p', model: 'text-model' } })
  host.registry.set(session.id, agent)
  await host.state.events.get('agent/created')({ agent })
  const readWhen = shadowCondition(host, agent)

  const textSelection = { modelSelection: { provider: 'p', model: 'text-model' } }
  const visionSelection = { modelSelection: { provider: 'p', model: 'vision-model' } }

  // Text-only: ask_image visible, read_image hidden.
  assert.equal(await askWhen(textSelection), true)
  assert.equal(await readWhen(textSelection), false)

  // Multimodal: ask_image hidden, read_image visible.
  assert.equal(await askWhen(visionSelection), false)
  assert.equal(await readWhen(visionSelection), true)

  // Both judge through the same shared capability cache: one lookup per route.
  assert.deepEqual(host.state.prepareCalls, [
    { provider: 'p', model: 'text-model' },
    { provider: 'p', model: 'vision-model' },
  ])
  for (const dispose of liveDisposers.splice(0)) dispose()
})
