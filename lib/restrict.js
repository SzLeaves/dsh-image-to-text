/**
 * The `read_image` mirror of `lib/visibility.js`.
 *
 * `read_image` is a kernel-global tool registered by dsh-tool-fs; a plugin
 * cannot attach a `when` condition to it. The only per-agent lever is a
 * scoped `tools.restrict({ deny: [...] })`, which is a static layer: it has no
 * per-step evaluation hook. So this module keeps each live agent's restriction
 * in sync with its model by re-applying it when the model changes.
 *
 * The rule is the exact mirror of ask_image: a text-only model must not see
 * `read_image` (it only round-trips placeholders back to the model), while a
 * model that sees images itself must. `isTextOnlyRoute` is shared with
 * `visibility.js`, so the two halves of the mutual exclusion can never
 * disagree, and both share one capability cache.
 *
 * Lifecycle:
 *  - `agent/created`: judge the agent's initial route (its options, then the
 *    deployment default) and set the restriction if it is text-only. Model
 *    switches arrive as `model/selection` events, so creation is the one
 *    moment a new agent may need a restriction without one.
 *  - `session/event` with `model/selection`: judge the newly selected route
 *    and flip the restriction when the modality changed. Selecting the same
 *    route again never fires the event (the kernel compares), so no flip is
 *    needed.
 *  - agent disposal: the restriction is a layer on the agent's own scoped ctx,
 *    so `agent.ctx` unwinds with the agent and the restriction lifts itself.
 *    Nothing to clean up here.
 *
 * Every failure answers "leave `read_image` visible" — the safe direction: a
 * model that can see images keeps its native tool, and a text-only model is
 * only ever one extra tool. The module must never throw into the agent
 * lifecycle, so all judgment is contained.
 */

import { isTextOnlyRoute } from './visibility.js'

/** One live restriction disposer per session; Weak so entries drop with it. */
const denyBySession = new WeakMap()

/**
 * Per-session FIFO so two `model/selection` events for the same agent cannot
 * interleave their async capability lookups and apply restrictions out of
 * order (a stale "text-only" answer winning over a newer "multimodal" one).
 * The previous job's chain is only awaited to serialize; a failed job must not
 * block the next, so the chain swallows nothing but keeps resolving.
 */
const syncChains = new WeakMap()

/** Queue `job` after the previous sync for the same session; never throws. */
function enqueueSync(session, job) {
  const tail = syncChains.get(session) ?? Promise.resolve()
  const next = tail.then(job, job)
  syncChains.set(session, next.catch(() => undefined))
}

/** Never throws: diagnostics must not be able to break an agent lifecycle. */
function loggerWarn(ctx, message) {
  try {
    const logger = ctx?.logger
    if (typeof logger === 'function') logger('image-to-text').warn(message)
  } catch {
    // No logger at all: stay silent rather than throw.
  }
}

/** Accept only a usable provider/model pair; anything else is "no route". */
function normaliseRoute(value) {
  const provider = value?.provider
  const model = value?.model
  if (typeof provider !== 'string' || provider.length === 0) return undefined
  if (typeof model !== 'string' || model.length === 0) return undefined
  return { provider, model }
}

/**
 * The route an agent was created with, then the deployment default. Mirrors
 * the fallback chain in visibility.js (minus the session sources, which this
 * module never needs: initial state has no request history).
 */
function initialRoute(ctx, agent) {
  try {
    const options = normaliseRoute(agent?.options)
    if (options !== undefined) return options
  } catch {
    // Fall through to the deployment default.
  }
  try {
    const defaultModel = typeof ctx?.get === 'function' ? ctx.get('agentDefaultModel') : undefined
    if (defaultModel !== undefined && typeof defaultModel.currentSelection === 'function') {
      const route = normaliseRoute(defaultModel.currentSelection())
      if (route !== undefined) return route
    }
  } catch {
    // No default: treat as unknown, keep read_image visible.
  }
  return undefined
}

/**
 * Apply or lift the `read_image` denial for one agent to match its route.
 * Returns the new restriction disposer, or `undefined` when no denial applies.
 *
 * Never throws: a failure leaves `read_image` visible (the safe direction).
 */
async function syncRestriction(ctx, agent, route) {
  try {
    const session = agent?.session
    if (session === undefined) return undefined
    const textOnly = route === undefined ? false : await isTextOnlyRoute(ctx, route)
    if (!textOnly) {
      const disposer = denyBySession.get(session)
      if (disposer === undefined) return undefined
      denyBySession.delete(session)
      try {
        disposer()
      } catch (error) {
        loggerWarn(ctx, `lifting read_image restriction failed: ${String(error)}`)
      }
      return undefined
    }
    if (denyBySession.has(session)) return undefined
    let disposer
    try {
      // The traceable service makes `agent.ctx.tools` resolve against the
      // agent's own scope, so `restrict` writes to the agent's tool layer and
      // its disposer unwinds with the agent's fiber. Same call dsh-subagent
      // uses for composition tool filters.
      disposer = agent.ctx.tools.restrict({ deny: ['read_image'] })
    } catch (error) {
      loggerWarn(ctx, `cannot restrict read_image for ${String(agent?.id)}: ${String(error)}`)
      return undefined
    }
    denyBySession.set(session, disposer)
    return disposer
  } catch (error) {
    loggerWarn(ctx, `read_image restriction sync failed: ${String(error)}`)
    return undefined
  }
}

/**
 * Install the read_image restriction keeper.
 *
 * Not wrapped in `ctx.effect` here on purpose: the caller owns the lifecycle
 * (index.js hands the returned disposer to `ctx.effect`), so a failed install
 * unwinds exactly the way a disabled plugin does.
 *
 * @param ctx - host context exposing `on`, `get('agents')`, and `llm`.
 * @returns disposer removing both listeners.
 */
export function installReadImageRestriction(ctx) {
  const on = typeof ctx?.on === 'function' ? ctx.on.bind(ctx) : undefined
  const agents = typeof ctx?.get === 'function' ? ctx.get('agents') : undefined

  const disposeCreated = on?.('agent/created', async ({ agent }) => {
    // The agent's own ctx is fully composed before `agent/created` is
    // announced, so its tools layer can be restricted immediately.
    const session = agent?.session
    if (session === undefined) return
    const route = initialRoute(ctx, agent)
    enqueueSync(session, () => syncRestriction(ctx, agent, route))
  })

  const disposeSelection = on?.('session/event', (session, event) => {
    if (event?.type !== 'model/selection') return
    const route = normaliseRoute(event.data)
    if (route === undefined) return
    // A live agent may not exist yet (the selection event can land before the
    // registry announces it); leave the state for agent/created to judge.
    const agent = agents?.get?.(session?.id)
    if (agent === undefined) return
    enqueueSync(session, () => syncRestriction(ctx, agent, route))
  })

  return () => {
    for (const dispose of [disposeCreated, disposeSelection]) {
      if (typeof dispose !== 'function') continue
      try {
        dispose()
      } catch (error) {
        loggerWarn(ctx, `disposing read_image restriction failed: ${String(error)}`)
      }
    }
  }
}
