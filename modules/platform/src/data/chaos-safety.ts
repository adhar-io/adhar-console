import { isPlatformNamespace, PLATFORM_NAMESPACES } from '@adhar/utils'

/**
 * Safety rails for starting chaos from the console.
 *
 * Breaking things on purpose is only safe when the blast radius is bounded
 * and stated. The rails below are checked before the Launch button enables,
 * and every one is a sentence the person reads — never a silent refusal:
 *
 *   • BLOCK   — the run is not allowed from here at all: the platform's own
 *               namespaces (a fault there takes the console, the operator or
 *               the cluster down with it), a duration over the cap, a name
 *               Kubernetes would reject.
 *   • CONFIRM — allowed, but only after typing the run's name: high-blast
 *               faults, every matching pod, a production namespace.
 *   • WARN    — allowed, said out loud: no steady-state probe (the verdict
 *               then only says the fault ran), no label (every pod in the
 *               namespace is a target).
 *
 * Pure, so the rules are pinned by tests rather than by the form.
 */

/** Longest single fault the console will start. Litmus would run longer; nobody should need to. */
export const MAX_FAULT_SECONDS = 600
/** Longest game day (faults plus pauses). */
export const MAX_GAMEDAY_SECONDS = 3600

/**
 * Namespaces chaos may never target from the console: the cluster's own, and
 * the platform's control plane — the operator that would recover the fault
 * lives in one of them. Shared with the rest of the console (@adhar/utils).
 */
export const PROTECTED_NAMESPACES = PLATFORM_NAMESPACES

export type GuardLevel = 'block' | 'confirm' | 'warn'

export interface Guard {
  level: GuardLevel
  message: string
}

/** True for the namespaces the console refuses to target. */
export function isProtectedNamespace(ns: string): boolean {
  return isPlatformNamespace(ns)
}

/** A namespace that looks like production: `prod`, `production`, `*-prod`, or labelled so. */
export function isProductionNamespace(ns: string, labels: Record<string, string> = {}): boolean {
  const env = (labels['adhar.io/environment'] ?? labels.environment ?? '').toLowerCase()
  return env === 'prod' || env === 'production' || /(^|-)(prod|production)$/.test(ns)
}

const DNS_NAME = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/

export interface LaunchReview {
  name: string
  /** Empty for node faults. */
  namespace?: string
  namespaceLabels?: Record<string, string>
  /** `app=checkout`; empty means every pod in the namespace. */
  label?: string
  mode: 'one' | 'percent' | 'all'
  percent?: string
  blast: 'low' | 'medium' | 'high'
  /** Total seconds the faults inject (a game day: the whole sequence). */
  seconds: number
  maxSeconds?: number
  hasProbe: boolean
  /** A node fault: its target is a node, not pods. */
  node?: boolean
  /** Names already taken in the chaos namespace — applying one would rewrite that run. */
  taken?: string[]
  /** Exact pod names targeted (TARGET_PODS); replaces the label and the share. */
  pods?: string[]
  /** The node named for a node fault (empty: Litmus picks one). */
  nodeName?: string
  /** The fault must not run without a named node (needsNamedNode). */
  nodeRequired?: boolean
  /** The named node runs the control plane. */
  nodeControlPlane?: boolean
  /**
   * The platform's chaos settings (adhar-chaos-settings): the safety lever
   * and the blackout covering now. Platform staff are exempt from the
   * admission policy, so without this the Experiments page would start chaos
   * while the lever everyone else is held to is engaged.
   */
  lever?: { engaged: boolean; reason?: string }
  blackout?: { to: string; reason?: string }
}

/** Every rail that applies to a launch, most severe first. */
export function reviewLaunch(r: LaunchReview): Guard[] {
  const out: Guard[] = []
  const cap = r.maxSeconds ?? MAX_FAULT_SECONDS
  if (!DNS_NAME.test(r.name)) out.push({ level: 'block', message: 'The name must be lowercase letters, digits and dashes (it names the Kubernetes object).' })
  else if (r.taken?.includes(r.name)) out.push({ level: 'block', message: `A run named ${r.name} already exists. Choose another name — or re-run that one from its page.` })
  if (r.lever?.engaged) {
    out.push({ level: 'block', message: `The chaos safety lever is engaged${r.lever.reason ? ` (${r.lever.reason})` : ''}. No new chaos starts until it is released — from Game days, or \`adhar gameday safety release\`.` })
  }
  if (r.blackout) {
    out.push({ level: 'block', message: `A chaos blackout is in force until ${r.blackout.to}${r.blackout.reason ? ` (${r.blackout.reason})` : ''}. Start the run after it ends.` })
  }
  const pods = (r.pods ?? []).filter((p) => p.trim())
  if (r.node) {
    if (r.nodeRequired && !r.nodeName?.trim()) {
      out.push({ level: 'block', message: 'Name the node. With none, Litmus picks one itself — possibly the control plane, whose loss takes the API that recovers the fault with it.' })
    }
    if (r.nodeControlPlane) {
      out.push({ level: 'block', message: `${r.nodeName} runs the control plane. A fault there takes down the API server that every recovery — this run's included — depends on. Choose a worker.` })
    }
  }
  if (!r.node) {
    if (!r.namespace) out.push({ level: 'block', message: 'Choose the namespace whose pods are targeted.' })
    else if (isProtectedNamespace(r.namespace)) {
      out.push({ level: 'block', message: `${r.namespace} is a platform namespace — chaos there can take down the console, the operator that recovers the fault, or the cluster. Target an application namespace.` })
    }
  }
  if (!Number.isFinite(r.seconds) || r.seconds <= 0) out.push({ level: 'block', message: 'The duration must be a positive number of seconds.' })
  else if (r.seconds > cap) out.push({ level: 'block', message: `${r.seconds}s is over the ${cap}s the console allows for one run. Shorter runs answer the same question.` })
  if (r.mode === 'percent' && !pods.length) {
    const n = Number(r.percent)
    if (!Number.isFinite(n) || n <= 0 || n > 100) out.push({ level: 'block', message: 'The share of pods must be between 1 and 100%.' })
  }

  if (r.blast === 'high') out.push({ level: 'confirm', message: 'High blast radius: this resembles a real outage.' })
  if (!r.node && r.mode === 'all' && !pods.length) out.push({ level: 'confirm', message: 'Every matching pod is targeted at once.' })
  if (r.node) out.push({ level: 'confirm', message: 'A node fault affects every pod on that node, whichever team owns it.' })
  if (r.namespace && isProductionNamespace(r.namespace, r.namespaceLabels)) out.push({ level: 'confirm', message: `${r.namespace} looks like production.` })

  if (!r.hasProbe) out.push({ level: 'warn', message: 'No steady-state probe: the verdict will only say whether the fault ran, not whether the system kept serving.' })
  if (!r.node && r.namespace && !r.label?.trim() && !pods.length) out.push({ level: 'warn', message: `No app label: any pod in ${r.namespace} may be picked.` })
  const rank: Record<GuardLevel, number> = { block: 0, confirm: 1, warn: 2 }
  return out.sort((a, b) => rank[a.level] - rank[b.level])
}

/** `app=checkout` or a bare key — the one-label selector Litmus takes. */
export const LABEL_SELECTOR = /^[A-Za-z0-9]([A-Za-z0-9._/-]*[A-Za-z0-9])?(=[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?)?$/

export interface FormFields {
  /** TOTAL_CHAOS_DURATION as typed; omitted where the form has no duration (a game day). */
  seconds?: string
  maxSeconds?: number
  mode?: 'one' | 'percent' | 'all'
  percent?: string
  label?: string
  probeUrl?: string
  probeCode?: string
  /** A game day's pause between scenarios. */
  recovery?: string
  /** Pod names, comma or space separated. */
  pods?: string
  /** A Prometheus steady state: checked only when `promQuery` is given (not undefined). */
  promEndpoint?: string
  promQuery?: string
  promValue?: string
}

export type FieldErrors = Partial<Record<'seconds' | 'percent' | 'label' | 'probeUrl' | 'probeCode' | 'recovery' | 'pods' | 'promEndpoint' | 'promQuery' | 'promValue', string>>

/** `a, b c` → `['a', 'b', 'c']`. */
export function splitNames(s: string | undefined): string[] {
  return (s ?? '').split(/[\s,]+/).map((x) => x.trim()).filter(Boolean)
}

const POD_NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/

/**
 * What is wrong with each field, said under the field as it is typed — so the
 * form can hold Next until it is fixed instead of the review step being the
 * first place a typo shows up. The rails in `reviewLaunch` still decide
 * whether a launch is allowed; this only moves the message to where the
 * mistake is.
 */
export function fieldErrors(f: FormFields): FieldErrors {
  const out: FieldErrors = {}
  if (f.seconds !== undefined) {
    const n = Number(f.seconds)
    const cap = f.maxSeconds ?? MAX_FAULT_SECONDS
    if (f.seconds.trim() === '' || !Number.isFinite(n) || n <= 0) out.seconds = 'A positive number of seconds.'
    else if (n > cap) out.seconds = `At most ${cap}s.`
  }
  if (f.mode === 'percent') {
    const n = Number(f.percent)
    if (!f.percent?.trim() || !Number.isFinite(n) || n <= 0 || n > 100) out.percent = 'Between 1 and 100.'
  }
  if (f.label?.trim() && !LABEL_SELECTOR.test(f.label.trim())) out.label = 'One label as key=value, e.g. app=checkout.'
  if (f.probeUrl?.trim()) {
    let ok = false
    try {
      const u = new URL(f.probeUrl.trim())
      ok = u.protocol === 'http:' || u.protocol === 'https:'
    } catch { /* not a URL */ }
    if (!ok) out.probeUrl = 'An http:// or https:// URL the probe can reach.'
    if (f.probeCode !== undefined) {
      const c = Number(f.probeCode)
      if (!/^\d{3}$/.test(f.probeCode.trim()) || c < 100 || c > 599) out.probeCode = 'A status code, 100–599.'
    }
  }
  if (f.pods !== undefined) {
    const bad = splitNames(f.pods).filter((p) => !POD_NAME.test(p))
    if (bad.length) out.pods = `Not a pod name: ${bad.join(', ')}.`
  }
  if (f.promQuery !== undefined) {
    if (!f.promQuery.trim()) out.promQuery = 'A PromQL query returning one number.'
    if (f.promValue === undefined || f.promValue.trim() === '' || !Number.isFinite(Number(f.promValue))) out.promValue = 'A number.'
    let ok = false
    try {
      const u = new URL((f.promEndpoint ?? '').trim())
      ok = u.protocol === 'http:' || u.protocol === 'https:'
    } catch { /* not a URL */ }
    if (!ok) out.promEndpoint = 'The Prometheus base URL, http:// or https://.'
  }
  if (f.recovery !== undefined) {
    const n = Number(f.recovery)
    if (f.recovery.trim() === '' || !Number.isInteger(n) || n < 0) out.recovery = 'Whole seconds, 0 or more.'
  }
  return out
}

/** Launch is possible when nothing blocks and, if anything needs it, the name was typed back. */
export function launchAllowed(guards: Guard[], typed: string, name: string): boolean {
  if (guards.some((g) => g.level === 'block')) return false
  return !guards.some((g) => g.level === 'confirm') || typed.trim() === name
}
