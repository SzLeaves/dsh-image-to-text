/**
 * Visibility for `ask_image_for_llm` and its prompt section: both exist only
 * while the step's model is known to accept text and nothing else.
 *
 * `ask_image_for_llm` is registered once with a `when` condition. Every step
 * resolves the tool table through `tools.resolve` with that step's captured
 * `modelSelection`, and the condition answers from the same capability lookup
 * the assembly uses — so the tool table actually follows model switches, which
 * filtering an assembled table cannot: the kernel rebuilds the tool list from
 * its own collection after the assemble waterfall returns.
 *
 * The section text is evaluated before the assemble waterfall runs (the kernel
 * renders each section, then hands the rendered assembly to the waterfall), so
 * a conditional `text` would answer for the previous step. The section is
 * therefore registered empty and its text is filled in inside the waterfall,
 * from the same decision, which is also recorded for the guard.
 *
 * `read_image` is deliberately left untouched: it is a kernel-global tool whose
 * availability the kernel itself decides (the route gate rejects calls from
 * models that do not declare image input). This plugin no longer mirrors
 * ask_image_for_llm against it.
 *
 * The read_image half of the mutual exclusion lives in
 * `lib/read-image-visibility.js`, which mirrors this module (inverted) and
 * shares `isTextOnlyRoute`, `normaliseRoute`, and the route cache so the two
 * halves can never disagree.
 */

import { originalResolveModelInfo } from './bridge.js'

export const SECTION_NAME = 'image-to-text:how-to-read'

const GUARD_REASON = 'ask_image_for_llm only applies to models that cannot see images'

/**
 * Resolved route capabilities, keyed by `${provider}\u0000${model}`. The
 * adapter catalog is static between `llm/adapters-updated` events, so one
 * lookup per route is enough; the listener below drops the cache when the
 * catalog changes (for example when a model's declared modalities are edited).
 */
const routeCache = new Map()

/**
 * Recent decisions, newest last, bounded so a long session cannot grow it.
 * Exposed read-only at `GET /plugins/image-to-text/status`: when the tool is
 * missing on a model that should have it, this says which route was used and
 * whether the capability lookup failed.
 */
const decisions = []
const MAX_DECISIONS = 50

/** Live installs of the listeners; the last dispose drops module-level state. */
let installs = 0

function recordDecision(entry) {
  decisions.push({ at: new Date().toISOString(), ...entry })
  if (decisions.length > MAX_DECISIONS) decisions.shift()
}

/** Never throws: diagnostics must not be able to break an assembly. */
function agentIdOf(agent) {
  try {
    return String(agent?.session?.id ?? agent?.id ?? '?')
  } catch {
    return '?'
  }
}

/** Never throws: a malformed route is exactly what this is meant to reveal. */
function routeLabel(route) {
  if (route === undefined || route === null) return undefined
  try {
    return `${String(route.provider)}/${String(route.model)}`
  } catch {
    return '?'
  }
}

/** The recent visibility decisions, newest last. Read-only diagnostic. */
export function recentDecisions() {
  return decisions.map(entry => ({ ...entry }))
}

/** Test-only hook: forget every resolved route so the next assembly asks again. */
export function __routeCacheClear() {
  routeCache.clear()
}

/**
 * Accept only a usable provider/model pair; anything else counts as "no route"
 * so the next source in the chain gets a turn.
 *
 * Exported so the read_image shadow's `when` (lib/read-image-visibility.js)
 * judges routes with the exact same rule as ask_image_for_llm.
 */
export function normaliseRoute(value) {
  const provider = value?.provider
  const model = value?.model
  if (typeof provider !== 'string' || provider.length === 0) return undefined
  if (typeof model !== 'string' || model.length === 0) return undefined
  return { provider, model }
}

/** The selection queued for the next request, when one is pending. */
function pendingRoute(ctx, agent) {
  const projections = typeof ctx.get === 'function' ? ctx.get('sessionProjections') : undefined
  if (projections === undefined || typeof projections.stateOf !== 'function') return undefined
  const state = projections.stateOf(agent.session, 'modelSelection')
  if (state?.pending === null || state?.pending === undefined) return undefined
  return normaliseRoute(state.pending)
}

/** The route recorded on the session's latest request header. */
function headerRoute(agent) {
  if (typeof agent.session?.requestHeader !== 'function') return undefined
  const config = agent.session.requestHeader()?.config
  return normaliseRoute(config)
}

/**
 * The route this agent was created with. A subagent gets its own provider/model
 * here (`resolveChildAgentOptions` in dsh-subagent) and never records it in the
 * session projection, so before its first request this is the only source that
 * names the model the first assembly will actually call.
 */
function optionsRoute(agent) {
  return normaliseRoute(agent?.options)
}

/** The deployment default, used before the session has any request history. */
function defaultRoute(ctx) {
  const defaultModel = typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : undefined
  if (defaultModel === undefined || typeof defaultModel.currentSelection !== 'function') return undefined
  return normaliseRoute(defaultModel.currentSelection())
}

/**
 * The route this assembly was actually built for. The kernel's model-selection
 * listener writes the chosen provider/model into `assembly.variables` while the
 * same waterfall runs, so this is the same value the request will carry — it
 * covers per-agent routes (subagents, presets) that never reach the session
 * projection or the recorded request header.
 */
function assemblyRoute(assembly) {
  const variables = assembly?.variables
  if (variables === null || typeof variables !== 'object') return undefined
  return normaliseRoute(variables)
}

/**
 * The route this step will actually use, read the same way the kernel's own
 * session controller reads it (pending selection, then the recorded request
 * header, then the agent's own creation route, then the deployment default).
 * Each source is optional: a profile without the service or projection simply
 * falls through, and a changed service shape is a reason to try the next source
 * rather than to fail the assembly.
 */
function currentRoute(ctx, agent) {
  const sources = [
    () => pendingRoute(ctx, agent),
    () => headerRoute(agent),
    () => optionsRoute(agent),
    () => defaultRoute(ctx),
  ]
  for (const read of sources) {
    try {
      const route = read()
      if (route !== undefined) return route
    } catch {
      // Fall through to the next source; the caller treats "no route" as unknown.
    }
  }
  return undefined
}

/**
 * Whether the route is known to accept text and nothing else. Unknown, empty,
 * or absent modalities are not text-only: guessing "text only" would hand a
 * note about a placeholder to a model that can see the image. Resolved answers
 * are cached; a failed lookup is not, so the next assembly can retry.
 *
 * Exported so the ask_image_for_llm `when` and the section decision judge
 * modalities with the exact same answer, sharing one cache.
 */
export async function isTextOnlyRoute(ctx, route) {
  if (route === undefined) return false
  const key = `${route.provider}\u0000${route.model}`
  const cached = routeCache.get(key)
  if (cached !== undefined) return cached

  const modalities = await routeModalities(ctx, route)
  const textOnly = Array.isArray(modalities) && modalities.length > 0 && !modalities.includes('image')
  routeCache.set(key, textOnly)
  return textOnly
}

/**
 * The modalities the request builder itself will see for this route.
 *
 * `llm.prepareCall` is the call dsh-llm makes before it projects images to text
 * placeholders, so the answer here and the request's own behaviour cannot
 * disagree. It also bypasses the admission bridge by construction: the bridge
 * patches only `resolveModelInfo`. Older hosts without `prepareCall` fall back
 * to the unpatched resolver.
 */
async function routeModalities(ctx, route) {
  const llm = ctx?.llm
  if (llm && typeof llm.prepareCall === 'function') {
    const prepared = await llm.prepareCall({ provider: route.provider, model: route.model })
    return prepared?.inputModalities
  }
  // Deliberately not ctx.llm.resolveModelInfo: the admission bridge wraps it and
  // reports image support for text-only models, which is the opposite of what
  // this decision needs.
  const info = await originalResolveModelInfo(ctx)(route.provider, route.model)
  return info?.inputModalities
}

/**
 * Rewrite one assembly in place (by copy) for the given decision. Positions are
 * preserved: only the notice section's text is filled; nothing is pushed or
 * reordered. Returns the input object itself when nothing changed, so callers
 * can rely on identity to tell "we touched this" from "we did not".
 *
 * Tools are deliberately not filtered here: the kernel rebuilds the tool list
 * from its own collection after the assemble waterfall returns, so a rewrite of
 * `assembly.tools` would be discarded. Ask_image's presence is governed by its
 * `when` condition instead.
 */
function applyVisibility(assembly, textOnly, text) {
  if (assembly === null || typeof assembly !== 'object') return assembly

  let sections = assembly.sections
  if (textOnly && text.length > 0 && Array.isArray(sections)) {
    let replaced = false
    const rewritten = sections.map(entry => {
      if (entry?.name !== SECTION_NAME || entry.text === text) return entry
      replaced = true
      return { ...entry, text }
    })
    if (replaced) sections = rewritten
  }

  if (sections === assembly.sections) return assembly
  return { ...assembly, sections }
}

/**
 * The `when` condition for `ask_image_for_llm`: the tool exists only while the
 * step's captured model selection is known to accept text and nothing else.
 *
 * Evaluated by `tools.resolve` on every step with that step's own
 * `modelSelection`, so the declared tool table follows model switches with no
 * registration churn. Any failure or unknown answers false (tool hidden):
 * hiding ask_image_for_llm is always safe — the guard still denies a stray
 * queued call — while showing it to a model that can see images is the very
 * bug this fixes.
 *
 * @param ctx - Host context (`llm` for the capability lookup, `logger`).
 * @returns The condition, or `undefined` when it cannot be built; callers keep
 *   the tool unconditional in that case (mirror-image behaviour of the old
 *   unfiltered assembly, read_image stays visible).
 */
export function askImageWhen(ctx) {
  try {
    // `isTextOnlyRoute` never throws on its own, but the bridge's resolver can
    // still fail for a catalog that changed mid-session; resolve the route
    // inside the guard below so a bad catalog hides the tool instead of
    // failing the step.
    const condition = async ({ modelSelection }) => {
      const route = normaliseRoute(modelSelection)
      // No captured selection means the caller cannot have a step model yet;
      // hiding ask_image_for_llm is the safe answer (same rule as the old assembly).
      if (route === undefined) return false
      try {
        return await isTextOnlyRoute(ctx, route)
      } catch (error) {
        recordDecision({ via: 'when', route: routeLabel(route), textOnly: false, error: String(error) })
        ctx.logger('image-to-text').warn(`ask_image_for_llm when check failed, hiding the tool: ${String(error)}`)
        return false
      }
    }
    return condition
  } catch {
    return undefined
  }
}

/**
 * Install the placeholder section, the assembly listener, and the guard.
 *
 * Not wrapped in `ctx.effect` here on purpose: the caller owns the lifecycle
 * (index.js hands the returned disposer to `ctx.effect`), so a failed install
 * unwinds exactly the way a disabled plugin does.
 *
 * @param ctx - plugin context.
 * @param options - `{ text }`, the section text shown to a text-only model.
 * @returns disposer that removes section, listener, cache listener, and guard.
 */
export function installVisibility(ctx, options) {
  const text = typeof options?.text === 'string' ? options.text : ''
  const logger = ctx.logger('image-to-text')

  // Module state outlives one install; the last disposer clears it so a reload
  // cannot serve cached capabilities or decisions from the old instance.
  installs += 1

  // Per-install so a reload cannot inherit a decision taken for an old agent.
  // The route is kept too: when the guard fires it should name the model the
  // decision was made for, which is what a bug report needs.
  const decisionByAgent = new WeakMap()

  // Registered once at a fixed position, with empty text. Empty sections are
  // dropped by the renderer, so "not text-only" means "section absent" without
  // unregistering anything; when the decision flips, the text is filled into
  // this already positioned entry during assembly.
  const disposeSection = ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: ctx.systemPrompt.getSectionOrder('TOOL_READ') + 1,
    text: '',
    interpolate: false,
  })

  const disposeAssembly = ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const agent = context?.agent
    // Diagnostic assemblies have no agent and are never sent to a model.
    if (agent === undefined) return next()

    // A failure below `next()` belongs to another listener. Returning a value
    // here would turn its error into a silently empty prompt, so let it throw.
    const inner = await next()

    // The kernel hands this listener the same captured `modelSelection` it gave
    // `tools.resolve` for the step, so this decision and the `when` condition
    // agree by construction. It is authoritative when present; the session
    // sources below are only a fallback for assemblies with no step selection
    // (diagnostics with an agent, older hosts).
    let textOnly = false
    let route
    try {
      const captured = normaliseRoute(context?.modelSelection)
      route = captured ?? assemblyRoute(inner) ?? currentRoute(ctx, agent)
      textOnly = await isTextOnlyRoute(ctx, route)
      recordDecision({ agent: agentIdOf(agent), via: 'assembly', recorded: routeLabel(captured ?? assemblyRoute(inner)), route: routeLabel(route), textOnly })
    } catch (error) {
      recordDecision({ agent: agentIdOf(agent), via: 'assembly', route: routeLabel(route), textOnly: false, error: String(error) })
      logger.warn(`route check failed, treating model as image capable: ${String(error)}`)
    }
    decisionByAgent.set(agent, { textOnly, route: routeLabel(route) })

    try {
      return applyVisibility(inner, textOnly, text)
    } catch (error) {
      // Losing the notice is acceptable; failing the request is not.
      logger.warn(`assembly rewrite failed, leaving it untouched: ${String(error)}`)
      return inner
    }
  })

  // The adapter catalog changed, so cached capabilities may be stale.
  const disposeCatalog = ctx.on('llm/adapters-updated', () => routeCache.clear())

  // Last line of defense: a call decided under a text-only model can still be
  // queued when the model switches before it executes. The tool table no longer
  // lists it, but the executor still sees the call; deny it instead of spending
  // a reader request. Unknown agents are allowed through — a call cannot exist
  // without an assembly that populated the map.
  const disposeGuard = ctx.tools.guard(exec => {
    if (exec?.name !== 'ask_image_for_llm') return undefined
    if (exec.agent === undefined || exec.agent === null) return undefined
    const decision = decisionByAgent.get(exec.agent)
    if (decision?.textOnly !== false) return undefined
    return decision.route === undefined ? GUARD_REASON : `${GUARD_REASON} (step route: ${decision.route})`
  })

  return () => {
    for (const dispose of [disposeSection, disposeAssembly, disposeCatalog, disposeGuard]) {
      try {
        dispose()
      } catch (error) {
        logger.warn(`disposing visibility failed: ${String(error)}`)
      }
    }
    installs -= 1
    if (installs === 0) {
      routeCache.clear()
      decisions.length = 0
    }
  }
}
