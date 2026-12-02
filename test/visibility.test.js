// 保证 ask_image_for_llm 的 when 条件与提示段只作用于纯文本模型：路由判定按
// pending→请求头→创建路由→默认模型，能力判定共享缓存且有 guard 兜底。
// 工具表本身不再被瀑布改写（内核从自己的集合重建工具表），所以这里断言
// 的是提示段文本的填充与 askImageWhen 的布尔判定，而不是 result.tools。
import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'

import { __routeCacheClear, askImageWhen, installVisibility, recentDecisions, SECTION_NAME } from '../lib/visibility.js'

beforeEach(() => {
  __routeCacheClear()
})

// Every install stays live until the last test disposes them all; module-level
// state is only dropped when the final instance goes away.
const liveDisposers = []

function setup({ resolve, prepare, text = 'SECTION BODY' } = {}) {
  const services = {}
  const state = {
    sections: [],
    events: new Map(),
    guards: [],
    warnings: [],
    resolveCalls: [],
    prepareCalls: [],
    disposers: [],
  }

  const ctx = {
    get(name) {
      return services[name]
    },
    systemPrompt: {
      section(options) {
        state.sections.push(options)
        return () => state.disposers.push('section')
      },
      getSectionOrder(name) {
        state.orderFor = name
        return 10
      },
    },
    on(event, handler) {
      state.events.set(event, handler)
      return () => state.disposers.push(`on:${event}`)
    },
    tools: {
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
      // Only present when a test opts in: without it the code must fall back to
      // the unpatched resolver, which is what the rest of these tests exercise.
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

  const dispose = installVisibility(ctx, { text })
  liveDisposers.push(dispose)
  return { ctx, services, state, dispose }
}

function headerAgent(model, { provider = 'provider', session = {} } = {}) {
  return {
    session: {
      ...session,
      requestHeader: () => ({ config: { provider, model } }),
    },
  }
}

function makeAssembly() {
  return {
    tools: [{ name: 'read_image' }, { name: 'ask_image_for_llm' }, { name: 'bash' }],
    sections: [
      { name: SECTION_NAME, text: '' },
      { name: 'other:section', text: 'keep me' },
    ],
    contexts: [{ name: 'ctx' }],
    variables: { a: 1 },
  }
}

function assemble(setupResult, assembly, context = {}) {
  const handler = setupResult.state.events.get('system-prompt/assemble')
  assert.equal(typeof handler, 'function')
  return handler(assembly, context, async () => assembly)
}

test('install registers the placeholder section once, at TOOL_READ + 1, with empty text', () => {
  const { state } = setup()
  assert.equal(state.sections.length, 1)
  assert.deepEqual(state.sections[0], {
    name: SECTION_NAME,
    order: 11,
    text: '',
    interpolate: false,
  })
  assert.equal(state.orderFor, 'TOOL_READ')
})

test('a text-only model receives the section text and the tool table is left untouched', async () => {
  const { state } = setup()
  const agent = headerAgent('text-model')
  const assembly = makeAssembly()

  const result = await assemble({ state }, assembly, { agent })

  assert.notEqual(result, assembly)
  assert.equal(result.tools, assembly.tools, 'the waterfall never rewrites the tool table')
  assert.deepEqual(result.tools.map(tool => tool.name), ['read_image', 'ask_image_for_llm', 'bash'])
  assert.equal(result.sections[0].text, 'SECTION BODY')
  assert.equal(result.sections[1].text, 'keep me')

  assert.equal(assembly.tools.length, 3, 'the input assembly is not mutated')
  assert.equal(assembly.sections[0].text, '')
  assert.deepEqual(state.resolveCalls, [['provider', 'text-model']])
})

test('an image-capable model leaves the section empty and the assembly untouched', async () => {
  const { state } = setup()
  const agent = headerAgent('vision-model')
  const assembly = makeAssembly()

  const result = await assemble({ state }, assembly, { agent })

  assert.equal(result, assembly, 'no rewrite happens when the model sees images')
  assert.equal(result.sections[0].text, '')
  assert.equal(assembly.sections[0].text, '')
  assert.deepEqual(state.resolveCalls, [['provider', 'vision-model']])
})

test('unknown or empty modalities are treated as image capable, not text only', async () => {
  for (const modalities of [undefined, []]) {
    __routeCacheClear()
    const { state } = setup({
      resolve: async (provider, model) => ({ provider, id: model, inputModalities: modalities }),
    })
    const agent = headerAgent('mystery-model')
    const assembly = makeAssembly()

    const result = await assemble({ state }, assembly, { agent })
    assert.equal(result, assembly)
    assert.equal(result.sections[0].text, '')
  }
})

test('an assembly without context.agent is handed through unchanged', async () => {
  const { state } = setup()
  const sentinel = { sections: [], tools: [] }
  const handler = state.events.get('system-prompt/assemble')

  const result = await handler(makeAssembly(), {}, async () => sentinel)

  assert.equal(result, sentinel)
  assert.deepEqual(state.resolveCalls, [])
})

test('the pending model selection wins over the session request header', async () => {
  const { services, state } = setup()
  const agent = headerAgent('vision-model', { session: { id: 's1' } })
  services.sessionProjections = {
    stateOf(session, key) {
      assert.equal(session, agent.session)
      assert.equal(key, 'modelSelection')
      return { pending: { provider: 'provider', model: 'text-model' }, lastUsed: null }
    },
  }

  const result = await assemble({ state }, makeAssembly(), { agent })

  assert.deepEqual(state.resolveCalls, [['provider', 'text-model']])
  assert.equal(result.sections[0].text, 'SECTION BODY')
})

test('the route recorded during assembly wins over the session sources', async () => {
  const { services, state } = setup()
  // The session sources point at the deployment default: the choice made by the
  // kernel's own selection listener is what this step actually runs on.
  const agent = { session: { id: 's3' } }
  services.agentDefaultModel = {
    currentSelection: () => ({ provider: 'provider', model: 'vision-model' }),
  }
  const handler = state.events.get('system-prompt/assemble')
  const assembly = makeAssembly()

  const result = await handler(assembly, { agent }, async () => ({
    ...assembly,
    variables: { provider: 'provider', model: 'text-model' },
  }))

  assert.deepEqual(state.resolveCalls, [['provider', 'text-model']])
  assert.equal(result.sections[0].text, 'SECTION BODY')
})

test('the agent creation route is used before the deployment default', async () => {
  const { services, state } = setup()
  const agent = { session: { id: 'child' }, options: { provider: 'provider', model: 'text-model' } }
  services.agentDefaultModel = {
    currentSelection: () => ({ provider: 'provider', model: 'vision-model' }),
  }

  const result = await assemble({ state }, makeAssembly(), { agent })

  assert.deepEqual(state.resolveCalls, [['provider', 'text-model']], 'the subagent route wins over the deployment default')
  assert.equal(result.sections[0].text, 'SECTION BODY')
})

test('the request header wins over the agent creation route', async () => {
  const { services, state } = setup()
  services.sessionProjections = {
    stateOf() {
      return { pending: null }
    },
  }
  const agent = headerAgent('vision-model', { session: { id: 's3' } })
  agent.options = { provider: 'provider', model: 'text-model' }
  const assembly = makeAssembly()

  const result = await assemble({ state }, assembly, { agent })

  assert.deepEqual(state.resolveCalls, [['provider', 'vision-model']])
  assert.equal(result, assembly, 'a vision route means no rewrite at all')
  assert.equal(result.sections[0].text, '')
})

test('a failure below next() propagates and leaves the guard undecided', async () => {
  const { state } = setup()
  const agent = headerAgent('text-model')
  const handler = state.events.get('system-prompt/assemble')

  await assert.rejects(
    () => handler(makeAssembly(), { agent }, async () => { throw new Error('inner failed') }),
    /inner failed/,
  )
  assert.deepEqual(state.resolveCalls, [], 'no route lookup happens for a failed assembly')

  const executed = { name: 'ask_image_for_llm', agent }
  assert.equal(state.guards[0](executed), undefined, 'a failed assembly does not silently hide the tool')
})

test('the request header is used when no selection is pending', async () => {
  const { services, state } = setup()
  const agent = headerAgent('text-model')

  services.sessionProjections = {
    stateOf() {
      return { pending: null }
    },
  }

  const result = await assemble({ state }, makeAssembly(), { agent })

  assert.deepEqual(state.resolveCalls, [['provider', 'text-model']])
  assert.equal(result.sections[0].text, 'SECTION BODY')
})

test('the deployment default is used when the session has neither pending nor header', async () => {
  const { services, state } = setup()
  const agent = { session: { id: 's2' } }
  services.agentDefaultModel = {
    currentSelection: () => ({ provider: 'provider', model: 'text-model' }),
  }

  const result = await assemble({ state }, makeAssembly(), { agent })

  assert.deepEqual(state.resolveCalls, [['provider', 'text-model']])
  assert.equal(result.sections[0].text, 'SECTION BODY')
})

test('the same route is resolved once and reused', async () => {
  const { state } = setup()
  const agent = headerAgent('text-model')

  await assemble({ state }, makeAssembly(), { agent })
  await assemble({ state }, makeAssembly(), { agent })

  assert.deepEqual(state.resolveCalls, [['provider', 'text-model']])
})

test('the decision reads prepareCall when the host exposes it', async () => {
  const { state } = setup({
    prepare: () => ['text'],
    resolve: async () => {
      throw new Error('resolveModelInfo must not be consulted while prepareCall exists')
    },
  })
  const agent = headerAgent('text-model')

  const result = await assemble({ state }, makeAssembly(), { agent })

  assert.deepEqual(state.prepareCalls, [{ provider: 'provider', model: 'text-model' }])
  assert.deepEqual(state.resolveCalls, [], 'the bridged resolver is never the source')
  assert.equal(result.sections[0].text, 'SECTION BODY')
})

test('llm/adapters-updated clears the route cache', async () => {
  const { state } = setup()
  const agent = headerAgent('text-model')

  await assemble({ state }, makeAssembly(), { agent })
  state.events.get('llm/adapters-updated')()
  await assemble({ state }, makeAssembly(), { agent })

  assert.equal(state.resolveCalls.length, 2)
})

test('the guard allows ask_image_for_llm for a text-only agent and rejects it for an image-capable one', async () => {
  const { state } = setup()
  const textAgent = headerAgent('text-model')
  const visionAgent = headerAgent('vision-model')
  const guard = state.guards[0]

  assert.equal(guard({ name: 'ask_image_for_llm', agent: textAgent }), undefined, 'unknown agents are allowed')

  await assemble({ state }, makeAssembly(), { agent: textAgent })
  await assemble({ state }, makeAssembly(), { agent: visionAgent })

  assert.equal(guard({ name: 'ask_image_for_llm', agent: textAgent }), undefined)
  const reason = guard({ name: 'ask_image_for_llm', agent: visionAgent })
  assert.equal(typeof reason, 'string')
  assert.match(reason, /only applies to models that cannot see images/)
  assert.match(reason, /provider\/vision-model/, 'the rejection names the route it was decided for')

  assert.equal(guard({ name: 'bash', agent: visionAgent }), undefined)
  assert.equal(guard({ name: 'ask_image_for_llm' }), undefined)
  assert.equal(guard({ name: 'ask_image_for_llm', agent: { session: { id: 'never-assembled' } } }), undefined)
})

test('dispose removes the section, both listeners, and the guard', () => {
  const { state, dispose } = setup()
  dispose()

  assert.deepEqual(
    state.disposers.sort(),
    ['guard', 'on:llm/adapters-updated', 'on:system-prompt/assemble', 'section'].sort(),
  )
})

test('the last dispose drops cached decisions', async () => {
  const installed = setup()
  await assemble(installed, makeAssembly(), { agent: headerAgent('text-model') })
  assert.ok(recentDecisions().length > 0)

  for (const dispose of liveDisposers.splice(0)) dispose()
  assert.deepEqual(recentDecisions(), [])
})

// ---- askImageWhen：工具表可见性的布尔判定（内核按 step 的 modelSelection 调用）----

function whenHost({ prepare, resolve, noLlm = false } = {}) {
  const state = { prepareCalls: [], resolveCalls: [] }
  const ctx = {
    get: () => undefined,
    logger: () => ({ warn() {} }),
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

function conditionFor(host) {
  const condition = askImageWhen(host.ctx)
  assert.equal(typeof condition, 'function')
  return condition
}

test('askImageWhen answers true for a text-only model via prepareCall', async () => {
  const host = whenHost({ prepare: () => ['text'] })
  const condition = conditionFor(host)

  assert.equal(await condition({ modelSelection: { provider: 'p', model: 'text-model' } }), true)
  assert.deepEqual(host.state.prepareCalls, [{ provider: 'p', model: 'text-model' }])
})

test('askImageWhen answers true for a model whose modalities omit image', async () => {
  const host = whenHost({ prepare: () => ['text', 'code'] })
  const condition = conditionFor(host)

  assert.equal(await condition({ modelSelection: { provider: 'p', model: 'code-model' } }), true)
})

test('askImageWhen answers false for a multimodal model', async () => {
  const host = whenHost({ prepare: () => ['text', 'image'] })
  const condition = conditionFor(host)

  assert.equal(await condition({ modelSelection: { provider: 'p', model: 'vision-model' } }), false)
})

test('askImageWhen answers false for unknown or missing modalities', async () => {
  for (const modalities of [undefined, []]) {
    const host = whenHost({ prepare: () => modalities })
    const condition = conditionFor(host)

    assert.equal(await condition({ modelSelection: { provider: 'p', model: 'mystery-model' } }), false)
  }
})

test('askImageWhen answers false when modelSelection is missing or unusable', async () => {
  const host = whenHost({ prepare: () => ['text'] })
  const condition = conditionFor(host)

  assert.equal(await condition({}), false)
  assert.equal(await condition({ modelSelection: undefined }), false)
  assert.equal(await condition({ modelSelection: null }), false)
  assert.equal(await condition({ modelSelection: {} }), false)
  assert.equal(await condition({ modelSelection: { provider: '' } }), false)
  assert.equal(host.state.prepareCalls.length, 0, 'no capability lookup for a missing route')
})

test('askImageWhen falls back to the unpatched resolver without prepareCall', async () => {
  const host = whenHost({ resolve: async (provider, model) => ({ provider, id: model, inputModalities: ['text'] }) })
  const condition = conditionFor(host)

  assert.equal(await condition({ modelSelection: { provider: 'p', model: 'text-model' } }), true)
  assert.deepEqual(host.state.resolveCalls, [['p', 'text-model']])
})

test('askImageWhen hides the tool when the host has no llm service', async () => {
  const host = whenHost({ noLlm: true })
  const condition = conditionFor(host)

  assert.equal(await condition({ modelSelection: { provider: 'p', model: 'text-model' } }), false)
})

test('askImageWhen resolves a route once and re-queries after the cache is cleared', async () => {
  const host = whenHost({ prepare: () => ['text'] })
  const condition = conditionFor(host)
  const modelSelection = { provider: 'p', model: 'text-model' }

  assert.equal(await condition({ modelSelection }), true)
  assert.equal(await condition({ modelSelection }), true)
  assert.deepEqual(host.state.prepareCalls, [{ provider: 'p', model: 'text-model' }], 'cached: one lookup')

  __routeCacheClear()
  assert.equal(await condition({ modelSelection }), true)
  assert.equal(host.state.prepareCalls.length, 2, 're-queried after the cache is cleared')
})
