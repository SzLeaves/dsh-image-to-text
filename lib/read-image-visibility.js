/**
 * Visibility for the kernel-global `read_image` tool, mirroring
 * `lib/visibility.js` but inverted: `read_image` follows each step's model
 * selection exactly like `ask_image_for_llm` does, so text-only models never
 * see it and multimodal models always do.
 *
 * `read_image` is registered globally by dsh-tool-fs with no `when` condition,
 * so a plugin cannot attach one to the global registration — every model would
 * see it and the kernel only rejects the call at execution time (the route
 * gate). A1 instead registers a SCOPED shadow of the same definition on each
 * agent's own ctx (`agent.ctx.tools.register(def, { when })`): the cordis
 * traceable service resolves the method call against the agent's scoped
 * context, so the registration lands in that agent's own tool layer, and
 * `tools.view(agent)` lets the nearer scoped registration shadow the global
 * one. The shadow carries the kernel's own definition verbatim, so execution
 * still goes through dsh-tool-fs's executor — only step admission is decided
 * here, per step, by the same capability lookup `ask_image_for_llm` uses
 * (shared `isTextOnlyRoute` + `routeCache`, so the two halves can never
 * disagree).
 *
 * The `when` condition is `askImageWhen` inverted: hide `read_image` when the
 * captured route is empty (no selection yet — the text-only default) or known
 * text-only; keep it visible for multimodal and unknown routes.
 *
 * Lifecycle:
 *  - install-time sweep: every live agent in `ctx.get('agents').list()` gets a
 *    shadow immediately, so sessions that existed before this plugin loaded are
 *    fixed on their next step with no reliance on event-maintained state.
 *  - `agent/created`: new agents get a shadow as soon as they are announced.
 *  - deferred: when `read_image` is not yet registered (extreme startup
 *    ordering — dsh-tool-fs composes later), retry on `llm/adapters-updated`
 *    and the next `agent/created`. Until the shadow lands, the guard still
 *    denies a queued call for a text-only agent, so the window is no worse than
 *    the unfiltered v0.3.0 behaviour.
 *  - per step: `tools.resolve` evaluates the shadow's `when` with the step's
 *    captured `modelSelection`; a text-only route excludes read_image from that
 *    step's admitted tool set, so the model never sees it.
 *  - guard: the `system-prompt/assemble` listener records the latest decision
 *    per agent; `tools.guard` denies a queued `read_image` execution only when
 *    that agent's latest decision was text-only, catching the small window
 *    where a model changed after the last assembly but before execution.
 *
 * Every failure answers "keep read_image visible": a multimodal model keeps its
 * native tool, and a text-only model is only ever one extra tool in the window
 * the guard covers. The module must never throw into the agent lifecycle.
 */

import { isTextOnlyRoute, normaliseRoute } from './visibility.js'

const GUARD_REASON = 'read_image only applies to models that can see images'

/** Never throws: a missing or broken logger must not break a step decision. */
function loggerWarn(ctx, message) {
  try {
    ctx?.logger?.('image-to-text')?.warn(message)
  } catch {
    // No logger at all: stay silent rather than throw.
  }
}

/**
 * Live installs of the listeners. Like `installVisibility`, the last dispose
 * clears module-level state so a reload cannot serve stale registrations.
 */
let installs = 0

/**
 * Agents whose shadow has not been installed yet because `read_image` was not
 * registered when they were created; re-attempted on `llm/adapters-updated`
 * and the next `agent/created`.
 */
let pendingAgents = new WeakSet()

/**
 * How many agents are currently deferred. `WeakSet` has no `.size`, so the
 * retry listener uses this counter to skip the sweep entirely when nothing is
 * pending (the sweep would otherwise run on every adapter update for no work).
 */
let pendingCount = 0

/**
 * Agents that currently carry a shadow, across live installs, so two concurrent
 * installs cannot register the same name twice in one agent's layer (the
 * scoped store throws on duplicate names). The count drops to zero only when
 * every install that touched the agent is disposed; the disposer is then
 * invoked exactly once.
 */
const shadowedAgents = new WeakMap()

/**
 * The `when` condition for the read_image shadow: `askImageWhen` inverted.
 *
 * Evaluated by `tools.resolve` on every step with that step's own captured
 * `modelSelection`. An empty route hides the tool (no selection yet means the
 * caller cannot have a step model; the text-only default is the safe answer,
 * and the guard still denies a stray queued call). A known text-only route
 * hides it; multimodal and unknown routes keep it visible — hiding read_image
 * from a model that can see images would be the very bug this fixes.
 *
 * Never throws: any failure keeps the tool visible, the safe direction.
 *
 * @param ctx - host context (`llm` for the capability lookup, `logger`).
 * @returns the condition, or `undefined` when it cannot be built (callers then
 *   leave read_image unconditional — the kernel-global status quo).
 */
export function readImageWhen(ctx) {
  try {
    const condition = async ({ modelSelection }) => {
      const route = normaliseRoute(modelSelection)
      // Mirror askImageWhen: no captured selection means no step model yet;
      // hiding read_image is the text-only default the design doc specifies.
      if (route === undefined) return false
      try {
        return !(await isTextOnlyRoute(ctx, route))
      } catch (error) {
        loggerWarn(ctx, `read_image when check failed, keeping the tool visible: ${String(error)}`)
        return true
      }
    }
    return condition
  } catch {
    return undefined
  }
}

/**
 * Install the scoped read_image shadow for one agent.
 *
 * The definition is read from the agent's own scoped view first (in case a
 * parent scope already shadowed it) and falls back to the plugin's global view,
 * which is the kernel registration from dsh-tool-fs. It is reused verbatim, so
 * file operations still go through dsh-tool-fs. The registration itself is made
 * through the agent's own ctx, which the cordis traceable service resolves
 * against the agent's scope — the shadow therefore lives in that agent's tool
 * layer and its disposer unwinds with the agent's fiber.
 *
 * When `read_image` is not registered yet (extreme startup ordering), the agent
 * is remembered and retried on `llm/adapters-updated` and the next
 * `agent/created`.
 *
 * Never throws: a failure leaves the kernel-global read_image visible.
 */
function installShadow(ctx, agent, state) {
  try {
    if (agent === undefined || agent === null) return
    const tools = agent.ctx?.tools
    if (tools === undefined || tools === null) return
    let def
    try {
      def = tools.get?.('read_image') ?? ctx.tools.get('read_image')
    } catch {
      def = undefined
    }
    if (def === undefined) {
      // Not yet registered; remember and retry. The guard still covers the
      // window, so read_image being visible is no worse than v0.3.0.
      if (!pendingAgents.has(agent)) pendingCount += 1
      pendingAgents.add(agent)
      state.onDeferred?.(agent)
      return
    }
    if (pendingAgents.delete(agent)) pendingCount -= 1

    // Already carrying a shadow from another live install: record the extra
    // reference but do not register the name a second time.
    const existing = shadowedAgents.get(agent)
    if (existing !== undefined) {
      existing.count += 1
      state.releases.push(() => {
        existing.count -= 1
        if (existing.count === 0) {
          shadowedAgents.delete(agent)
          try {
            existing.disposer()
          } catch {
            // Contained below by the caller's disposal wrapper.
          }
        }
      })
      return
    }

    const condition = readImageWhen(ctx)
    const shadowOptions = condition === undefined ? {} : { when: condition }
    const disposer = tools.register(def, shadowOptions)
    shadowedAgents.set(agent, { count: 1, disposer })
    state.releases.push(() => {
      const entry = shadowedAgents.get(agent)
      if (entry === undefined) return
      entry.count -= 1
      if (entry.count === 0) {
        shadowedAgents.delete(agent)
        try {
          disposer()
        } catch {
          // Contained by the caller's disposal wrapper.
        }
      }
    })
    state.onShadow?.(agent, def)
  } catch (error) {
    state.onError?.(error, agent)
  }
}

/**
 * Install the read_image visibility keeper.
 *
 * Not wrapped in `ctx.effect` on purpose: the caller owns the lifecycle
 * (index.js hands the returned disposer to `ctx.effect`), so a failed install
 * unwinds exactly the way a disabled plugin does.
 *
 * @param ctx - plugin context (`on`, `get('agents')`, `tools`, `logger`, `llm`).
 * @param options - reserved for diagnostics/test hooks (`onShadow`,
 *   `onDeferred`, `onError`); none are used in production today.
 * @returns a single disposer that removes the guard, the listeners, and every
 *   per-agent shadow registration.
 */
export function installReadImageVisibility(ctx, options = {}) {
  installs += 1

  const logger = ctx.logger('image-to-text')
  const on = typeof ctx.on === 'function' ? ctx.on.bind(ctx) : undefined
  const agentsService = typeof ctx.get === 'function' ? ctx.get('agents') : undefined

  /** Per-install shadow disposers, so dispose can unwind every registration. */
  const releases = []

  /** Never throws: diagnostics must not be able to break a lifecycle. */
  function loggerWarn(message) {
    try {
      logger.warn(message)
    } catch {
      // No logger at all: stay silent rather than throw.
    }
  }

  const state = { releases, onShadow: options.onShadow, onDeferred: options.onDeferred, onError: options.onError }

  // Install-time sweep: sessions that existed before this plugin loaded get
  // their shadow right now, with no event history to rely on.
  if (agentsService !== undefined && typeof agentsService.list === 'function') {
    try {
      const live = agentsService.list() ?? []
      for (const agent of live) {
        installShadow(ctx, agent, state)
      }
    } catch (error) {
      loggerWarn(`read_image install sweep failed: ${String(error)}`)
    }
  }

  // New agents get a shadow as soon as they are announced; the agent's own ctx
  // is fully composed by then, so its tool layer can be written immediately.
  const disposeCreated = on?.('agent/created', ({ agent }) => {
    installShadow(ctx, agent, state)
  })

  // The adapter catalog changed: retry any agent that was deferred because
  // read_image had not been registered when it was created.
  const disposeRetry = on?.('llm/adapters-updated', () => {
    if (pendingCount === 0) return
    if (agentsService === undefined || typeof agentsService.list !== 'function') return
    for (const agent of agentsService.list() ?? []) {
      if (pendingAgents.has(agent)) installShadow(ctx, agent, state)
    }
  })

  // Per-install so a reload cannot inherit a decision taken for an old agent.
  const decisionByAgent = new WeakMap()

  // Record the latest decision per agent at the same point ask_image's section
  // is decided. The kernel hands this listener the same captured
  // `modelSelection` it gave `tools.resolve` for the step, so this decision and
  // the `when` condition agree by construction. A failure leaves the agent
  // undecided (guard allows), the safe direction.
  const disposeAssembly = on?.('system-prompt/assemble', async (_assembly, context, next) => {
    const agent = context?.agent
    if (agent === undefined) return next()
    const inner = await next()
    let textOnly = false
    try {
      const route = normaliseRoute(context?.modelSelection)
      textOnly = route !== undefined ? await isTextOnlyRoute(ctx, route) : false
    } catch (error) {
      loggerWarn(`read_image decision failed, treating model as image capable: ${String(error)}`)
    }
    decisionByAgent.set(agent, { textOnly })
    return inner
  })

  // Last line of defense: a call decided under a text-only model can still be
  // queued when the model switches before it executes. The step's tool set no
  // longer admits it, but the executor still sees the call; deny it instead of
  // spending a reader request. Multimodal decisions must never be denied, and
  // unknown agents are allowed through (a call cannot exist without an assembly
  // that populated the map).
  const disposeGuard = ctx.tools?.guard?.(exec => {
    if (exec?.name !== 'read_image') return undefined
    if (exec.agent === undefined || exec.agent === null) return undefined
    const decision = decisionByAgent.get(exec.agent)
    if (decision?.textOnly !== true) return undefined
    return GUARD_REASON
  })

  return () => {
    for (const dispose of [disposeCreated, disposeRetry, disposeAssembly, disposeGuard]) {
      if (typeof dispose !== 'function') continue
      try {
        dispose()
      } catch (error) {
        loggerWarn(`disposing read_image visibility failed: ${String(error)}`)
      }
    }
    for (const release of releases) {
      try {
        release()
      } catch (error) {
        loggerWarn(`disposing a read_image shadow failed: ${String(error)}`)
      }
    }
    installs -= 1
    if (installs === 0) {
      pendingAgents = new WeakSet()
      pendingCount = 0
    }
  }
}
