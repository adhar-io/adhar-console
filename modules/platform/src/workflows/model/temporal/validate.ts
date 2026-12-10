import { getIn, type Path, rangeOf, type WfDoc } from '../doc.ts'
import type { Diagnostic } from '../validate.ts'
import { checkSuccessCondition, checkWhen } from './cel.ts'
import { argoDuration, atoi, goList, parseGoDuration, parseGoFloat, positiveDuration, SECOND } from './go.ts'
import {
  type Arguments,
  type EnvVar,
  goDecode,
  type GoType,
  parseSpec,
  type RetryStrategy,
  type Spec,
  SUPPORTED_CONTRACTS,
  type Task,
  type Template,
} from './spec.ts'

/**
 * The durable validator, level A (design 0029 §7.7): the Go `durable.Validate`
 * (adhar `platform/workflows/durable/validate.go` + `schedules.go`,
 * `retry.go`, `depends.go`, `expr.go`) in TypeScript, so the canvas says
 * what the start activity would refuse BEFORE the document leaves the
 * browser. It agrees with Go on every shared vector
 * (`testdata/validate-v1.json`, vendored, byte-for-byte equal to adhar's copy
 * when that checkout is beside this one), messages included, word for word
 * where a vector pins a word.
 *
 * Its one approximation is CEL (`cel.ts`), which checks what cel-go would
 * refuse for certain and is never stricter. Level C — the interpreter's lint,
 * the same Go function — has the final word on a publish.
 *
 * Pure: `validate_test.ts`.
 */

export const RULE_SET = 1

export const MAX_TASKS_PER_DAG = 200
export const MAX_DEPTH = 5
export const MAX_FAN_OUT = 100
export const MAX_ACTIVITIES = 2000
export const MAX_MAX_PARALLEL = 100
export const MAX_SCRIPT_SOURCE = 64 * 1024
export const EVENT_BUDGET = 8000

const EVENTS_PER_ACTIVITY = 9
const EVENTS_PER_TIMER = 6
const EVENTS_PER_UPDATE = 5
const EVENTS_PER_RUN = 12

/** The catalogue contract 1 knows (`durable.CatalogueTemplate`). */
export const CATALOGUE_TEMPLATE = 'adhar-steps'

export interface GoDiagnostic {
  path: string
  message: string
}

export interface Verdict {
  errors: GoDiagnostic[]
  warnings: GoDiagnostic[]
  activities: number
  events: number
}

/** `Verdict.Error()`: `path: message; …`. */
export const verdictError = (v: Verdict): string => v.errors.map((d) => `${d.path}: ${d.message}`).join('; ')

export const NAME_RE = /^[a-zA-Z0-9]([-a-zA-Z0-9_]*[a-zA-Z0-9])?$/
const SECRETISH_RE = /(secret|token|passw(or)?d|api[_-]?key|credential|private[_-]?key)/i
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
export const K8S_NAME_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/
const LABEL_RE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/

const set = (...xs: string[]): ReadonlySet<string> => new Set(xs)

/** The field allow-lists of the raw document (§7.2). */
export const SPEC_FIELDS = set('contract', 'entrypoint', 'arguments', 'defaults', 'signals', 'schedules', 'onExit', 'templates')
export const TEMPLATE_FIELDS = set('name', 'inputs', 'outputs', 'dag', 'container', 'script', 'http', 'suspend', 'signal', 'retryStrategy', 'activeDeadlineSeconds')
export const TASK_FIELDS = set('name', 'template', 'templateRef', 'depends', 'dependencies', 'arguments', 'withItems', 'when', 'compensate', 'workflow', 'workflowRef')
const CONTAINER_FIELDS = set('image', 'command', 'args', 'env', 'resources', 'workingDir')
const SCRIPT_FIELDS = set('image', 'command', 'source', 'env', 'resources', 'workingDir')
const RETRY_FIELDS = set('limit', 'retryPolicy', 'backoff')

/** A field Argo knows and this engine refuses, and why (`durable.argoOnly`). */
export const ARGO_ONLY: Readonly<Record<string, string>> = {
  steps: 'steps templates',
  containerSet: 'containerSet',
  daemon: 'daemon steps',
  sidecars: 'sidecars',
  volumes: 'volumes',
  volumeMounts: 'volumes',
  podSpecPatch: 'podSpecPatch',
  synchronization: 'synchronization',
  memoize: 'memoize',
  plugin: 'plugins',
  data: 'data templates',
  serviceAccountName: 'choosing a service account (steps run as adhar-durable-step)',
  hooks: 'lifecycle hooks',
  artifacts: 'artifacts',
  resource: 'resource steps (T5 on this engine)',
  withParam: 'withParam (T5 on this engine; use withItems)',
  continueOn: 'continueOn (use depends with .Failed)',
  expression: 'retryStrategy.expression',
  affinity: 'retryStrategy.affinity',
  initContainers: 'initContainers',
  securityContext: 'securityContext (the platform sets it)',
  metadata: 'template metadata',
}

const goSort = (xs: string[]) => xs.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
const q = (s: string) => JSON.stringify(s)
const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** Go's `%v` of a JSON value held as `any`. */
function goV(v: unknown): string {
  if (v === null || v === undefined) return '<nil>'
  if (typeof v === 'number') return goFloat(v)
  if (Array.isArray(v)) return `[${v.map(goV).join(' ')}]`
  if (isMap(v)) return `map[${goSort(Object.keys(v)).map((k) => `${k}:${goV(v[k])}`).join(' ')}]`
  return String(v)
}

/** Go's `%v` of a float64 (`strconv.FormatFloat(f, 'g', -1, 64)` with Go's exponent spelling). */
function goFloat(f: number): string {
  if (Number.isNaN(f)) return 'NaN'
  if (!Number.isFinite(f)) return f > 0 ? '+Inf' : '-Inf'
  const abs = Math.abs(f)
  if (abs !== 0 && (abs < 1e-4 || abs >= 1e21)) {
    const [m, e] = f.toExponential().split('e')
    const n = Number(e)
    return `${m}e${n < 0 ? '-' : '+'}${String(Math.abs(n)).padStart(2, '0')}`
  }
  return String(f)
}

/* ─────────────────────────── tokens (expr.go) ─────────────────────────── */

const TOKEN_RE = /\{\{\s*([^{}]*?)\s*\}\}/g

export interface TokenRef {
  kind: 'inputs' | 'workflow' | 'task-param' | 'task-result' | 'item'
  name?: string
  task?: string
  param?: string
}

export function parseToken(expr: string): TokenRef | { error: string } {
  const p = expr.split('.')
  if (p.length === 3 && p[0] === 'inputs' && p[1] === 'parameters') return { kind: 'inputs', name: p[2] }
  if (p.length === 3 && p[0] === 'workflow' && p[1] === 'parameters') return { kind: 'workflow', name: p[2] }
  if (p.length === 5 && p[0] === 'tasks' && p[2] === 'outputs' && p[3] === 'parameters') return { kind: 'task-param', task: p[1], param: p[4] }
  if (p.length === 4 && p[0] === 'tasks' && p[2] === 'outputs' && p[3] === 'result') return { kind: 'task-result', task: p[1] }
  if (p.length === 1 && p[0] === 'item') return { kind: 'item' }
  if (p.length === 2 && p[0] === 'item') return { kind: 'item', name: p[1] }
  return {
    error:
      `{{${expr}}} is not a token this engine knows (inputs.parameters.X, workflow.parameters.X, tasks.T.outputs.parameters.P, tasks.T.outputs.result, item, item.K)`,
  }
}

/** The {{…}} references of s, or the first token this engine does not know. */
export function tokensIn(s: string): TokenRef[] | { error: string } {
  const out: TokenRef[] = []
  for (const m of s.matchAll(TOKEN_RE)) {
    const r = parseToken(m[1])
    if ('error' in r) return r
    out.push(r)
  }
  return out
}

/** `durable.Substitute` with only workflow parameters in scope (what retryStrategy.limit may read). */
function substituteWorkflow(s: string, params: ReadonlyMap<string, string>): { value: string; error?: string } {
  let first: string | undefined
  const value = s.replace(TOKEN_RE, (m, inner: string) => {
    const r = parseToken(inner)
    let err: string
    if ('error' in r) err = r.error
    else if (r.kind === 'workflow' && params.has(r.name!)) return params.get(r.name!)!
    else if (r.kind === 'workflow') err = `{{workflow.parameters.${r.name}}}: no such workflow parameter`
    else if (r.kind === 'inputs') err = `{{inputs.parameters.${r.name}}}: no such input`
    else if (r.kind === 'task-param') err = `{{tasks.${r.task}.outputs.parameters.${r.param}}}: task ${r.task} has not run`
    else if (r.kind === 'task-result') err = `{{tasks.${r.task}.outputs.result}}: task ${r.task} has not run`
    else err = '{{item}} outside a withItems task'
    first ??= err
    return m
  })
  return first ? { value, error: first } : { value }
}

/** Every string of a JSON value, keys excluded, in Go's order (`stringsIn`). */
function stringsIn(v: unknown): string[] {
  if (typeof v === 'string') return [v]
  if (Array.isArray(v)) return v.flatMap(stringsIn)
  if (isMap(v)) return goSort(Object.keys(v)).flatMap((k) => stringsIn(v[k]))
  return []
}

/* ─────────────────────────── depends (depends.go) ─────────────────────────── */

const DEP_RESULTS = set('Succeeded', 'Failed', 'Errored', 'Skipped', 'Omitted', 'Daemoned', 'AnySucceeded', 'AllFailed')
const isIdentChar = (c: string) => /[-_a-zA-Z0-9]/.test(c)

/** The task names an Argo `depends` names, by the interpreter's own parser (`durable.ParseDepends`). */
export function dependsNames(src: string): { names: string[] } | { error: string } {
  let pos = 0
  let tok = ''
  // Read through a call: `next()` changes it behind TypeScript's narrowing.
  const cur = (): string => tok
  const names = new Set<string>()
  const next = () => {
    while (pos < src.length && (src[pos] === ' ' || src[pos] === '\t' || src[pos] === '\n')) pos++
    if (pos >= src.length) return void (tok = '')
    const rest = src.slice(pos)
    for (const op of ['&&', '||']) {
      if (rest.startsWith(op)) {
        tok = op
        pos += 2
        return
      }
    }
    if ('!().'.includes(rest[0])) {
      tok = rest[0]
      pos++
      return
    }
    let end = pos
    while (end < src.length && isIdentChar(src[end])) end++
    if (end === pos) {
      tok = src[pos]
      pos++
      return
    }
    tok = src.slice(pos, end)
    pos = end
  }
  class DepError extends Error {}
  const fail = (m: string): never => {
    throw new DepError(m)
  }
  const or = (): void => {
    and()
    while (tok === '||') {
      next()
      and()
    }
  }
  const and = (): void => {
    unary()
    while (tok === '&&') {
      next()
      unary()
    }
  }
  const unary = (): void => {
    if (tok === '!') {
      next()
      return unary()
    }
    if (tok === '(') {
      next()
      or()
      if (cur() !== ')') fail(`depends ${q(src)}: missing )`)
      next()
      return
    }
    if (['', '&&', '||', ')', '.'].includes(tok)) fail(`depends ${q(src)}: expected a task name, got ${q(tok)}`)
    const name = tok
    if (!isIdentChar(name[0])) fail(`depends ${q(src)}: unexpected ${q(name)}`)
    next()
    if (tok === '.') {
      next()
      if (!DEP_RESULTS.has(tok)) {
        fail(`depends ${q(src)}: ${q(tok)} is not a task result (Succeeded, Failed, Errored, Skipped, Omitted, AnySucceeded, AllFailed)`)
      }
      next()
    }
    names.add(name)
  }
  try {
    next()
    if (tok === '') return { names: [] }
    or()
    if (tok !== '') fail(`depends ${q(src)}: unexpected ${q(tok)}`)
  } catch (e) {
    if (e instanceof DepError) return { error: e.message }
    throw e
  }
  return { names: [...names] }
}

/** `durable.DependsOn`: depends and the legacy dependencies list, sorted. */
export function dependsOn(t: Pick<Task, 'depends' | 'dependencies'>): { names: string[] } | { error: string } {
  const m = new Set<string>()
  if (t.depends) {
    const r = dependsNames(t.depends)
    if ('error' in r) return r
    r.names.forEach((n) => m.add(n))
  }
  for (const d of t.dependencies ?? []) m.add(d)
  return { names: goSort([...m]) }
}

/* ─────────────────────────── retry (retry.go) ─────────────────────────── */

export interface RetryPlan {
  limit: number
  policy: string
}

/** `durable.ResolveRetry`, as far as Validate reads it. */
export function resolveRetry(rs: RetryStrategy | undefined, params: ReadonlyMap<string, string>): RetryPlan | { error: string } {
  const p: RetryPlan = { limit: 0, policy: 'OnFailure' }
  if (!rs) return p
  const v = rs.limit
  if (v === undefined || v === null) {
    // nil
  } else if (typeof v === 'number') {
    if (v !== Math.trunc(v) || v < 0) return { error: `retryStrategy.limit ${goFloat(v)} is not a non-negative integer` }
    p.limit = v
  } else if (typeof v === 'string') {
    const s = substituteWorkflow(v, params)
    if (s.error) return { error: `retryStrategy.limit ${q(v)}: ${s.error}` }
    const n = atoi(s.value.trim())
    if (n === undefined || n < 0) return { error: `retryStrategy.limit ${q(v)} resolves to ${q(s.value)}, not a non-negative integer` }
    p.limit = n
  } else {
    return { error: `retryStrategy.limit ${goV(v)} is neither an integer nor an expression` }
  }
  if (p.limit > 100) return { error: `retryStrategy.limit ${p.limit} is above 100` }
  switch (rs.retryPolicy) {
    case '':
      break
    case 'OnFailure':
    case 'OnError':
    case 'OnTransientError':
    case 'Always':
      p.policy = rs.retryPolicy
      break
    default:
      return { error: `retryStrategy.retryPolicy ${q(rs.retryPolicy)} is not OnFailure, OnError, OnTransientError or Always` }
  }
  const b = rs.backoff
  if (b) {
    for (const [field, value] of [['duration', b.duration], ['cap', b.cap], ['maxDuration', b.maxDuration]] as const) {
      const d = argoDuration(value)
      if ('error' in d) return { error: `backoff.${field}: ${d.error}` }
    }
    let factor = 1
    const f = b.factor
    if (f === undefined || f === null) {
      // nil
    } else if (typeof f === 'number') factor = f
    else if (typeof f === 'string') {
      const n = parseGoFloat(f)
      if (n === undefined) return { error: `backoff.factor ${q(f)} is not a number` }
      factor = n
    } else return { error: `backoff.factor ${goV(f)} is not a number` }
    if (factor < 1) return { error: `backoff.factor ${goFloat(factor)} is below 1` }
  }
  return p
}

/* ─────────────────────────── schedules (schedules.go) ─────────────────────────── */

const SCHEDULE_KEYS = set('name', 'calendar', 'cron', 'interval', 'timezone', 'overlap', 'catchupWindow', 'jitter', 'paused', 'parameters')
const CALENDAR_KEYS = set('second', 'minute', 'hour', 'dayOfMonth', 'month', 'dayOfWeek', 'year', 'comment')
const INTERVAL_KEYS = set('every', 'offset')
export const OVERLAP_POLICIES = ['Skip', 'BufferOne', 'BufferAll', 'CancelOther', 'TerminateOther', 'AllowAll'] as const

const SG: GoType = { k: 'string' }
const SCHEDULE_TYPE: GoType = {
  k: 'struct',
  name: 'ScheduleDecl',
  fields: {
    name: SG,
    calendar: {
      k: 'slice',
      of: {
        k: 'struct',
        name: 'CalendarDecl',
        fields: { second: SG, minute: SG, hour: SG, dayOfMonth: SG, month: SG, dayOfWeek: SG, year: SG, comment: SG },
      },
    },
    cron: { k: 'slice', of: SG },
    interval: { k: 'slice', of: { k: 'struct', name: 'IntervalDecl', fields: { every: SG, offset: SG } } },
    timezone: SG,
    overlap: SG,
    catchupWindow: SG,
    jitter: SG,
    paused: { k: 'bool' },
    parameters: { k: 'map', of: SG },
  },
}

export interface ScheduleDecl {
  name: string
  calendar: Array<Record<'second' | 'minute' | 'hour' | 'dayOfMonth' | 'month' | 'dayOfWeek' | 'year' | 'comment', string>>
  cron: string[]
  interval: Array<{ every: string; offset: string }>
  timezone: string
  overlap: string
  catchupWindow: string
  jitter: string
  paused: boolean
  parameters: Record<string, string>
}

function unknownKey(m: unknown, allowed: ReadonlySet<string>): string {
  if (!isMap(m)) return ''
  return goSort(Object.keys(m)).find((k) => !allowed.has(k)) ?? ''
}

/** `durable.ParseScheduleDecl`: strict, so a misspelt `timeZone` is refused, never ignored. */
export function parseScheduleDecl(raw: unknown): ScheduleDecl | { error: string } {
  const r = goDecode(raw, SCHEDULE_TYPE, { disallowUnknown: true })
  if (r.error) return { error: `not a schedule: ${r.error}` }
  const top = isMap(raw) ? raw : undefined
  const k = unknownKey(top, SCHEDULE_KEYS)
  if (k) return { error: `not a schedule: unknown field ${q(k)}` }
  for (const c of Array.isArray(top?.calendar) ? top.calendar : []) {
    const ck = unknownKey(c, CALENDAR_KEYS)
    if (ck) return { error: `not a schedule: unknown calendar field ${q(ck)}` }
  }
  for (const c of Array.isArray(top?.interval) ? top.interval : []) {
    const ik = unknownKey(c, INTERVAL_KEYS)
    if (ik) return { error: `not a schedule: unknown interval field ${q(ik)}` }
  }
  return r.value as ScheduleDecl
}

const CALENDAR_FIELDS: ReadonlyArray<[keyof ScheduleDecl['calendar'][number], number, number]> = [
  ['second', 0, 59],
  ['minute', 0, 59],
  ['hour', 0, 23],
  ['dayOfMonth', 1, 31],
  ['month', 1, 12],
  ['dayOfWeek', 0, 6],
  ['year', 2000, 2200],
]

/** `durable.parseRanges`: "*", "N", "N-M", "*\/S", "N-M/S" and comma lists of them. */
export function parseRanges(v: string, lo: number, hi: number): string | null {
  for (let part of v.split(',')) {
    part = part.trim()
    let step = 0
    const slash = part.indexOf('/')
    if (slash >= 0) {
      const n = atoi(part.slice(slash + 1))
      if (n === undefined || n < 1) return `${q(part)}: the step must be a positive number`
      step = n
      part = part.slice(0, slash)
    }
    let start = 0
    let end = 0
    if (part === '*') {
      start = lo
      end = hi
    } else if (part.includes('-')) {
      const i = part.indexOf('-')
      const s = atoi(part.slice(0, i))
      const e = atoi(part.slice(i + 1))
      if (s === undefined || e === undefined || s > e) return `${q(part)} is not a range`
      start = s
      end = e
    } else {
      const n = atoi(part)
      if (n === undefined) return `${q(part)} is not a number, a range or *`
      if (step !== 0) return `${q(part)}: a step needs * or a range`
      start = n
    }
    if (start < lo || start > hi || end > hi) return `${q(part)} is outside ${lo}-${hi}`
  }
  return null
}

/** `durable.ScheduleSpecOf`, as far as its errors go. */
function scheduleSpecError(d: ScheduleDecl): string | null {
  for (const c of d.calendar) {
    for (const [name, lo, hi] of CALENDAR_FIELDS) {
      const v = c[name] ?? ''
      if (v === '') continue
      const e = parseRanges(v, lo, hi)
      if (e) return `calendar ${name} ${e}`
    }
  }
  for (const iv of d.interval) {
    const every = positiveDuration(iv.every)
    if ('error' in every) return `interval every ${every.error}`
    if (iv.offset !== '') {
      const off = parseGoDuration(iv.offset)
      if ('error' in off || off.ns < 0 || off.ns >= every.ns) return `interval offset ${q(iv.offset)} must be a duration below every`
    }
  }
  if (d.jitter !== '') {
    const j = positiveDuration(d.jitter)
    if ('error' in j) return `jitter ${j.error}`
  }
  return null
}

/**
 * Go's `time.LoadLocation` for a name a schedule carries: an IANA zone the
 * runtime knows. "Local" is refused, as the Go validator refuses it.
 */
export function isIanaZone(tz: string): boolean {
  if (tz === 'Local' || tz === '') return false
  if (tz === 'UTC') return true
  try {
    // Go reads zoneinfo by file name, case and all: a name Intl only knows in another case is not one.
    const resolved = new Intl.DateTimeFormat('en', { timeZone: tz }).resolvedOptions().timeZone
    return resolved === tz || resolved.toLowerCase() !== tz.toLowerCase()
  } catch {
    return false
  }
}

/* ─────────────────────────── Validate ─────────────────────────── */

function checkFields(v: Verdict, path: string, raw: Record<string, unknown>, allowed: ReadonlySet<string>) {
  for (const k of goSort(Object.keys(raw))) {
    if (allowed.has(k)) continue
    const why = ARGO_ONLY[k]
    if (why !== undefined) v.errors.push({ path: `${path}.${k}`, message: `Argo only: ${why} cannot run on the durable engine; convert to Argo or remove it` })
    else v.errors.push({ path: `${path}.${k}`, message: `unknown field ${q(k)}` })
  }
}

function checkRaw(v: Verdict, raw: Record<string, unknown>) {
  const tmpls = Array.isArray(raw.templates) ? raw.templates : []
  tmpls.forEach((ti, i) => {
    if (!isMap(ti)) return
    const p = `spec.templates[${i}]`
    checkFields(v, p, ti, TEMPLATE_FIELDS)
    if (isMap(ti.container)) checkFields(v, `${p}.container`, ti.container, CONTAINER_FIELDS)
    if (isMap(ti.script)) checkFields(v, `${p}.script`, ti.script, SCRIPT_FIELDS)
    if (isMap(ti.retryStrategy)) checkFields(v, `${p}.retryStrategy`, ti.retryStrategy, RETRY_FIELDS)
    if (isMap(ti.outputs)) {
      checkFields(v, `${p}.outputs`, ti.outputs, set('parameters'))
      const ps = Array.isArray(ti.outputs.parameters) ? ti.outputs.parameters : []
      ps.forEach((pi, j) => {
        if (isMap(pi) && isMap(pi.valueFrom)) checkFields(v, `${p}.outputs.parameters[${j}].valueFrom`, pi.valueFrom, set('path'))
      })
    }
    if (isMap(ti.dag)) {
      checkFields(v, `${p}.dag`, ti.dag, set('tasks', 'maxParallel'))
      const ts = Array.isArray(ti.dag.tasks) ? ti.dag.tasks : []
      ts.forEach((tk, j) => {
        if (isMap(tk)) checkFields(v, `${p}.dag.tasks[${j}]`, tk, TASK_FIELDS)
      })
    }
  })
}

export const isApproval = (r: Task['templateRef']): boolean =>
  !!r && r.name === CATALOGUE_TEMPLATE && r.template === 'approval' && r.clusterScope

function templateOf(spec: Spec, name: string): Template | undefined {
  return spec.templates.find((t) => t.name === name)
}

function argument(a: Arguments | undefined, name: string): string | undefined {
  const p = a?.parameters.find((x) => x.name === name)
  if (!p) return undefined
  return p.value ?? ''
}

function stepKinds(t: Template): string[] {
  const k: string[] = []
  if (t.dag) k.push('dag')
  if (t.container) k.push('container')
  if (t.script) k.push('script')
  if (t.http) k.push('http')
  if (t.suspend) k.push('suspend')
  if (t.signal) k.push('signal')
  return k
}

function findCycle(deps: ReadonlyMap<string, string[]>): string {
  const state = new Map<string, number>()
  const visit = (n: string): string => {
    const s = state.get(n) ?? 0
    if (s === 1) return n
    if (s === 2) return ''
    state.set(n, 1)
    for (const d of deps.get(n) ?? []) {
      const c = visit(d)
      if (c) return c
    }
    state.set(n, 2)
    return ''
  }
  for (const k of goSort([...deps.keys()])) {
    const c = visit(k)
    if (c) return c
  }
  return ''
}

function ancestors(n: string, deps: ReadonlyMap<string, string[]>): Set<string> {
  const out = new Set<string>()
  const walk = (x: string) => {
    for (const d of deps.get(x) ?? []) {
      if (!out.has(d)) {
        out.add(d)
        walk(d)
      }
    }
  }
  walk(n)
  return out
}

class Validation {
  activities = 0
  events = 0
  readonly stack = new Set<string>()
  constructor(
    readonly v: Verdict,
    readonly spec: Spec,
    readonly signals: ReadonlySet<string>,
    readonly params: ReadonlyMap<string, string>,
    readonly defaultRetry: RetryStrategy | undefined,
  ) {}

  err(path: string, message: string) {
    this.v.errors.push({ path, message })
  }

  schedules() {
    const seen = new Set<string>()
    this.spec.schedules.forEach((raw, i) => {
      const p = `spec.schedules[${i}]`
      const d = parseScheduleDecl(raw)
      if ('error' in d) return this.err(p, d.error)
      if (!LABEL_RE.test(d.name)) this.err(`${p}.name`, `schedule name ${q(d.name)} is not a DNS label (it becomes part of the schedule id)`)
      if (seen.has(d.name)) this.err(`${p}.name`, `duplicate schedule ${q(d.name)}`)
      seen.add(d.name)
      if (d.calendar.length + d.cron.length + d.interval.length === 0) this.err(p, 'a schedule names at least one of calendar, cron or interval')
      d.cron.forEach((c, j) => {
        const n = c.split(/\s+/).filter(Boolean).length
        if (!c.startsWith('@') && (n < 5 || n > 7)) {
          this.err(`${p}.cron[${j}]`, `cron ${q(c)} has ${n} fields; it has 5 (minute hour day month weekday), 6 or 7, or is an @-macro`)
        }
      })
      const se = scheduleSpecError(d)
      if (se) this.err(p, se)
      if (d.timezone !== '' && !isIanaZone(d.timezone)) this.err(`${p}.timezone`, `timezone ${q(d.timezone)} is not an IANA time zone`)
      if (d.overlap !== '' && !(OVERLAP_POLICIES as readonly string[]).includes(d.overlap)) {
        this.err(`${p}.overlap`, `overlap ${q(d.overlap)} is not one of Skip, BufferOne, BufferAll, CancelOther, TerminateOther or AllowAll`)
      }
      if (d.catchupWindow !== '') {
        const c = positiveDuration(d.catchupWindow)
        if ('error' in c || c.ns < 10 * SECOND) {
          this.err(`${p}.catchupWindow`, `catchupWindow ${q(d.catchupWindow)} is not a duration of at least 10s (Temporal's minimum)`)
        }
      }
      for (const k of goSort(Object.keys(d.parameters))) {
        if (!this.params.has(k)) this.err(`${p}.parameters`, `parameter ${q(k)} is not a workflow parameter of this definition`)
      }
    })
  }

  template(p: string, t: Template) {
    const kinds = stepKinds(t)
    if (kinds.length !== 1) {
      return this.err(p, `template ${q(t.name)} must be exactly one of dag, container, script, http, suspend or signal (has ${goList(kinds)})`)
    }
    if (t.retryStrategy) {
      const r = resolveRetry(t.retryStrategy, this.params)
      if ('error' in r) this.err(`${p}.retryStrategy`, r.error)
    }
    if (t.activeDeadlineSeconds !== undefined && (t.activeDeadlineSeconds <= 0 || t.activeDeadlineSeconds > 7 * 24 * 3600)) {
      this.err(`${p}.activeDeadlineSeconds`, 'must be between 1 and 604800')
    }
    const inputs = new Set((t.inputs?.parameters ?? []).map((x) => x.name))
    this.tokens(p, t, inputs)
    if (t.container) {
      const c = t.container
      if (c.image === '') this.err(`${p}.container.image`, 'an image is required')
      this.requests(`${p}.container.resources`, c.resources)
      this.env(`${p}.container.env`, c.env)
      if ((t.outputs?.parameters.length ?? 0) > 0 && c.command.length === 0) {
        this.err(`${p}.container.command`, 'a container with outputs names its command (the output wrapper runs it)')
      }
    } else if (t.script) {
      const s = t.script
      if (s.image === '') this.err(`${p}.script.image`, 'an image is required')
      const bytes = new TextEncoder().encode(s.source).length
      if (bytes > MAX_SCRIPT_SOURCE) this.err(`${p}.script.source`, `the source is ${bytes} bytes; the cap is ${MAX_SCRIPT_SOURCE}`)
      if (s.source.includes('{{')) {
        this.err(`${p}.script.source`, 'parameters reach a script as environment variables PARAM_<NAME>; {{…}} is never spliced into its source')
      }
      this.requests(`${p}.script.resources`, s.resources)
      this.env(`${p}.script.env`, s.env)
    } else if (t.http) {
      const h = t.http
      const u = h.url.toLowerCase()
      if (h.url === '') this.err(`${p}.http.url`, 'a url is required')
      else if (!u.startsWith('https://') && !u.startsWith('http://')) this.err(`${p}.http.url`, 'the url must be http(s)')
      if (!['', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(h.method.toUpperCase())) {
        this.err(`${p}.http.method`, `method ${q(h.method)} is not supported`)
      }
      if (h.timeoutSeconds < 0 || h.timeoutSeconds > 300) this.err(`${p}.http.timeoutSeconds`, 'must be between 1 and 300')
      if (h.successCondition !== '') {
        const e = checkSuccessCondition(h.successCondition)
        if (e) this.err(`${p}.http.successCondition`, e)
      }
      this.env(`${p}.http.headers`, h.headers)
      for (const k of goSort(Object.keys(h.outputs?.jsonPath ?? {}))) {
        if (!NAME_RE.test(k)) this.err(`${p}.http.outputs.jsonPath`, `output name ${q(k)} is not valid`)
      }
    } else if (t.suspend) {
      const d = argoDuration(t.suspend.duration)
      if ('error' in d || d.ns <= 0) {
        this.err(`${p}.suspend.duration`, 'a positive duration is required (a suspend without one would wait for a person: use an approval)')
      }
    } else if (t.signal) {
      if (!this.signals.has(t.signal.name)) this.err(`${p}.signal.name`, `signal ${q(t.signal.name)} is not declared in spec.signals`)
      if (t.signal.timeout !== '') {
        const d = argoDuration(t.signal.timeout)
        if ('error' in d || d.ns <= 0) this.err(`${p}.signal.timeout`, 'not a positive duration')
      }
    } else if (t.dag) {
      this.dag(`${p}.dag`, t)
    }
    t.outputs?.parameters.forEach((op, j) => {
      const pp = `${p}.outputs.parameters[${j}]`
      if (!t.container && !t.script) this.err(pp, 'only container and script steps declare output parameters')
      if (!op.valueFrom || op.valueFrom.path === '') this.err(pp, 'an output parameter reads valueFrom.path')
    })
  }

  requests(p: string, r: { requests: Record<string, string> }) {
    if (Object.keys(r.requests ?? {}).length === 0) this.err(`${p}.requests`, 'resources.requests are required (no defaults are applied to step pods)')
  }

  env(p: string, env: EnvVar[]) {
    env.forEach((e, i) => {
      const ep = `${p}[${i}]`
      if (!ENV_NAME_RE.test(e.name) && !p.includes('headers')) this.err(ep, `${q(e.name)} is not a valid environment variable name`)
      if (e.name.startsWith('ADHAR_')) this.err(ep, "ADHAR_* variables are the platform's")
      if (e.value !== undefined && e.valueFrom !== undefined) this.err(ep, 'value and valueFrom are exclusive')
      if (e.value !== undefined && SECRETISH_RE.test(e.name)) {
        this.err(
          ep,
          `${q(e.name)} is named like a secret but carries a literal value; use valueFrom.secretKeyRef so the value never enters the definition or the history`,
        )
      }
      if (e.valueFrom && (e.valueFrom.secretKeyRef === undefined) === (e.valueFrom.configMapKeyRef === undefined)) {
        this.err(ep, 'valueFrom names exactly one of secretKeyRef or configMapKeyRef')
      }
    })
  }

  tokens(p: string, t: Template, inputs: ReadonlySet<string>) {
    const strs: string[] = []
    const values = (env: Array<{ value?: string }>) => env.forEach((e) => e.value !== undefined && strs.push(e.value))
    if (t.container) {
      strs.push(...t.container.command, ...t.container.args)
      values(t.container.env)
    }
    if (t.script) values(t.script.env)
    if (t.http) {
      strs.push(t.http.url, t.http.body)
      values(t.http.headers)
    }
    for (const s of strs) {
      const refs = tokensIn(s)
      if ('error' in refs) {
        this.err(p, refs.error)
        continue
      }
      for (const r of refs) {
        if (r.kind === 'inputs') {
          if (!inputs.has(r.name!)) this.err(p, `{{inputs.parameters.${r.name}}}: template ${q(t.name)} declares no such input`)
        } else if (r.kind === 'workflow') {
          if (!this.params.has(r.name!)) this.err(p, `{{workflow.parameters.${r.name}}}: no such workflow parameter`)
        } else {
          this.err(p, 'a step template reads only its inputs and workflow.parameters; pass task outputs and items in as arguments')
        }
      }
    }
  }

  dag(p: string, t: Template) {
    const d = t.dag!
    if (d.tasks.length === 0) this.err(`${p}.tasks`, 'a DAG has at least one task')
    if (d.tasks.length > MAX_TASKS_PER_DAG) {
      this.err(`${p}.tasks`, `${d.tasks.length} tasks; the cap per DAG is ${MAX_TASKS_PER_DAG} — split it into sub-flows`)
    }
    if (d.maxParallel !== undefined && (d.maxParallel < 1 || d.maxParallel > MAX_MAX_PARALLEL)) {
      this.err(`${p}.maxParallel`, `must be between 1 and ${MAX_MAX_PARALLEL}`)
    }
    const byName = new Map<string, Task>()
    d.tasks.forEach((tk, i) => {
      if (!NAME_RE.test(tk.name)) this.err(`${p}.tasks[${i}].name`, `task name ${q(tk.name)} is not valid`)
      if (byName.has(tk.name)) this.err(`${p}.tasks[${i}].name`, `duplicate task ${q(tk.name)}`)
      byName.set(tk.name, tk)
    })
    const deps = new Map<string, string[]>()
    d.tasks.forEach((tk, i) => {
      const tp = `${p}.tasks[${i}]`
      const n = [tk.template !== '', !!tk.templateRef, !!tk.workflow, !!tk.workflowRef].filter(Boolean).length
      if (n !== 1) this.err(tp, `task ${q(tk.name)} names exactly one of template, templateRef, workflow or workflowRef`)
      if (tk.template !== '') {
        const tt = templateOf(this.spec, tk.template)
        if (!tt) this.err(`${tp}.template`, `template ${q(tk.template)} does not exist`)
        else if (tt.name === t.name) this.err(`${tp}.template`, 'a DAG cannot run itself')
        else {
          for (const ip of tt.inputs?.parameters ?? []) {
            if (ip.value === undefined && ip.default === undefined && argument(tk.arguments, ip.name) === undefined) {
              this.err(`${tp}.arguments`, `template ${q(tt.name)} needs input ${q(ip.name)}`)
            }
          }
        }
      }
      const r = tk.templateRef
      if (r) {
        if (isApproval(r)) this.approval(tp, tk)
        else if (r.name === CATALOGUE_TEMPLATE) {
          this.err(
            `${tp}.templateRef`,
            'contract 1 knows one catalogue step, {name: adhar-steps, template: approval, clusterScope: true}; the catalogue\'s other steps are durable nodes of their own, and another durable workflow is a workflowRef',
          )
        } else this.delegation(tp, tk)
      }
      if (tk.compensate && tk.template === '' && (!tk.templateRef || isApproval(tk.templateRef))) {
        this.err(
          `${tp}.compensate`,
          'only a task that runs a template or delegates to Argo has something to compensate; on an approval, a code workflow or a workflowRef it would never run',
        )
      }
      if (tk.workflow && tk.workflow.type === '') this.err(`${tp}.workflow.type`, 'a code workflow names its type')
      if (tk.workflow && tk.workflow.timeout !== '') {
        const dd = argoDuration(tk.workflow.timeout)
        if ('error' in dd) this.err(`${tp}.workflow.timeout`, dd.error)
      }
      if (tk.workflowRef && !NAME_RE.test(tk.workflowRef.name)) this.err(`${tp}.workflowRef.name`, `${q(tk.workflowRef.name)} is not a DurableWorkflow name`)
      if (tk.compensate) {
        const ct = templateOf(this.spec, tk.compensate.template)
        if (!ct) this.err(`${tp}.compensate.template`, `template ${q(tk.compensate.template)} does not exist`)
        else if (!ct.container && !ct.script && !ct.http) this.err(`${tp}.compensate.template`, 'a compensation is a container, script or http step')
      }
      if (tk.withItems.length > MAX_FAN_OUT) {
        this.err(
          `${tp}.withItems`,
          `${tk.withItems.length} items; the in-workflow fan-out cap is ${MAX_FAN_OUT} (chunked fan-out arrives in T5) — split it`,
        )
      }
      if (tk.when !== '') {
        const e = checkWhen(tk.when)
        if (e) this.err(`${tp}.when`, e)
      }
      const ds = dependsOn(tk)
      const names = 'error' in ds ? [] : ds.names
      if ('error' in ds) this.err(`${tp}.depends`, ds.error)
      for (const dn of names) {
        if (!byName.has(dn)) this.err(`${tp}.depends`, `task ${q(dn)} does not exist in this DAG`)
        if (dn === tk.name) this.err(`${tp}.depends`, 'a task cannot depend on itself')
      }
      deps.set(tk.name, names)
    })
    const cyc = findCycle(deps)
    if (cyc) this.err(p, `the tasks form a cycle through ${q(cyc)}`)
    d.tasks.forEach((tk, i) => {
      const anc = ancestors(tk.name, deps)
      const args = (tk.arguments?.parameters ?? []).flatMap((a) => (a.value !== undefined ? [a.value] : []))
      const groups: Array<{ path: string; strs: string[] }> = [{ path: `${p}.tasks[${i}].arguments`, strs: args }]
      if (tk.workflow) groups.push({ path: `${p}.tasks[${i}].workflow.input`, strs: stringsIn(tk.workflow.input) })
      for (const g of groups) {
        for (const s of g.strs) {
          const refs = tokensIn(s)
          if ('error' in refs) {
            this.err(g.path, refs.error)
            continue
          }
          for (const r of refs) {
            if (r.kind === 'task-param' || r.kind === 'task-result') {
              if (!anc.has(r.task!)) this.err(g.path, `task ${q(tk.name)} reads task ${q(r.task!)}, which it does not depend on`)
            } else if (r.kind === 'item') {
              if (tk.withItems.length === 0) this.err(g.path, '{{item}} outside a withItems task')
            } else if (r.kind === 'workflow') {
              if (!this.params.has(r.name!)) this.err(g.path, `{{workflow.parameters.${r.name}}}: no such workflow parameter`)
            }
          }
        }
      }
    })
  }

  delegation(tp: string, tk: Task) {
    const r = tk.templateRef!
    if (r.name.length > 253 || !K8S_NAME_RE.test(r.name)) this.err(`${tp}.templateRef.name`, `${q(r.name)} is not a WorkflowTemplate name`)
    if (r.template === '') this.err(`${tp}.templateRef.template`, 'a delegation to Argo names the template it starts at (its entrypoint)')
    else if (!NAME_RE.test(r.template)) this.err(`${tp}.templateRef.template`, `${q(r.template)} is not a template name`)
    for (const a of tk.arguments?.parameters ?? []) {
      if (a.value === undefined) this.err(`${tp}.arguments`, `argument ${q(a.name)} of a delegation to Argo has no value`)
    }
  }

  approval(tp: string, tk: Task) {
    const ap = argument(tk.arguments, 'approvers')
    if (ap === undefined || ap.trim() === '') this.err(`${tp}.arguments`, 'an approval names its approvers (comma-separated groups)')
    const fs = argument(tk.arguments, 'forbidSelfApproval')
    if (fs !== undefined && fs !== 'true' && fs !== 'false') this.err(`${tp}.arguments`, 'forbidSelfApproval is true or false')
    const to = argument(tk.arguments, 'timeout')
    if (to !== undefined) {
      const d = argoDuration(to)
      if ('error' in d || d.ns <= 0) this.err(`${tp}.arguments`, `timeout ${q(to)} is not a positive duration`)
    }
  }

  count(t: Template, times: number, depth: number) {
    if (depth > MAX_DEPTH) return this.err('spec', `templates nest deeper than ${MAX_DEPTH}`)
    if (this.stack.has(t.name)) return this.err('spec', `template ${q(t.name)} runs itself`)
    this.stack.add(t.name)
    try {
      let attempts = 1
      const plan = resolveRetry(t.retryStrategy ?? this.defaultRetry, this.params)
      if (!('error' in plan)) attempts = plan.limit + 1
      if (t.container || t.script || t.http) {
        this.activities += times
        this.events += times * (attempts * EVENTS_PER_ACTIVITY + (attempts - 1) * 2)
      } else if (t.suspend) {
        this.events += times * EVENTS_PER_TIMER
      } else if (t.signal) {
        this.events += times * (EVENTS_PER_TIMER + EVENTS_PER_UPDATE)
      } else if (t.dag) {
        for (const tk of t.dag.tasks) {
          const n = tk.withItems.length > 0 ? times * tk.withItems.length : times
          if (tk.template !== '') {
            const tt = templateOf(this.spec, tk.template)
            if (tt) this.count(tt, n, depth + 1)
          } else if (isApproval(tk.templateRef)) {
            this.activities += n
            this.events += n * (EVENTS_PER_TIMER + EVENTS_PER_UPDATE + EVENTS_PER_ACTIVITY)
          } else if (tk.templateRef || tk.workflow) {
            this.activities += n
            this.events += n * EVENTS_PER_ACTIVITY
          } else if (tk.workflowRef) {
            this.events += n * 6
          }
          if (tk.compensate) {
            const ct = templateOf(this.spec, tk.compensate.template)
            if (ct) this.count(ct, n, depth + 1)
          }
        }
      }
    } finally {
      this.stack.delete(t.name)
    }
  }
}

/** `durable.Validate`: THE rules, over the decoded spec and the raw map. */
export function validateSpec(spec: Spec, raw?: Record<string, unknown>): Verdict {
  const v: Verdict = { errors: [], warnings: [], activities: 0, events: 0 }
  if (raw) {
    checkFields(v, 'spec', raw, SPEC_FIELDS)
    checkRaw(v, raw)
  }
  if (!SUPPORTED_CONTRACTS.includes(spec.contract)) {
    v.errors.push({ path: 'spec.contract', message: `contract ${spec.contract} is not supported by this interpreter (supported: ${goList(SUPPORTED_CONTRACTS.map(String))})` })
    return v
  }
  const names = new Set<string>()
  spec.templates.forEach((t, i) => {
    const p = `spec.templates[${i}]`
    if (!NAME_RE.test(t.name) || t.name.length > 128) v.errors.push({ path: `${p}.name`, message: `template name ${q(t.name)} is not a valid name` })
    if (names.has(t.name)) v.errors.push({ path: `${p}.name`, message: `duplicate template ${q(t.name)}` })
    names.add(t.name)
  })
  if (!templateOf(spec, spec.entrypoint)) v.errors.push({ path: 'spec.entrypoint', message: `entrypoint ${q(spec.entrypoint)} is not a template` })
  if (spec.onExit !== '' && !templateOf(spec, spec.onExit)) v.errors.push({ path: 'spec.onExit', message: `onExit ${q(spec.onExit)} is not a template` })
  const params = new Map<string, string>()
  const seen = new Set<string>()
  spec.arguments?.parameters.forEach((a, i) => {
    const p = `spec.arguments.parameters[${i}]`
    if (!NAME_RE.test(a.name)) v.errors.push({ path: p, message: `parameter name ${q(a.name)} is not valid` })
    if (seen.has(a.name)) v.errors.push({ path: p, message: `duplicate parameter ${q(a.name)}` })
    seen.add(a.name)
    for (const val of [a.value, a.default]) {
      if (val !== undefined && a.enum.length > 0 && !a.enum.includes(val)) v.errors.push({ path: p, message: `value ${q(val)} is not one of ${goList(a.enum)}` })
    }
    params.set(a.name, '0')
  })
  const signals = new Set<string>()
  spec.signals.forEach((s, i) => {
    const p = `spec.signals[${i}]`
    if (!NAME_RE.test(s.name) || s.name.startsWith('adhar.')) v.errors.push({ path: p, message: `signal name ${q(s.name)} is not valid (adhar.* is reserved)` })
    if (signals.has(s.name)) v.errors.push({ path: p, message: `duplicate signal ${q(s.name)}` })
    signals.add(s.name)
  })
  let defaultRetry: RetryStrategy | undefined
  if (spec.defaults) {
    defaultRetry = spec.defaults.retryStrategy
    if (spec.defaults.timeout !== '') {
      const d = argoDuration(spec.defaults.timeout)
      if ('error' in d) v.errors.push({ path: 'spec.defaults.timeout', message: d.error })
    }
  }
  const vc = new Validation(v, spec, signals, params, defaultRetry)
  vc.schedules()
  spec.templates.forEach((t, i) => vc.template(`spec.templates[${i}]`, t))
  const entry = templateOf(spec, spec.entrypoint)
  if (entry) vc.count(entry, 1, 0)
  const exit = templateOf(spec, spec.onExit)
  if (exit) vc.count(exit, 1, 0)
  vc.events += EVENTS_PER_RUN
  v.activities = vc.activities
  v.events = vc.events
  if (vc.activities > MAX_ACTIVITIES) {
    v.errors.push({ path: 'spec', message: `one execution would run ${vc.activities} activities; the cap is ${MAX_ACTIVITIES} — split it into sub-flows (workflowRef)` })
  }
  if (vc.events > EVENT_BUDGET) {
    v.errors.push({
      path: 'spec',
      message: `one execution could write about ${vc.events} history events with every retry spent; the budget is ${EVENT_BUDGET} — split it into sub-flows (workflowRef)`,
    })
  }
  return v
}

/**
 * Validate a spec as the start activity does it: decode, then Validate. A
 * spec that does not decode is one error with no path (as the Go test records it).
 */
export function validateRaw(raw: unknown): Verdict {
  const r = parseSpec(raw)
  if (!r.ok) return { errors: [{ path: '', message: r.error }], warnings: [], activities: 0, events: 0 }
  return validateSpec(r.spec, r.raw)
}

/* ─────────────────────────── the designer's diagnostics ─────────────────────────── */

/** `spec.templates[2].dag.tasks[0].when` → ['spec', 'templates', 2, 'dag', 'tasks', 0, 'when']. */
export function parseGoPath(path: string): Path {
  if (!path) return []
  const out: Array<string | number> = []
  for (const part of path.split('.')) {
    const m = /^([^[\]]*)((\[\d+\])*)$/.exec(part)
    if (!m) {
      out.push(part)
      continue
    }
    if (m[1]) out.push(m[1])
    for (const ix of m[2].matchAll(/\[(\d+)\]/g)) out.push(Number(ix[1]))
  }
  return out
}

/** A stable code per message family, so the canvas can group and the tests can name them. */
function codeOf(message: string): string {
  if (message.startsWith('Argo only:')) return 'durable/argo-only'
  if (message.startsWith('unknown field')) return 'durable/unknown-field'
  if (message.startsWith('spec does not decode') || message.startsWith('spec is not')) return 'durable/decode'
  if (message.startsWith('when ')) return 'durable/when'
  if (message.startsWith('depends ') || message.includes('does not exist in this DAG') || message.includes('cycle through')) return 'durable/depends'
  if (message.includes('activities; the cap') || message.includes('history events')) return 'durable/budget'
  if (message.startsWith('not a schedule') || message.startsWith('schedule ') || message.includes('a schedule names')) return 'durable/schedule'
  return 'durable/rule'
}

/**
 * The verdict as the designer's diagnostics: paths into the document, the
 * YAML range for Monaco, and the task or template each belongs to so the
 * card carries the badge.
 */
export function diagnosticsOf(d: WfDoc, verdict: Verdict, entry: string): Diagnostic[] {
  const out: Diagnostic[] = []
  for (const [level, list] of [['error', verdict.errors], ['warning', verdict.warnings]] as const) {
    for (const g of list) {
      const path = parseGoPath(g.path)
      // Point at the deepest node that exists, so a missing field still has a place.
      let at: Path = path
      while (at.length && getIn(d, at) === undefined) at = at.slice(0, -1)
      const diag: Diagnostic = { level, code: codeOf(g.message), message: g.message, path, source: 'client' }
      const range = rangeOf(d, at)
      if (range) diag.range = range
      if (path[0] === 'spec' && path[1] === 'templates' && typeof path[2] === 'number') {
        const tname = getIn<unknown>(d, ['spec', 'templates', path[2], 'name'])
        if (typeof tname === 'string') {
          if (path[3] === 'dag' && path[4] === 'tasks' && typeof path[5] === 'number') {
            const task = getIn<unknown>(d, ['spec', 'templates', path[2], 'dag', 'tasks', path[5], 'name'])
            if (typeof task === 'string') diag.task = { dag: tname, name: task, uid: tname === entry ? task : `${tname}/${task}` }
          } else diag.template = tname
        }
      }
      out.push(diag)
    }
  }
  return out
}
