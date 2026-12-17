import { readinessOf } from './control-plane.ts'
import { apiServerFetch, type resolveIdentity } from './k8s/gateway.ts'
import { availableModels, defaultModel, secondaryModel } from './ai/models.ts'
import { availableAgents } from './ai/roster.ts'

/**
 * Every model and agent the signed-in user can use, for the Insights page's
 * "Models & agents" area.
 *
 * Signals elsewhere on that page are problems only; this is the inventory
 * beside them, so a person can see what AI the platform offers and whether
 * each piece is healthy without opening four pages. Four sources:
 *
 *   models  • the AI gateway's allowlist (AI_MODELS / AI_MODEL) — what the
 *             chat may run on, with the default and the fallback marked;
 *           • every `Model` XR — an open-weights model served INSIDE the
 *             platform (vLLM / llama.cpp) under its served names.
 *   agents  • the console's own agents, gated exactly as the chat's switcher
 *             gates them (ai/roster.ts);
 *           • every `AgentWorkload` XR — an agent a team deployed.
 *
 * The XRs are read with the CALLER's token, so a person sees the workloads
 * and models their RBAC lets them list; a 403 or a missing CRD contributes
 * nothing. A Model or AgentWorkload that failed, or is still not ready well
 * after it was created, ALSO becomes a signal, so the briefing can rank it.
 */

type Identity = NonNullable<Awaited<ReturnType<typeof resolveIdentity>>>

export type InventoryState = 'ready' | 'waiting' | 'failed'

export interface InventoryModel {
  name: string
  /** gateway: on the chat's allowlist · served: a Model XR inside the platform */
  via: 'gateway' | 'served'
  role?: 'default' | 'fallback'
  displayName?: string
  /** For a served model: namespace/name of its Model XR. */
  ref?: string
  engine?: string
  /** For a gateway model also served inside the platform: that Model XR. */
  servedBy?: string
  state?: InventoryState
  detail?: string
  href?: string
}

export interface InventoryAgent {
  name: string
  /** console: one of the console's own agents · workload: an AgentWorkload XR */
  via: 'console' | 'workload'
  /** The console agent's id (what the chat is opened with). */
  agentId?: string
  description?: string
  delegated?: boolean
  ref?: string
  models?: string
  state?: InventoryState
  detail?: string
  href?: string
}

export interface AiInventory {
  models: InventoryModel[]
  agents: InventoryAgent[]
}

export interface InventorySignal {
  area: 'models'
  severity: 'high' | 'medium'
  title: string
  description?: string
  href?: string
  prompt?: string
}

/** A minimal XR as the API server returns it. */
export interface XrObject {
  metadata?: { name?: string; namespace?: string; creationTimestamp?: string }
  spec?: { parameters?: Record<string, unknown> }
  status?: Record<string, unknown>
}

export interface InventoryInput {
  gatewayModels: string[]
  defaultModel: string | null
  fallbackModel: string | null
  consoleAgents: Array<{ id: string; name: string; description?: string; delegated?: boolean }>
  /** null: the list could not be read (no access, no CRD) — contributes nothing. */
  servedModels: XrObject[] | null
  workloads: XrObject[] | null
}

/** Not ready this long after creation is a signal; before it, it is just provisioning. */
export const STUCK_AFTER_MS = 15 * 60_000

const MODELS_HREF = '/platform?section=models'
const WORKLOADS_HREF = '/platform?section=agent-workloads'

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x) : [])

function refOf(o: XrObject): string {
  return `${o.metadata?.namespace ?? 'cluster'}/${o.metadata?.name ?? '?'}`
}

function stateOf(kind: string, o: XrObject): { state: InventoryState; detail: string } {
  const r = readinessOf(kind, o.metadata?.name ?? '?', o)
  return { state: r.state === 'missing' ? 'waiting' : r.state, detail: r.detail }
}

/**
 * When the XR stopped being ready: its Ready condition's last transition, else
 * its creation. Measuring from creation alone would turn a months-old Model
 * whose pod is restarting right now into an instant "stuck" signal.
 */
function notReadySince(o: XrObject): string | undefined {
  const raw = o.status?.conditions
  const conditions: unknown[] = Array.isArray(raw) ? raw : []
  const ready = conditions.find((c): c is { type: string; lastTransitionTime?: unknown } => !!c && typeof c === 'object' && (c as { type?: unknown }).type === 'Ready')
  return str(ready?.lastTransitionTime) ?? o.metadata?.creationTimestamp
}

/** A failed XR, or one still not ready STUCK_AFTER_MS after it stopped being ready (or was created). */
function problem(state: InventoryState, since: string | undefined, now: number): 'high' | 'medium' | null {
  if (state === 'failed') return 'high'
  if (state !== 'waiting') return null
  const t = since ? Date.parse(since) : NaN
  return Number.isFinite(t) && now - t > STUCK_AFTER_MS ? 'medium' : null
}

/** Only a Model in adhar-system is registered on the platform AI gateway (model.xrd.yaml); a team's is reached at its own Service. */
const GATEWAY_MODEL_NAMESPACE = 'adhar-system'

/** Pure: the sources → the inventory, and a signal for each model or agent in trouble. */
export function buildAiInventory(input: InventoryInput, now: number): { inventory: AiInventory; signals: InventorySignal[] } {
  const signals: InventorySignal[] = []

  const served: InventoryModel[] = []
  const servedByName = new Map<string, string>()
  for (const o of input.servedModels ?? []) {
    const p = o.spec?.parameters ?? {}
    const names = strList(o.status?.servedNames).length ? strList(o.status?.servedNames) : strList(p.servedNames)
    const ref = refOf(o)
    const { state, detail } = stateOf('Model', o)
    if (o.metadata?.namespace === GATEWAY_MODEL_NAMESPACE) for (const n of names) if (!servedByName.has(n)) servedByName.set(n, ref)
    const name = names[0] ?? o.metadata?.name ?? '?'
    served.push({
      name,
      via: 'served',
      displayName: str(p.displayName),
      ref,
      engine: str(o.status?.engine) ?? str(p.engine),
      state,
      detail,
      href: MODELS_HREF,
    })
    const sev = problem(state, notReadySince(o), now)
    if (sev) {
      signals.push({
        area: 'models',
        severity: sev,
        title: `Model ${name} is ${state === 'failed' ? 'failing' : 'not ready'}`,
        description: `${ref}: ${detail}`,
        href: MODELS_HREF,
        prompt: `The Model ${ref} (platform.adhar.io), which serves "${name}", is ${state === 'failed' ? 'failing' : 'still not ready'}: ${detail}. Find what is blocking it — the serving pods, the image or weights download, GPU scheduling or the gateway route — and tell me how to fix it.`,
      })
    }
  }

  const gateway: InventoryModel[] = input.gatewayModels.map((name) => ({
    name,
    via: 'gateway' as const,
    ...(name === input.defaultModel ? { role: 'default' as const } : name === input.fallbackModel ? { role: 'fallback' as const } : {}),
    ...(servedByName.has(name) ? { servedBy: servedByName.get(name) } : {}),
  }))
  // The fallback is allowed to be off the allowlist (AI_SECONDARY_MODEL); it is still a model a run may use.
  if (input.fallbackModel && !input.gatewayModels.includes(input.fallbackModel)) {
    gateway.push({ name: input.fallbackModel, via: 'gateway', role: 'fallback', ...(servedByName.has(input.fallbackModel) ? { servedBy: servedByName.get(input.fallbackModel) } : {}) })
  }
  const roleRank = (m: InventoryModel) => (m.role === 'default' ? 0 : m.role === 'fallback' ? 1 : 2)
  gateway.sort((a, b) => roleRank(a) - roleRank(b))

  const agents: InventoryAgent[] = input.consoleAgents.map((a) => ({
    name: a.name,
    via: 'console' as const,
    agentId: a.id,
    description: a.description,
    ...(a.delegated ? { delegated: true } : {}),
  }))
  for (const o of input.workloads ?? []) {
    const p = o.spec?.parameters ?? {}
    const ref = refOf(o)
    const { state, detail } = stateOf('AgentWorkload', o)
    const name = str(p.name) ?? o.metadata?.name ?? '?'
    const where = [str(p.team) && `team ${str(p.team)}`, str(p.project) && `project ${str(p.project)}`, str(p.environment)].filter(Boolean).join(' · ')
    agents.push({
      name,
      via: 'workload',
      ...(where ? { description: where } : {}),
      ref,
      models: str(o.status?.modelsSummary),
      state,
      detail,
      href: WORKLOADS_HREF,
    })
    const sev = problem(state, notReadySince(o), now)
    if (sev) {
      signals.push({
        area: 'models',
        severity: sev,
        title: `Agent workload ${name} is ${state === 'failed' ? 'failing' : 'not ready'}`,
        description: `${ref}: ${detail}`,
        href: WORKLOADS_HREF,
        prompt: `The AgentWorkload ${ref} (platform.adhar.io) is ${state === 'failed' ? 'failing' : 'still not ready'}: ${detail}. Find which composed resource is blocking it and tell me how to fix it.`,
      })
    }
  }

  return { inventory: { models: [...gateway, ...served], agents }, signals }
}

/** Pages followed per list: 200 × 10. Past that the list is cut, not silently the first page only. */
const MAX_PAGES = 10

async function listXrs(token: Identity, plural: string): Promise<XrObject[] | null> {
  const items: XrObject[] = []
  let cont = ''
  try {
    for (let page = 0; page < MAX_PAGES; page++) {
      const search = `?limit=200${cont ? `&continue=${encodeURIComponent(cont)}` : ''}`
      const res = await apiServerFetch(token, `/apis/platform.adhar.io/v1alpha1/${plural}`, { search })
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        // The first page decides whether the source is readable; a later failure keeps what was read.
        return page === 0 ? null : items
      }
      const body = (await res.json()) as { items?: XrObject[]; metadata?: { continue?: string } }
      items.push(...(body.items ?? []))
      cont = body.metadata?.continue ?? ''
      if (!cont) break
    }
    return items
  } catch {
    return items.length ? items : null
  }
}

/** The inventory as the caller sees it. Never throws: an unreadable source contributes nothing. */
export async function collectAiInventory(token: Identity, now: number): Promise<{ inventory: AiInventory; signals: InventorySignal[] }> {
  const [servedModels, workloads] = await Promise.all([listXrs(token, 'models'), listXrs(token, 'agentworkloads')])
  const primary = defaultModel()
  return buildAiInventory({
    gatewayModels: availableModels(),
    defaultModel: primary,
    fallbackModel: secondaryModel(primary),
    consoleAgents: availableAgents().map((a) => ({ id: a.id, name: a.name, description: a.description, delegated: Boolean(a.delegateTo) })),
    servedModels,
    workloads,
  }, now)
}
