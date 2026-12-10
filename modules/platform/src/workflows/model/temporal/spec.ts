/**
 * A DurableWorkflow's spec (adhar `platform/workflows/durable/spec.go`,
 * contract 1, design 0029 §7.2): its types, the decode the Go interpreter
 * makes of it, and the canonical JSON its spec hash is taken over.
 *
 * The decode is Go's `encoding/json` into the Go structs, reproduced: a field
 * is matched exactly and then case-insensitively, `null` leaves a value field
 * as it was and clears a pointer, and a value of the wrong JSON type is an
 * error ("json: cannot unmarshal string into Go struct field Spec.contract of
 * type int") — the FIRST in document order, as Go's decoder keeps it. A field
 * the structs do not carry is ignored here, as there: `validate.ts` reads the
 * raw document for those, and refuses or names them (§7.2, INV-T9).
 *
 * Pure: `validate_test.ts` (the shared vectors), `spec_test.ts`.
 */

export const CONTRACT = 1
export const SUPPORTED_CONTRACTS: readonly number[] = [1]

export interface Parameter {
  name: string
  value?: string
  default?: string
  enum: string[]
  description: string
  valueFrom?: { path: string }
}
export interface Arguments {
  parameters: Parameter[]
}
export interface Backoff {
  duration: string
  factor: unknown
  cap: string
  maxDuration: string
}
export interface RetryStrategy {
  limit: unknown
  retryPolicy: string
  backoff?: Backoff
}
export interface KeyRef {
  name: string
  key: string
}
export interface EnvVar {
  name: string
  value?: string
  valueFrom?: { secretKeyRef?: KeyRef; configMapKeyRef?: KeyRef }
}
export interface Resources {
  requests: Record<string, string>
  limits: Record<string, string>
}
export interface Container {
  image: string
  command: string[]
  args: string[]
  env: EnvVar[]
  resources: Resources
  workingDir: string
}
export interface Script {
  image: string
  command: string[]
  source: string
  env: EnvVar[]
  resources: Resources
  workingDir: string
}
export interface Http {
  url: string
  method: string
  headers: EnvVar[]
  body: string
  successCondition: string
  timeoutSeconds: number
  outputs?: { headers: string[]; body: boolean; jsonPath: Record<string, string> }
  resources?: Resources
}
export interface TemplateRef {
  name: string
  template: string
  clusterScope: boolean
}
export interface Task {
  name: string
  template: string
  templateRef?: TemplateRef
  depends: string
  dependencies: string[]
  arguments?: Arguments
  withItems: unknown[]
  when: string
  compensate?: { template: string }
  workflow?: { type: string; taskQueue: string; input: Record<string, unknown>; timeout: string }
  workflowRef?: { name: string }
}
export interface Template {
  name: string
  inputs?: Arguments
  outputs?: { parameters: Parameter[] }
  dag?: { maxParallel?: number; tasks: Task[] }
  container?: Container
  script?: Script
  http?: Http
  suspend?: { duration: string }
  signal?: { name: string; timeout: string }
  retryStrategy?: RetryStrategy
  activeDeadlineSeconds?: number
}
export interface Spec {
  contract: number
  entrypoint: string
  arguments?: Arguments
  defaults?: { retryStrategy?: RetryStrategy; timeout: string }
  signals: Array<{ name: string; schema: Record<string, unknown> }>
  /** Kept as the raw JSON values: `validate.ts` decodes each strictly. */
  schedules: unknown[]
  onExit: string
  templates: Template[]
}

/* ─────────────────────────── the Go decoder ─────────────────────────── */

/** A Go type, as far as `encoding/json` cares. */
export type GoType =
  | { k: 'string' }
  | { k: 'int'; name: 'int' | 'int64' }
  | { k: 'bool' }
  | { k: 'float' }
  | { k: 'any' }
  /** json.RawMessage: any JSON value, kept as it is. */
  | { k: 'raw' }
  | { k: 'ptr'; of: GoType }
  | { k: 'slice'; of: GoType }
  | { k: 'map'; of: GoType }
  | { k: 'struct'; name: string; fields: Readonly<Record<string, GoType>> }

const S: GoType = { k: 'string' }
const INT: GoType = { k: 'int', name: 'int' }
const INT64: GoType = { k: 'int', name: 'int64' }
const BOOL: GoType = { k: 'bool' }
const ANY: GoType = { k: 'any' }
const ptr = (of: GoType): GoType => ({ k: 'ptr', of })
const slice = (of: GoType): GoType => ({ k: 'slice', of })
const map = (of: GoType): GoType => ({ k: 'map', of })
const struct = (name: string, fields: Record<string, GoType>): GoType => ({ k: 'struct', name, fields })

const VALUE_FROM = struct('ValueFrom', { path: S })
const PARAMETER = struct('Parameter', { name: S, value: ptr(S), default: ptr(S), enum: slice(S), description: S, valueFrom: ptr(VALUE_FROM) })
const ARGUMENTS = struct('Arguments', { parameters: slice(PARAMETER) })
const BACKOFF = struct('Backoff', { duration: S, factor: ANY, cap: S, maxDuration: S })
const RETRY = struct('RetryStrategy', { limit: ANY, retryPolicy: S, backoff: ptr(BACKOFF) })
const KEY_REF = struct('KeyRef', { name: S, key: S })
const ENV_VALUE_FROM = struct('EnvValueFrom', { secretKeyRef: ptr(KEY_REF), configMapKeyRef: ptr(KEY_REF) })
const ENV = struct('EnvVar', { name: S, value: ptr(S), valueFrom: ptr(ENV_VALUE_FROM) })
const RESOURCES = struct('Resources', { requests: map(S), limits: map(S) })

/** The Go `durable.Spec`. */
export const SPEC_TYPE: GoType = struct('Spec', {
  contract: INT,
  entrypoint: S,
  arguments: ptr(ARGUMENTS),
  defaults: ptr(struct('Defaults', { retryStrategy: ptr(RETRY), timeout: S })),
  signals: slice(struct('SignalDecl', { name: S, schema: map(ANY) })),
  schedules: slice({ k: 'raw' }),
  onExit: S,
  templates: slice(struct('Template', {
    name: S,
    inputs: ptr(ARGUMENTS),
    outputs: ptr(struct('Outputs', { parameters: slice(PARAMETER) })),
    dag: ptr(struct('DAG', {
      maxParallel: ptr(INT),
      tasks: slice(struct('Task', {
        name: S,
        template: S,
        templateRef: ptr(struct('TemplateRef', { name: S, template: S, clusterScope: BOOL })),
        depends: S,
        dependencies: slice(S),
        arguments: ptr(ARGUMENTS),
        withItems: slice(ANY),
        when: S,
        compensate: ptr(struct('Compensation', { template: S })),
        workflow: ptr(struct('CodeWorkflow', { type: S, taskQueue: S, input: map(ANY), timeout: S })),
        workflowRef: ptr(struct('WorkflowRef', { name: S })),
      })),
    })),
    container: ptr(struct('Container', { image: S, command: slice(S), args: slice(S), env: slice(ENV), resources: RESOURCES, workingDir: S })),
    script: ptr(struct('Script', { image: S, command: slice(S), source: S, env: slice(ENV), resources: RESOURCES, workingDir: S })),
    http: ptr(struct('HTTP', {
      url: S,
      method: S,
      headers: slice(ENV),
      body: S,
      successCondition: S,
      timeoutSeconds: INT,
      outputs: ptr(struct('HTTPOutputs', { headers: slice(S), body: BOOL, jsonPath: map(S) })),
      resources: ptr(RESOURCES),
    })),
    suspend: ptr(struct('Suspend', { duration: S })),
    signal: ptr(struct('SignalWait', { name: S, timeout: S })),
    retryStrategy: ptr(RETRY),
    activeDeadlineSeconds: ptr(INT64),
  })),
})

/** The JSON type Go names in an unmarshal error. */
function jsonKind(v: unknown): string {
  if (Array.isArray(v)) return 'array'
  if (typeof v === 'number') return 'number'
  if (typeof v === 'boolean') return 'bool'
  if (typeof v === 'string') return 'string'
  return 'object'
}

function goTypeName(t: GoType, pkg = 'durable'): string {
  switch (t.k) {
    case 'string':
      return 'string'
    case 'int':
      return t.name
    case 'bool':
      return 'bool'
    case 'float':
      return 'float64'
    case 'any':
      return 'interface {}'
    case 'raw':
      return 'jsontext.Value'
    case 'ptr':
      return `*${goTypeName(t.of, pkg)}`
    case 'slice':
      return `[]${goTypeName(t.of, pkg)}`
    case 'map':
      return `map[string]${goTypeName(t.of, pkg)}`
    case 'struct':
      return `${pkg}.${t.name}`
  }
}

/** Go's case folding for field names (ASCII; the K/S special folds never occur in these names). */
const fold = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase())

export interface DecodeOptions {
  /** `Decoder.DisallowUnknownFields`. */
  disallowUnknown?: boolean
}

/**
 * Decode a JSON value into a Go type. Returns the value as the Go program
 * would hold it (a nil pointer is `undefined`), and the first error.
 */
export function goDecode(v: unknown, t: GoType, opts: DecodeOptions = {}): { value: unknown; error?: string } {
  let first: string | undefined
  const save = (e: string) => {
    first ??= e
  }
  // Go (1.25+) names the ROOT struct and the whole path to the value, indices and map keys included.
  const root = t.k === 'struct' ? t.name : undefined
  const dec = (v: unknown, t: GoType, cur: unknown, path: string): unknown => {
    const mismatch = (what = jsonKind(v)) => {
      save(root && path
        ? `json: cannot unmarshal ${what} into Go struct field ${root}.${path} of type ${goTypeName(t)}`
        : `json: cannot unmarshal ${what} into Go value of type ${goTypeName(t)}`)
      return cur
    }
    if (v === null || v === undefined) {
      // null clears a pointer, slice, map or interface; a value keeps what it had.
      return t.k === 'ptr' || t.k === 'any' ? undefined : t.k === 'slice' || t.k === 'map' ? zero(t) : t.k === 'raw' ? null : cur
    }
    switch (t.k) {
      case 'any':
      case 'raw':
        return v
      case 'ptr':
        return dec(v, t.of, cur ?? zero(t.of), path)
      case 'string':
        return typeof v === 'string' ? v : mismatch()
      case 'bool':
        return typeof v === 'boolean' ? v : mismatch()
      case 'float':
        return typeof v === 'number' ? v : mismatch()
      case 'int':
        if (typeof v !== 'number') return mismatch()
        if (!Number.isInteger(v) || Math.abs(v) >= 9.223372036854776e18) return mismatch(`number ${String(v)}`)
        return v
      case 'slice': {
        if (!Array.isArray(v)) return mismatch()
        return v.map((x, i) => dec(x, t.of, zero(t.of), `${path}.${i}`))
      }
      case 'map': {
        if (jsonKind(v) !== 'object') return mismatch()
        const out: Record<string, unknown> = {}
        for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = dec(x, t.of, zero(t.of), `${path}.${k}`)
        return out
      }
      case 'struct': {
        if (jsonKind(v) !== 'object') return mismatch()
        const out = { ...(cur as Record<string, unknown>) }
        for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
          const field = k in t.fields ? k : Object.keys(t.fields).find((f) => fold(f) === fold(k))
          if (!field) {
            if (opts.disallowUnknown) save(`json: unknown field ${JSON.stringify(k)}`)
            continue
          }
          out[field] = dec(x, t.fields[field], out[field], path ? `${path}.${field}` : field)
        }
        return out
      }
    }
  }
  const value = dec(v, t, zero(t), '')
  return first ? { value, error: first } : { value }
}

/** Go's zero value, in this module's representation. */
export function zero(t: GoType): unknown {
  switch (t.k) {
    case 'string':
      return ''
    case 'int':
    case 'float':
      return 0
    case 'bool':
      return false
    case 'slice':
      return []
    case 'map':
      return {}
    case 'struct': {
      const out: Record<string, unknown> = {}
      for (const [k, f] of Object.entries(t.fields)) {
        const z = zero(f)
        if (z !== undefined) out[k] = z
      }
      return out
    }
    default:
      return undefined
  }
}

/** Plain JSON data: what a YAML reader may hand over beyond JSON (a Date) becomes what JSON would carry. */
export function jsonData(v: unknown): unknown {
  if (v instanceof Date) return v.toISOString()
  if (typeof v === 'bigint') return Number(v)
  if (Array.isArray(v)) return v.map(jsonData)
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v)) if (x !== undefined) out[k] = jsonData(x)
    return out
  }
  return v
}

/**
 * The Go `ParseSpec`: the spec as the interpreter holds it, plus the raw map
 * Validate reads; or the error the start would record.
 */
export function parseSpec(raw: unknown):
  | { ok: true; spec: Spec; raw: Record<string, unknown> }
  | { ok: false; raw?: Record<string, unknown>; error: string } {
  const data = jsonData(raw)
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, error: `spec is not a JSON object: json: cannot unmarshal ${data === null ? 'null' : jsonKind(data)} into Go value of type map[string]interface {}` }
  }
  const r = goDecode(data, SPEC_TYPE)
  if (r.error) return { ok: false, raw: data as Record<string, unknown>, error: `spec does not decode: ${r.error}` }
  return { ok: true, spec: r.value as Spec, raw: data as Record<string, unknown> }
}

/* ─────────────────────────── canonical JSON and the spec hash ─────────────────────────── */

/**
 * The canonical JSON both engines hash (adhar `durable.CanonicalJSON`; the
 * console's publish route has the same function, `publish.ts`, pinned equal by
 * a test): object keys sorted, no insignificant whitespace, HTML characters
 * NOT escaped and — as Go's encoder does — U+2028/U+2029 escaped.
 */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`
  const o = v as Record<string, unknown>
  const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${keys.map((k) => `${canonicalJson(k)}:${canonicalJson(o[k])}`).join(',')}}`
}

/** "sha256:<hex>" of the canonical JSON: the run's pinned definition (§7.4). */
export async function specHash(spec: unknown): Promise<string> {
  const sum = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson(spec))))
  return `sha256:${[...sum].map((b) => b.toString(16).padStart(2, '0')).join('')}`
}
