import { useEffect, useMemo, useState, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Button,
  Card,
  CardBody,
  CardHeader,
  DataTable,
  EmptyState,
  PageActions,
  POLL_FLOOR_MS,
  Spinner,
  StatusBadge,
  useLiveRefetch,
  useToast,
  type StatusKind,
  type Column,
  DrawerWidenButton,
  useDrawerWidth,
  canResource,
  useAccessReview,
  useCan,
  useOverlayDismiss,
  RefreshButton,
  useActiveNamespace,
  useTeamProjects,
} from '@adhar/shell-ui'
import { k8s } from '@adhar/api-clients'
import { kube } from '@adhar/api-clients/k8s'
import { cn, tryParseYaml } from '@adhar/utils'
import { segmentClass, segmentedTrackClass } from '@adhar/shell-ui'
import { client, clusterParam, useActiveCluster } from '../data/client.ts'
import { useGeneric, useNamespaces } from '../data/hooks.ts'
import { GVRS } from '../data/gvr.ts'
import { watchOf } from '../data/live.ts'
import { age } from '../data/format.ts'
import { useVariantsForKind, useXrOptions } from '../data/xrds.ts'
import { AccessDenied } from '../components/role-gate.tsx'
import { toYaml } from '../data/manifest-yaml.ts'
import { provisionState } from '../data/provision-state.ts'
import { YamlView } from '../components/yaml-view.tsx'
import {
  defaultNamespaceFor,
  type FormExtras,
  formFromManifest,
  labelsToText,
  linkedNameField,
  mergeUnder,
  objectNameFor,
  platformNamespaceProblem,
  PLATFORM_NAMESPACE_KINDS,
  TENANCY_NAMESPACE,
  textToLabels,
  withOptionalHints,
} from '../data/claim-form-model.ts'
import {
  attentionItems,
  cloneManifest,
  cloneName,
  composedRefs,
  compositionOf,
  facet,
  filterXrs,
  type GroupKey,
  groupXrs,
  isProtected,
  ownership,
  toYamlBundle,
  type XrState,
  xrState,
} from '../data/xr-ops.ts'
import { AttentionPanel, BulkBar, ChangeLog, downloadText, FilterSelect, GroupSelect, OperationsPanel, STATE_META } from './xr-ops-ui.tsx'
import { DatabaseInsightSection } from './xr-database-panel.tsx'

/**
 * Generic list + detail drawer + **self-service provisioning** for a
 * Crossplane Composite Resource (XR).
 *
 * Every Adhar Platform abstraction (Application, Database, DataPipeline,
 * Pipeline, Route, …) resolves to an XR/claim in the cluster with standard
 * Crossplane conventions:
 *
 *   status.conditions[type=Ready]
 *   status.conditions[type=Synced]
 *   spec.compositionRef.name     (which Composition shaped this XR)
 *   spec.compositionSelector     (label-based selector variant)
 *   spec.crossplane.resourceRefs[] (all composed resources; v1 kept them in status)
 *
 * This component leans on those conventions so we don't need bespoke views
 * per kind — a per-kind config map supplies kind-specific extra columns, the
 * drawer's "Spec" renderer, and (via `formFields`) a generated provisioning
 * wizard. Every mutation goes through the per-user gateway:
 *
 *   - provision / edit → `kube.apply` (server-side apply, fieldManager
 *     `adhar-console` — set by the gateway) so Crossplane reconciles a REAL
 *     claim into backing infrastructure
 *   - deprovision → `kube.delete` on the claim, which tears the
 *     infrastructure down
 *
 * All requests carry the signed-in user's identity, so RBAC and apiserver
 * audit logs reflect the actual actor.
 */

/**
 * sessionStorage key used to hand off a "open the create wizard" intent across
 * a section navigation. The catalog dashboard writes the target kind's GVR
 * `resource` here before deep-linking to `?section=<id>`; the matching
 * <XrList/> reads and clears it on mount (see the effect in `XrList`). Kept in
 * sessionStorage so it survives the full-document navigation a plain anchor
 * triggers (the federated remote does not share the host router).
 */
export const AUTO_CREATE_KEY = 'adhar:platform:autocreate'

/**
 * One field of the generated provisioning form. `key` is a spec path —
 * dot-notation expands into nested objects (`'network.public'` →
 * `spec.network.public`). Populated per kind in `xr-kinds.tsx`.
 */
export interface XrFormField {
  key: string
  label: string
  type: 'text' | 'number' | 'select' | 'boolean' | 'textarea' | 'json'
  required?: boolean
  placeholder?: string
  help?: string
  default?: string | number | boolean
  options?: Array<{ value: string; label: string }>
  /** Offer the names of every XR of this kind on the cluster as the options. */
  optionsFromKind?: string
  min?: number
  max?: number
  mono?: boolean
  pattern?: string
  group?: string
}

export interface XrKindConfig {
  /** GVR used to query the kube-apiserver. */
  gvr: k8s.GVR
  /**
   * Kubernetes `kind` for freshly provisioned claims/composites. Defaults to
   * the human `singular` with non-alphanumerics stripped, but the Adhar
   * Crossplane composites use `Composite<Domain>` kinds (e.g. a "Database"
   * surfaces the `Database` kind), so it's set explicitly per kind.
   */
  kind?: string
  /** Singular + plural human names. */
  singular: string
  plural: string
  /** One-line page subtitle. */
  description: string
  /**
   * Spec keys to surface in the detail drawer's "Spec" section. Drawer shows
   * `key → value` rows for each; anything not listed is folded into the YAML
   * view. Dot-notation paths are supported.
   */
  specFields?: Array<{ key: string; label: string; mono?: boolean }>
  /** Extra columns to insert between name and age. */
  extraColumns?: Column<XR>[]
  /** Upstream docs link surfaced when the XRD isn't installed. */
  docsHref?: string
  /**
   * Fields for the generated provision/edit form. When absent the wizard
   * falls back to a raw spec editor (JSON or simple `key: value` lines) —
   * still a real server-side apply.
   */
  formFields?: XrFormField[]
  /**
   * How to locate the claim's connection Secret in the claim's namespace.
   * `nameFromSpec` is a dot-path into the claim spec whose value is the
   * Secret name (e.g. `'writeConnectionSecretToRef.name'`); `nameTemplate`
   * is a literal name with `<name>` / `<namespace>` placeholders (e.g.
   * `'<name>-conn'`). Optional — the drawer stays graceful when unset or
   * when the Secret doesn't exist yet.
   */
  connectionSecret?: { nameFromSpec?: string; nameTemplate?: string }
  /**
   * Schema-driven apply shape (populated from the live XRD by `xrds.ts`). When
   * `parametersMode` is true, form values nest under `spec.parameters` instead
   * of directly under `spec` — the Adhar `platform.adhar.io` XRD convention.
   * `supportsCompositionSelector` means the XRD schema declares
   * `spec.compositionSelector`, so a variant picker is shown and its
   * `matchLabels` are applied; `compositionSelectorRequired` gates whether a
   * variant *must* be chosen before apply.
   */
  parametersMode?: boolean
  supportsCompositionSelector?: boolean
  compositionSelectorRequired?: boolean
  /**
   * Spec (or `spec.parameters`) keys the form deliberately does not offer —
   * e.g. an Application's `environments`, which belong to its Project. An
   * existing value is carried through an edit untouched, never dropped.
   */
  preservedKeys?: string[]
  /** One line shown above the generated form (why a field is not offered). */
  formNote?: string
}

export interface XR {
  apiVersion: string
  kind: string
  metadata: {
    name: string
    namespace?: string
    creationTimestamp?: string
    deletionTimestamp?: string
    labels?: Record<string, string>
    annotations?: Record<string, string>
    uid?: string
    /** Compared against `status.observedGeneration` to tell "reconciled" from
     *  "not looked at yet" for operators that publish no Ready condition. */
    generation?: number
  }
  spec?: Record<string, unknown>
  status?: {
    conditions?: Array<{
      type: string
      status: 'True' | 'False' | 'Unknown'
      reason?: string
      message?: string
      lastTransitionTime?: string
    }>
    resourceRefs?: Array<{
      apiVersion?: string
      kind?: string
      name?: string
      namespace?: string
    }>
    [k: string]: unknown
  }
}

/* ───── spec-path + manifest helpers ───── */

/** Read a dot-notation path out of a nested object. */
function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj
  for (const part of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return cur
}

/** Write a dot-notation path into a nested object, creating parents. */
function setPath(obj: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split('.')
  let cur = obj
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i]
    const next = cur[p]
    if (next === null || typeof next !== 'object' || Array.isArray(next)) {
      cur[p] = {}
    }
    cur = cur[p] as Record<string, unknown>
  }
  cur[parts[parts.length - 1]] = value
}

/**
 * Kubernetes Kind for the claim manifest, derived from the human singular —
 * `'Data Pipeline'` → `'DataPipeline'`. Edits reuse the live object's own
 * `kind` instead, so this only shapes freshly provisioned claims.
 */
function claimKind(config: XrKindConfig): string {
  return config.kind ?? config.singular.replace(/[^A-Za-z0-9]/g, '')
}

function claimApiVersion(gvr: k8s.GVR): string {
  return gvr.group ? `${gvr.group}/${gvr.version}` : gvr.version
}

/** RFC 1123 subdomain — what the apiserver accepts for object names. */
const DNS_SUBDOMAIN = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/

/**
 * Assemble a spec object from form values. Dot-keys expand into nested
 * objects; empty optional strings/numbers are omitted; booleans are always
 * sent (false is a meaningful value).
 */
function buildSpecFromValues(
  fields: XrFormField[],
  values: Record<string, string | boolean>,
): Record<string, unknown> {
  const spec: Record<string, unknown> = {}
  for (const f of fields) {
    const raw = values[f.key]
    if (f.type === 'boolean') {
      setPath(spec, f.key, raw === true)
      continue
    }
    const s = typeof raw === 'string' ? raw.trim() : ''
    if (!s) continue
    if (f.type === 'number') setPath(spec, f.key, Number(s))
    else if (f.type === 'json') {
      // Validated separately; skip anything that doesn't parse so a bad value
      // never lands in the payload.
      try {
        setPath(spec, f.key, JSON.parse(s))
      } catch {
        /* ignore — validateFieldValues surfaces the error */
      }
    } else setPath(spec, f.key, s)
  }
  return spec
}

/**
 * Assemble the full `spec` for the apply payload from the built values object,
 * honouring the live XRD shape:
 *   - parameters-style XRDs nest all user values under `spec.parameters`;
 *   - flat-style XRDs keep them directly under `spec`.
 * A `compositionSelector.matchLabels` is added only when the XRD schema declares
 * it (so apply never hits "field not declared in schema").
 */
function assembleSpec(
  config: XrKindConfig,
  built: Record<string, unknown>,
  matchLabels?: Record<string, string>,
  existing?: Record<string, unknown>,
): Record<string, unknown> {
  const spec: Record<string, unknown> = {}
  if (config.parametersMode) spec.parameters = built
  else Object.assign(spec, built)
  if (config.supportsCompositionSelector && matchLabels && Object.keys(matchLabels).length) {
    spec.compositionSelector = { matchLabels }
  } else if (config.supportsCompositionSelector && existing?.compositionSelector) {
    // Preserve an existing selector on edit when the picker made no change.
    spec.compositionSelector = existing.compositionSelector
  }
  // Keys the form does not offer keep whatever the object already has.
  const existingInputs = (config.parametersMode ? existing?.parameters : existing) as Record<string, unknown> | undefined
  for (const k of config.preservedKeys ?? []) {
    if (existingInputs?.[k] === undefined) continue
    if (config.parametersMode) (spec.parameters as Record<string, unknown>)[k] = existingInputs[k]
    else spec[k] = existingInputs[k]
  }
  // Carry a pre-existing writeConnectionSecretToRef through edits untouched.
  if (existing?.writeConnectionSecretToRef) {
    spec.writeConnectionSecretToRef = existing.writeConnectionSecretToRef
  }
  return spec
}

function validateFieldValues(
  fields: XrFormField[],
  values: Record<string, string | boolean>,
): Record<string, string> {
  const errors: Record<string, string> = {}
  for (const f of fields) {
    if (f.type === 'boolean') continue
    const raw = values[f.key]
    const s = typeof raw === 'string' ? raw.trim() : ''
    if (!s) {
      if (f.required) errors[f.key] = 'Required'
      continue
    }
    if (f.type === 'number') {
      const n = Number(s)
      if (!Number.isFinite(n)) errors[f.key] = 'Must be a number'
      else if (f.min !== undefined && n < f.min) errors[f.key] = `Must be ≥ ${f.min}`
      else if (f.max !== undefined && n > f.max) errors[f.key] = `Must be ≤ ${f.max}`
      continue
    }
    if (f.type === 'json') {
      try {
        JSON.parse(s)
      } catch {
        errors[f.key] = 'Must be valid JSON'
      }
      continue
    }
    if (f.pattern) {
      let re: RegExp | null = null
      try {
        re = new RegExp(`^(?:${f.pattern})$`)
      } catch {
        re = null // invalid pattern in config — don't block the user
      }
      if (re && !re.test(s)) errors[f.key] = `Must match ${f.pattern}`
    }
  }
  return errors
}

/** Initial form state — live spec values (edit) over per-field defaults. */
function initialFieldValues(
  fields: XrFormField[],
  spec?: Record<string, unknown>,
): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {}
  for (const f of fields) {
    const existing = spec ? getPath(spec, f.key) : undefined
    if (f.type === 'boolean') {
      out[f.key] =
        typeof existing === 'boolean'
          ? existing
          : typeof f.default === 'boolean'
            ? f.default
            : false
      continue
    }
    if (f.type === 'json') {
      if (existing !== undefined && existing !== null) {
        out[f.key] = typeof existing === 'string' ? existing : JSON.stringify(existing, null, 2)
      } else {
        out[f.key] = typeof f.default === 'string' ? f.default : ''
      }
      continue
    }
    const v =
      existing !== undefined && existing !== null && typeof existing !== 'object'
        ? existing
        : f.default
    out[f.key] = v === undefined || v === null ? '' : String(v)
  }
  return out
}

/**
 * Parse the raw-spec fallback editor. Accepts a JSON object, or minimal
 * `key: value` lines with two-space indentation for nesting (a hand-rolled
 * subset — no YAML dependency, no lists). Scalars are auto-typed
 * (true/false/null/numbers/quoted strings).
 */
function parseSpecText(
  text: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const trimmed = text.trim()
  if (!trimmed) return { ok: true, value: {} }
  if (trimmed.startsWith('{')) {
    try {
      const v = JSON.parse(trimmed) as unknown
      if (v === null || typeof v !== 'object' || Array.isArray(v)) {
        return { ok: false, error: 'Spec must be a JSON object' }
      }
      return { ok: true, value: v as Record<string, unknown> }
    } catch (e) {
      return { ok: false, error: `Invalid JSON: ${e instanceof Error ? e.message : String(e)}` }
    }
  }
  const root: Record<string, unknown> = {}
  const stack: Array<{ indent: number; obj: Record<string, unknown> }> = [{ indent: -1, obj: root }]
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.trim() || line.trim().startsWith('#')) continue
    if (/^\s*\t/.test(line)) return { ok: false, error: `Line ${i + 1}: use spaces, not tabs` }
    if (/^\s*-/.test(line)) {
      return { ok: false, error: `Line ${i + 1}: lists aren't supported here — use JSON instead` }
    }
    const indent = line.length - line.trimStart().length
    const body = line.trim()
    const colon = body.indexOf(':')
    if (colon <= 0) return { ok: false, error: `Line ${i + 1}: expected "key: value"` }
    const key = body.slice(0, colon).trim()
    const rest = body.slice(colon + 1).trim()
    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop()
    const parent = stack[stack.length - 1].obj
    if (!rest) {
      const child: Record<string, unknown> = {}
      setPath(parent, key, child)
      stack.push({ indent, obj: child })
    } else {
      setPath(parent, key, coerceScalar(rest))
    }
  }
  return { ok: true, value: root }
}

function coerceScalar(raw: string): unknown {
  if (
    (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) ||
    (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2)
  ) {
    return raw.slice(1, -1)
  }
  if (raw === 'true') return true
  if (raw === 'false') return false
  if (raw === 'null') return null
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw)
  return raw
}

/* ───── base64 (Secret values) ───── */

function b64Decode(value: string): { ok: boolean; text: string } {
  try {
    const bin = atob(value)
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0))
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    // Control characters (except tab/newline/CR) mean binary content.
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) return { ok: false, text: value }
    return { ok: true, text }
  } catch {
    return { ok: false, text: value }
  }
}

/* ───── list ───── */

export function XrList({
  config,
  namespace,
  embedded = false,
}: {
  config: XrKindConfig
  namespace?: string
  /** Shown inside a dialog, not as a page: its actions stay in its own toolbar. */
  embedded?: boolean
}) {
  const q = useGeneric(config.gvr, config.gvr.namespaced ? namespace : undefined)
  const qc = useQueryClient()
  const [selected, setSelected] = useState<XR | null>(null)
  const [provisioning, setProvisioning] = useState(false)
  // Provisioning is a server-side apply of a NEW object, which the apiserver
  // authorizes as `create` in the target namespace (all namespaces when the
  // list is not narrowed to one).
  const provisionAccess = useAccessReview(
    canResource(config.gvr, 'create', { namespace: config.gvr.namespaced ? namespace : undefined }),
  )
  const canProvision = provisionAccess.allowed
  const toast = useToast()
  const [search, setSearch] = useState('')
  const [health, setHealth] = useState<StateFilter>('all')
  const [nsFilter, setNsFilter] = useState('')
  const [compFilter, setCompFilter] = useState('')
  const [teamFilter, setTeamFilter] = useState('')
  const [groupBy, setGroupBy] = useState<GroupKey>('none')
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [cloneFrom, setCloneFrom] = useState<XR | null>(null)
  const [pendingDelete, setPendingDelete] = useState<XR | null>(null)
  const { cluster } = useActiveCluster()
  const now = Date.now()

  // Honour a "create" intent handed off by the catalog dashboard — open the
  // provisioning wizard once, on mount, only for the matching kind and only
  // when the user may actually provision.
  useEffect(() => {
    // Wait for the access answer — consuming the intent while it loads would
    // drop it before the user could be shown the wizard.
    if (provisionAccess.loading) return
    let intent: string | null = null
    try {
      intent = sessionStorage.getItem(AUTO_CREATE_KEY)
    } catch {
      return // storage unavailable — the deep-link to the list still works
    }
    if (intent !== config.gvr.resource) return
    // Consume the one-shot intent regardless of permission so it can't linger.
    try {
      sessionStorage.removeItem(AUTO_CREATE_KEY)
    } catch {
      /* ignore — best-effort cleanup */
    }
    if (canProvision) setProvisioning(true)
  }, [canProvision, provisionAccess.loading, config.gvr.resource])

  const is404 = q.isError && (q.error as { status?: number })?.status === 404

  const invalidate = () => {
    qc.invalidateQueries({
      queryKey: ['k8s', 'generic', config.gvr.group, config.gvr.version, config.gvr.resource],
    })
    qc.invalidateQueries({ queryKey: ['platform', 'xr'] })
  }

  if (is404) {
    return (
      <EmptyState
        title={`${config.plural} not installed`}
        description={
          <>
            <code className="font-mono">{config.gvr.group}/{config.gvr.version}/{config.gvr.resource}</code>{' '}
            is not registered on this cluster. Install the Adhar Platform Crossplane stack to
            provision {config.plural.toLowerCase()}.
            {config.docsHref ? (
              <>
                {' '}
                <a
                  className="text-brand-700 underline hover:text-brand-800 dark:text-brand-300 dark:hover:text-brand-200"
                  target="_blank"
                  rel="noreferrer"
                  href={config.docsHref}
                >
                  Upstream docs ↗
                </a>
              </>
            ) : null}
          </>
        }
      />
    )
  }

  if (q.isError) {
    return (
      <EmptyState
        title={`Couldn't list ${config.plural.toLowerCase()}`}
        description={(q.error as Error).message}
      />
    )
  }

  const rows = (q.data ?? []) as unknown as XR[]

  const keyOf = (r: XR) => r.metadata.uid ?? `${r.metadata.namespace ?? '-'}/${r.metadata.name}`
  // What "select all" means: every row the filters currently show.
  const shownAll = filterXrs(rows, {
    search,
    namespace: nsFilter || undefined,
    composition: compFilter || undefined,
    team: teamFilter || undefined,
    states: new Set(STATE_FILTER_STATES[health]),
  }, now)
  const togglePick = (r: XR) =>
    setPicked((cur) => {
      const next = new Set(cur)
      const k = keyOf(r)
      if (next.has(k)) next.delete(k)
      else next.add(k)
      return next
    })

  const columns: Column<XR>[] = [
    {
      key: 'select',
      header: (
        <input
          type="checkbox"
          aria-label="Select all shown"
          checked={shownAll.length > 0 && shownAll.every((r) => picked.has(keyOf(r)))}
          onChange={(e) => setPicked(e.target.checked ? new Set(shownAll.map(keyOf)) : new Set())}
        />
      ),
      width: 36,
      sortable: false,
      cell: (r) => (
        <span onClick={(e) => e.stopPropagation()}>
          <input type="checkbox" aria-label={`Select ${r.metadata.name}`} checked={picked.has(keyOf(r))} onChange={() => togglePick(r)} />
        </span>
      ),
    },
    {
      key: 'name',
      header: 'Name',
      value: (r) => r.metadata.name,
      cell: (r) => (
        <div className="min-w-[11rem]">
          <div className="flex items-center gap-1.5 break-words font-medium text-content">
            {r.metadata.name}
            {isProtected(r) ? <span title="Deletion protection is on" aria-label="Protected" className="text-[11px] text-content-subtle">🔒</span> : null}
          </div>
          {r.metadata.namespace ? (
            <div className="text-xs text-content-muted">{r.metadata.namespace}</div>
          ) : (
            <div className="text-xs text-content-subtle">cluster-scoped</div>
          )}
        </div>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      value: (r) => xrState(r, now),
      cell: (r) => {
        const st = xrState(r, now)
        const c = findCondition(r, st === 'failing' ? 'Synced' : 'Ready')
        return (
          <span title={c?.message ?? c?.reason ?? ''}>
            <StatusBadge kind={STATE_META[st].kind} pulse={st === 'progressing'}>{STATE_META[st].label}</StatusBadge>
          </span>
        )
      },
    },
    {
      key: 'synced',
      header: 'Synced',
      cell: (r) => conditionBadge(r, 'Synced'),
    },
    {
      key: 'composition',
      header: 'Composition',
      value: (r) => compositionOf(r),
      cell: (r) => {
        // compositionOf reads the Crossplane v2 `spec.crossplane` location
        // first; reading `spec.compositionRef` alone showed "—" for every v2 XR.
        const name = compositionOf(r)
        if (!name) return <span className="text-content-subtle">—</span>
        const isSelector = name.includes('=')
        return (
          <code className="block max-w-[16rem] truncate text-xs text-content-muted" title={name}>
            {isSelector ? `selector · ${name}` : name}
          </code>
        )
      },
    },
    {
      key: 'owner',
      header: 'Owner',
      value: (r) => ownership(r).team ?? ownership(r).owner ?? '',
      cell: (r) => {
        const o = ownership(r)
        if (!o.team && !o.owner) return <span className="text-content-subtle">—</span>
        return (
          <div className="min-w-0 text-xs">
            {o.team ? <div className="truncate text-content">{o.team}</div> : null}
            {o.owner ? <div className="truncate text-content-muted">{o.owner}</div> : null}
            {o.environment ? <div className="truncate text-content-subtle">{o.environment}</div> : null}
          </div>
        )
      },
    },
    ...(config.extraColumns ?? []),
    {
      key: 'secret',
      header: 'Connection secret',
      cell: (r) => {
        const ref = r.spec?.writeConnectionSecretToRef as { name?: string; namespace?: string } | undefined
        return ref?.name ? (
          <code className="text-xs text-content-muted" title={ref.namespace ? `${ref.namespace}/${ref.name}` : ref.name}>
            {ref.name}
          </code>
        ) : (
          <span className="text-content-subtle">—</span>
        )
      },
    },
    {
      key: 'since',
      header: 'Ready since',
      cell: (r) => {
        const c = findCondition(r, 'Ready')
        return c?.status === 'True' && c.lastTransitionTime ? (
          <span className="text-xs text-content-muted" title={c.lastTransitionTime}>
            {age(c.lastTransitionTime)}
          </span>
        ) : (
          <span className="text-content-subtle">—</span>
        )
      },
    },
    { key: 'age', header: 'Age', cell: (r) => age(r.metadata.creationTimestamp) },
    {
      key: 'actions',
      header: '',
      align: 'right',
      cell: (r) => (
        <div className="flex items-center justify-end gap-1" onClick={(e) => e.stopPropagation()}>
          <RowBtn title="Open details" onClick={() => setSelected(r)}>
            Details
          </RowBtn>
          <RowBtn
            title="Copy name"
            onClick={() => {
              navigator.clipboard?.writeText(r.metadata.name).then(
                () => toast.success('Name copied', { description: r.metadata.name }),
                () => toast.error('Could not copy'),
              )
            }}
          >
            Copy
          </RowBtn>
          <XrRowMutations
            gvr={config.gvr}
            xr={r}
            singular={config.singular}
            onClone={() => setCloneFrom(r)}
            onDelete={() => setPendingDelete(r)}
          />
        </div>
      ),
    },
  ]

  // Management toolbar: the counts double as filters; search, namespace,
  // composition and team narrow further; grouping and bulk actions act on
  // what is shown.
  const states = rows.map((r) => xrState(r, now))
  const counts = {
    total: rows.length,
    ready: states.filter((x) => x === 'ready').length,
    progressing: states.filter((x) => x === 'progressing').length,
    attention: states.filter((x) => x === 'stuck' || x === 'failing').length,
    paused: states.filter((x) => x === 'paused').length,
    deleting: states.filter((x) => x === 'deleting').length,
  }
  const attention = attentionItems(rows, now) as unknown as Array<ReturnType<typeof attentionItems>[number] & { xr: XR }>
  const shown = shownAll
  const groups = groupXrs(shown, groupBy, now)
  const pickedRows = rows.filter((r) => picked.has(keyOf(r)))
  const namespaces = facet(rows, (r) => r.metadata.namespace)
  const compositions = facet(rows, compositionOf)
  const teams = facet(rows, (r) => ownership(r).team)
  const takenNames = new Set(rows.map((r) => r.metadata.name))

  const confirmDelete = async () => {
    const r = pendingDelete
    if (!r) return
    setPendingDelete(null)
    try {
      await kube.delete(config.gvr, r.metadata.namespace, r.metadata.name, { cluster: clusterParam(cluster) })
      toast.success(`Deleting ${r.metadata.name}`, {
        description: `Crossplane is tearing down the ${config.singular.toLowerCase()} and everything it composed.`,
      })
      invalidate()
    } catch (e) {
      toast.error(`Could not delete ${r.metadata.name}`, { description: e instanceof Error ? e.message : String(e) })
    }
  }

  // The page's actions: top right of the page header, or — embedded in a
  // dialog — at the end of the list's own toolbar.
  const listActions = (size?: 'sm') => (
    <>
      <RefreshButton size={size} onClick={() => q.refetch()} busy={q.isFetching} disabled={q.isFetching} />
      {canProvision ? (
        <Button size={size} variant="primary" onClick={() => setProvisioning(true)}>
          Provision {config.singular}
        </Button>
      ) : null}
    </>
  )

  return (
    <>
      <div className="mb-3 grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6">
        <CountTile label={`All ${config.plural.toLowerCase()}`} value={counts.total} active={health === 'all'} onClick={() => setHealth('all')} />
        <CountTile label="Ready" value={counts.ready} tone="healthy" active={health === 'ready'} onClick={() => setHealth(health === 'ready' ? 'all' : 'ready')} />
        <CountTile label="Provisioning" value={counts.progressing} tone={counts.progressing ? 'progressing' : undefined} active={health === 'progressing'} onClick={() => setHealth(health === 'progressing' ? 'all' : 'progressing')} />
        <CountTile label="Needs attention" value={counts.attention} tone={counts.attention ? 'degraded' : undefined} active={health === 'attention'} onClick={() => setHealth(health === 'attention' ? 'all' : 'attention')} />
        <CountTile label="Paused" value={counts.paused} tone={counts.paused ? 'paused' : undefined} active={health === 'paused'} onClick={() => setHealth(health === 'paused' ? 'all' : 'paused')} />
        <CountTile label="Deleting" value={counts.deleting} tone={counts.deleting ? 'paused' : undefined} active={health === 'deleting'} onClick={() => setHealth(health === 'deleting' ? 'all' : 'deleting')} />
      </div>
      <AttentionPanel items={attention} plural={config.plural} onOpen={(x) => setSelected(x as XR)} />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={`Search ${config.plural.toLowerCase()} by name, namespace, team, composition or label…`}
          aria-label={`Search ${config.plural.toLowerCase()}`}
          className="h-9 min-w-[220px] flex-1 rounded-lg border border-edge-default bg-surface-raised px-3 text-[13px] text-content placeholder:text-content-subtle focus:border-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500/30"
        />
        <FilterSelect label="Namespace" value={nsFilter} options={namespaces} onChange={setNsFilter} />
        <FilterSelect label="Team" value={teamFilter} options={teams} onChange={setTeamFilter} />
        <FilterSelect label="Composition" value={compFilter} options={compositions} onChange={setCompFilter} />
        <GroupSelect value={groupBy} onChange={setGroupBy} />
        <span className="text-[11px] tabular-nums text-content-subtle">
          {shown.length === rows.length ? `${rows.length}` : `${shown.length} of ${rows.length}`}{' '}
          {rows.length === 1 ? 'item' : 'items'}
        </span>
        {embedded ? <div className="ml-auto flex items-center gap-2">{listActions('sm')}</div> : <PageActions>{listActions()}</PageActions>}
      </div>
      <BulkBar
        gvr={config.gvr}
        singular={config.singular}
        plural={config.plural}
        selected={pickedRows}
        cluster={clusterParam(cluster)}
        onClear={() => setPicked(new Set())}
        onDone={invalidate}
      />
      {groups.map((g) => (
        <section key={g.key || '__all'} className={groupBy === 'none' ? '' : 'mb-4'}>
          {groupBy !== 'none' ? (
            <div className="mb-1.5 flex items-center gap-2 px-1">
              {groupBy === 'state' ? (
                <StatusBadge kind={STATE_META[g.key as XrState]?.kind ?? 'unknown'}>{STATE_META[g.key as XrState]?.label ?? g.key}</StatusBadge>
              ) : (
                <span className="font-mono text-[12px] font-semibold text-content">{g.key}</span>
              )}
              <span className="text-[11px] text-content-subtle">{g.rows.length}</span>
            </div>
          ) : null}
          <DataTable
            tableId={`platform.xr.${config.gvr.resource}`}
            features={{ columns: true, density: true }}
            loading={q.isLoading}
            columns={columns}
            rows={g.rows as XR[]}
            rowKey={keyOf}
            onRowClick={(r) => setSelected(r)}
            empty={
              rows.length ? (
                <EmptyState
                  title="Nothing matches"
                  description="Clear the search or filters, or pick another status, to see the rest."
                />
              ) : (
              <EmptyState
                title={`No ${config.plural.toLowerCase()} yet`}
                description={
                  canProvision
                    ? `Provision your first ${config.singular} with the button above — Crossplane reconciles the claim into real infrastructure.`
                    : `Claim a ${config.singular} via GitOps to populate this list, or ask a platform admin for access to provision one here.`
                }
              />
              )
            }
          />
        </section>
      ))}
      {cloneFrom ? (
        <ClaimFormModal
          config={config}
          mode="create"
          initial={cloneManifest(cloneFrom, cloneName(cloneFrom.metadata.name, takenNames))}
          defaultNamespace={cloneFrom.metadata.namespace ?? namespace}
          onClose={() => {
            invalidate()
            setCloneFrom(null)
          }}
          onApplied={(applied) => {
            invalidate()
            setCloneFrom(null)
            setSelected(applied)
          }}
        />
      ) : null}
      {pendingDelete ? (
        <ConfirmDelete
          what={`${config.singular.toLowerCase()} ${pendingDelete.metadata.name}`}
          onCancel={() => setPendingDelete(null)}
          onConfirm={confirmDelete}
        />
      ) : null}
      {provisioning ? (
        <ClaimFormModal
          config={config}
          mode="create"
          defaultNamespace={namespace}
          // Closing can now happen AFTER an apply — the dialog stays open to
          // report the reconcile — so the list has to refresh on this path too,
          // or a claim that was just created is missing from it.
          onClose={() => {
            invalidate()
            setProvisioning(false)
          }}
          onApplied={(applied) => {
            invalidate()
            setProvisioning(false)
            setSelected(applied)
          }}
        />
      ) : null}
      {selected ? (
        <XrDrawer
          config={config}
          xr={selected}
          onClose={() => setSelected(null)}
          onMutated={invalidate}
          onClone={(x) => {
            setSelected(null)
            setCloneFrom(x)
          }}
        />
      ) : null}
    </>
  )
}

/* ───── provision / edit modal ───── */

export function ClaimFormModal({
  config,
  mode,
  initial,
  defaultNamespace,
  onClose,
  onApplied,
}: {
  config: XrKindConfig
  mode: 'create' | 'edit'
  /** Live object being edited — required when mode is 'edit'. */
  initial?: XR
  defaultNamespace?: string
  onClose(): void
  onApplied(applied: XR): void
}) {
  const { cluster } = useActiveCluster()
  const cp = clusterParam(cluster)
  const fields = config.formFields
  const namespaced = config.gvr.namespaced !== false
  const namespacesQ = useNamespaces()

  // User inputs live under spec.parameters for parameters-style XRDs, else
  // directly under spec — read the live values from the right sub-object on edit.
  const existingValueSource = config.parametersMode
    ? (initial?.spec?.parameters as Record<string, unknown> | undefined)
    : initial?.spec

  const kind = initial?.kind ?? claimKind(config)
  /*
   * ONE name (claim-form-model.ts). When the kind's inputs carry their own
   * `name`, that input is the name you type and `metadata.name` is derived
   * from it — `<organisation>-<name>` for a Team — unless overridden. Before,
   * the form showed both as "Name *", and filling the first left the required
   * second one empty.
   */
  const nameField = linkedNameField(fields)
  const [values, setValues] = useState<Record<string, string | boolean>>(() => {
    const v = fields ? initialFieldValues(fields, existingValueSource) : {}
    // A clone gets a new object name; its input name follows it, so the copy
    // is not a second object claiming the original's team, project or repo.
    if (nameField && mode === 'create' && initial?.metadata.name) {
      const org = typeof v.organisation === 'string' ? v.organisation : ''
      v.name = kind === 'Team' && org && initial.metadata.name.startsWith(`${org}-`)
        ? initial.metadata.name.slice(org.length + 1)
        : initial.metadata.name
    }
    return v
  })
  const [name, setName] = useState(initial?.metadata.name ?? '')
  /** An explicit `metadata.name` while a linked name drives it; null derives. */
  const [nameOverride, setNameOverride] = useState<string | null>(null)
  const effectiveName = mode === 'edit'
    ? initial?.metadata.name ?? name
    : nameField
    ? nameOverride ?? objectNameFor(kind, values)
    : name

  // The namespace: fixed for tenancy kinds, else where you are working —
  // never `default` while a better answer is known (claim-form-model.ts).
  const { namespace: activeNamespace } = useActiveNamespace()
  const teamProjects = useTeamProjects()
  const nsHint = defaultNamespaceFor(kind, {
    listNamespace: defaultNamespace,
    activeNamespace,
    // A project's control-plane name is also its home namespace.
    projectNamespaces: teamProjects.projects.map((p) => p.xrName ?? p.slug).filter(Boolean),
  })
  const [ns, setNs] = useState(initial?.metadata.namespace ?? nsHint)
  const [nsTouched, setNsTouched] = useState(Boolean(initial?.metadata.namespace))
  useEffect(() => {
    // The hints arrive after the first render (the team's projects are
    // fetched); follow them until the person picks a namespace themselves.
    if (!nsTouched && mode === 'create' && ns !== nsHint) setNs(nsHint)
  }, [nsHint, nsTouched, mode, ns])
  /** What the YAML carried that the form has no input for; merged back on build. */
  const [extras, setExtras] = useState<FormExtras>({})
  /** metadata.labels as `key=value` lines — the form's own input for them. */
  const [labelsText, setLabelsText] = useState('')
  // Platform-only kinds have exactly one legal namespace; the field shows it fixed.
  const tenancyNs = PLATFORM_NAMESPACE_KINDS.has(kind)

  // Composition variant picker — discovered live from the cluster's Compositions.
  const variantsQ = useVariantsForKind(claimKind(config))
  const showVariants = config.supportsCompositionSelector === true
  const existingMatch = (initial?.spec?.compositionSelector as
    | { matchLabels?: Record<string, string> }
    | undefined)?.matchLabels
  const [variantName, setVariantName] = useState<string>('')

  // Once variants load, default the selection: keep an existing match on edit,
  // else prefer provider=local (variants are already sorted local-first).
  useEffect(() => {
    if (!showVariants || variantName || variantsQ.variants.length === 0) return
    if (existingMatch) {
      const found = variantsQ.variants.find((v) =>
        Object.entries(v.labels).every(([k, val]) => existingMatch[k] === val),
      )
      if (found) {
        setVariantName(found.name)
        return
      }
    }
    setVariantName(variantsQ.variants[0].name)
  }, [showVariants, variantName, variantsQ.variants, existingMatch])
  const [specText, setSpecText] = useState(() =>
    initial?.spec ? JSON.stringify(initial.spec, null, 2) : '{\n\n}',
  )
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const [formError, setFormError] = useState<string | null>(null)
  const [pane, setPane] = useState<'form' | 'yaml'>('form')
  /**
   * The hand-edited YAML, or null while the form drives.
   *
   * Every edit that parses is read back into the form (`syncFromYaml`), and
   * what the form has no field for is carried in `extras`, so both panes are
   * one document. The text is kept as typed while you are on the YAML pane —
   * re-rendering it from the form mid-keystroke would move the cursor and
   * reformat what you wrote — and dropped once you go back to a form that
   * already holds it. An edit that does not parse stays until it does, or is
   * discarded.
   */
  const [yamlDraft, setYamlDraft] = useState<string | null>(null)
  const [dryBusy, setDryBusy] = useState(false)
  const [dryNote, setDryNote] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  const [copied, setCopied] = useState(false)

  /**
   * The object the apiserver accepted, while this dialog watches it settle.
   *
   * Apply used to hand straight back to the list, which closed the dialog and
   * opened the drawer on the apiserver's immediate response — an object whose
   * `status` is empty, because Crossplane has not reconciled it yet. The one
   * moment the person most wants an answer ("did that work?") showed a blank
   * status and read as nothing having happened. The dialog now stays and
   * reports the reconcile.
   */
  const [applied, setApplied] = useState<XR | null>(null)

  // Apply is a server-side apply: a new object is authorized as `create` in
  // the chosen namespace, an existing one as `patch` on that object. The
  // primary button is hidden until the answer is a yes; a definite no says so.
  const applyAccess = useAccessReview(
    mode === 'create'
      ? canResource(config.gvr, 'create', { namespace: namespaced ? ns.trim() || undefined : undefined })
      : canResource(config.gvr, 'patch', { namespace: initial?.metadata.namespace, name: initial?.metadata.name }),
  )
  const canApply = applyAccess.allowed
  const applyDenied = !applyAccess.loading && applyAccess.results.some((r) => r === false)

  const applyMut = useMutation({
    // Server-side apply through the per-user gateway; the gateway stamps
    // fieldManager=adhar-console on the SSA patch. Never simulated.
    mutationFn: (manifest: XR) =>
      kube.apply<XR>(manifest as unknown as Parameters<typeof kube.apply>[0], { cluster: cp }),
    onSuccess: (a) => setApplied(a),
  })

  /*
   * Watch it reconcile. The query key matches the drawer's, so opening the
   * details after this does not refetch what is already in hand — and polling
   * stops as soon as the dialog is gone.
   */
  const appliedKey = applied
    ? ['platform', 'xr', config.gvr.group, config.gvr.version, config.gvr.resource, applied.metadata.namespace ?? '-', applied.metadata.name]
    : ['platform', 'xr', 'idle']
  const applyWatchInterval = useLiveRefetch(
    applied
      ? watchOf(config.gvr, { namespace: applied.metadata.namespace, fieldSelector: `metadata.name=${applied.metadata.name}`, cluster: cp })
      : null,
    [appliedKey],
    POLL_FLOOR_MS,
    applied !== null,
  )
  const watch = useQuery({
    queryKey: applied
      ? [
          'platform',
          'xr',
          config.gvr.group,
          config.gvr.version,
          config.gvr.resource,
          applied.metadata.namespace ?? '-',
          applied.metadata.name,
        ]
      : ['platform', 'xr', 'idle'],
    queryFn: () =>
      client.getGeneric(
        cp,
        config.gvr,
        applied!.metadata.namespace,
        applied!.metadata.name,
      ),
    enabled: applied !== null,
    // Pushed by a watch on just this object (same params as the drawer's).
    refetchInterval: applyWatchInterval,
    initialData: applied ? (applied as unknown as k8s.Generic) : undefined,
    retry: false,
  })
  const live = ((watch.data as unknown) ?? applied) as XR | null

  const dialogRef = useRef<HTMLDivElement>(null)
  useOverlayDismiss(true, () => {
    if (!applyMut.isPending) onClose()
  }, { focusRef: dialogRef })

  const grouped = useMemo(() => {
    if (!fields) return []
    const map = new Map<string, XrFormField[]>()
    for (const f of fields) {
      // The linked name is shown once, with the metadata.
      if (f === nameField) continue
      const g = f.group ?? ''
      const arr = map.get(g)
      if (arr) arr.push(f)
      else map.set(g, [f])
    }
    return Array.from(map.entries()).map(([label, groupFields]) => ({ label, fields: groupFields }))
  }, [fields, nameField])

  /**
   * The manifest the dialog would apply, and what is wrong with it.
   *
   * One builder, used by Apply, by Dry run and by the YAML pane — so the YAML
   * on screen is the bytes that get sent rather than a second rendering of
   * the same intent that can drift from it.
   */
  const buildManifest = (): { manifest: XR | null; errors: Record<string, string>; specError?: string } => {
    // ── on the YAML pane the edited document wins: it is what is on screen.
    // (Back on the form, an edit that never parsed is not what is shown, so
    // the form — its last valid reading — builds.)
    if (yamlDraft !== null && pane === 'yaml') return manifestFromYaml(yamlDraft)

    // ── metadata validation ──
    const errors: Record<string, string> = {}
    const trimmedName = effectiveName.trim()
    // With a linked name, the name input reports "Required" itself.
    if (!trimmedName) {
      if (!nameField || nameOverride !== null) errors.__name = 'Required'
    }
    else if (trimmedName.length > 253 || !DNS_SUBDOMAIN.test(trimmedName)) {
      errors.__name = 'Lowercase alphanumerics, "-" and "." only (RFC 1123)'
    }
    const trimmedNs = ns.trim()
    if (namespaced) {
      if (!trimmedNs) errors.__namespace = 'Required'
      else if (trimmedNs.length > 63 || !DNS_SUBDOMAIN.test(trimmedNs)) {
        errors.__namespace = 'Must be a valid namespace name'
      } else {
        const wrong = platformNamespaceProblem(kind, trimmedNs)
        if (wrong) errors.__namespace = wrong
      }
    }
    // ── variant / compositionSelector ──
    let matchLabels: Record<string, string> | undefined
    if (showVariants) {
      const chosen = variantsQ.variants.find((v) => v.name === variantName)
      if (chosen) matchLabels = chosen.labels
      else if (config.compositionSelectorRequired) {
        errors.__variant = variantsQ.variants.length
          ? 'Select a variant'
          : 'No Compositions are installed for this kind'
      }
    }
    // ── spec ──
    let spec: Record<string, unknown>
    if (fields) {
      Object.assign(errors, validateFieldValues(fields, values))
      const built = buildSpecFromValues(fields, values)
      spec = mergeUnder(assembleSpec(config, built, matchLabels, initial?.spec), extras.spec)
    } else {
      const parsed = parseSpecText(specText)
      if (!parsed.ok) return { manifest: null, errors, specError: parsed.error }
      spec = parsed.value
    }

    const manifest: XR = {
      apiVersion: initial?.apiVersion ?? claimApiVersion(config.gvr),
      kind: initial?.kind ?? claimKind(config),
      metadata: {
        // Annotations… that a YAML edit added and the form cannot show.
        ...(extras.metadata ?? {}),
        ...(Object.keys(textToLabels(labelsText)).length ? { labels: textToLabels(labelsText) } : {}),
        // The preview is live, so it renders whatever has been typed so far —
        // including nothing. A placeholder keeps the YAML readable without
        // pretending the field is filled; Apply still refuses it.
        name: trimmedName || '<name>',
        ...(namespaced ? { namespace: trimmedNs || '<namespace>' } : {}),
      },
      spec,
    }
    return { manifest, errors }
  }

  /**
   * Read the edited document back into a manifest.
   *
   * Everything here is a refusal rather than a repair. A dialog that quietly
   * fixed a malformed manifest would apply something nobody wrote, and the
   * subject is infrastructure: `yaml-view.tsx` put it as "a wrong database,
   * not a wrong pixel". So each check that fails stops the apply and says
   * what is wrong, and the server-side dry run still has the last word.
   */
  const manifestFromYaml = (
    text: string,
  ): { manifest: XR | null; errors: Record<string, string>; specError?: string } => {
    const read = tryParseYaml(text)
    if (!read.ok) return { manifest: null, errors: {}, specError: read.error }
    const doc = read.value
    if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
      return { manifest: null, errors: {}, specError: 'The document is not a Kubernetes manifest' }
    }
    const obj = doc as Record<string, unknown>
    const meta = (obj.metadata ?? {}) as Record<string, unknown>
    const missing: string[] = []
    if (typeof obj.apiVersion !== 'string' || !obj.apiVersion) missing.push('apiVersion')
    if (typeof obj.kind !== 'string' || !obj.kind) missing.push('kind')
    if (typeof meta.name !== 'string' || !meta.name) missing.push('metadata.name')
    if (missing.length) {
      return { manifest: null, errors: {}, specError: `Missing ${missing.join(', ')}` }
    }
    // The placeholders the preview renders for an unfilled form are readable,
    // but they are not names. Applying one would create `<name>`.
    for (const [k, v] of Object.entries(meta)) {
      if (typeof v === 'string' && /^<.*>$/.test(v)) {
        return { manifest: null, errors: {}, specError: `metadata.${k} is still the placeholder ${v}` }
      }
    }
    const nm = meta.name as string
    if (nm.length > 253 || !DNS_SUBDOMAIN.test(nm)) {
      return { manifest: null, errors: {}, specError: `metadata.name "${nm}" is not a valid Kubernetes name` }
    }
    if (namespaced && typeof meta.namespace === 'string' && meta.namespace &&
        (meta.namespace.length > 63 || !DNS_SUBDOMAIN.test(meta.namespace))) {
      return { manifest: null, errors: {}, specError: `metadata.namespace "${meta.namespace}" is not a valid namespace name` }
    }
    {
      const wrong = namespaced ? platformNamespaceProblem(String(obj.kind ?? ''), typeof meta.namespace === 'string' ? meta.namespace : undefined) : null
      if (wrong) return { manifest: null, errors: {}, specError: wrong }
    }
    /*
     * The dialog is scoped to ONE kind. Letting an edited document change its
     * own kind would turn "Provision a Database" into a button that creates
     * anything the apiserver accepts, from a dialog whose title still says
     * Database — and on edit, into a way to replace a live object with a
     * different kind under the same name.
     */
    const wantKind = initial?.kind ?? claimKind(config)
    if (obj.kind !== wantKind) {
      return { manifest: null, errors: {}, specError: `This dialog provisions ${wantKind}; the document says ${String(obj.kind)}` }
    }
    if (mode === 'edit' && initial && nm !== initial.metadata.name) {
      return { manifest: null, errors: {}, specError: `Renaming is not possible — this edits ${initial.metadata.name}` }
    }
    return { manifest: obj as unknown as XR, errors: {} }
  }

  /**
   * Read an edited document back into the form, so the two panes stay one
   * document (claim-form-model.ts). What the form has no input for is kept in
   * `extras` and merged back when it builds. False when it does not parse or
   * is not a manifest this dialog may apply — the form keeps its last reading.
   */
  const syncFromYaml = (text: string): boolean => {
    const { manifest } = manifestFromYaml(text)
    if (!manifest) return false
    const doc = manifest as unknown as { metadata?: Record<string, unknown>; spec?: Record<string, unknown> }
    if (!fields) {
      setLabelsText(labelsToText(doc.metadata?.labels))
      setName(String(doc.metadata?.name ?? ''))
      if (namespaced && typeof doc.metadata?.namespace === 'string' && doc.metadata.namespace) {
        setNs(doc.metadata.namespace)
        setNsTouched(true)
      }
      setSpecText(JSON.stringify(doc.spec ?? {}, null, 2))
      return true
    }
    const r = formFromManifest(kind, fields, Boolean(config.parametersMode), doc)
    setValues(r.values)
    if (nameField) setNameOverride(r.nameOverridden ? r.name : null)
    else setName(r.name)
    if (namespaced && r.namespace) {
      setNs(r.namespace)
      setNsTouched(true)
    }
    // Labels have an input of their own; the rest of metadata is carried.
    const { labels, ...otherMeta } = r.extras.metadata ?? {}
    setLabelsText(labelsToText(labels))
    let carried: FormExtras = { ...(Object.keys(otherMeta).length ? { metadata: otherMeta } : {}), ...(r.extras.spec ? { spec: r.extras.spec } : {}) }
    if (r.matchLabels) {
      const v = showVariants
        ? variantsQ.variants.find((x) => Object.entries(x.labels).every(([k, val]) => r.matchLabels![k] === val))
        : undefined
      if (v) setVariantName(v.name)
      // A selector the picker cannot show is carried, not dropped.
      else carried = { ...carried, spec: { ...(carried.spec ?? {}), compositionSelector: { matchLabels: r.matchLabels } } }
    }
    setExtras(carried)
    return true
  }

  const switchPane = (id: 'form' | 'yaml') => {
    // A valid edit is already in the form; the form now builds it.
    if (id === 'form' && yamlDraft !== null && syncFromYaml(yamlDraft)) setYamlDraft(null)
    setPane(id)
  }

  /**
   * Field errors render against the inputs, which live on the Form pane — and
   * that pane is hidden while the YAML is showing. Pressing Provision or Dry
   * run there with something missing therefore did nothing at all, visibly:
   * the errors were set onto a pane nobody could see. Anything that fails
   * validation sends you back to the pane that can explain why.
   */
  const reportInvalid = (errors: Record<string, string>, specError?: string) => {
    setFieldErrors(errors)
    if (specError) setFormError(specError)
    if (specError || Object.keys(errors).length) {
      // Send the reader to the pane that can explain the problem. While the
      // YAML drives, that IS the YAML pane — bouncing to a form whose fields
      // no longer build this manifest would point at the wrong thing, which
      // is the same bug this function was written to fix, mirrored.
      if (yamlDraft === null) setPane('form')
      return true
    }
    return false
  }

  const submit = () => {
    if (!canApply) return
    setFormError(null)
    setDryNote(null)
    const { manifest, errors, specError } = buildManifest()
    if (reportInvalid(errors, specError) || !manifest) return
    applyMut.mutate(manifest)
  }

  /** Validate against the real apiserver without creating anything. */
  const dryRun = async () => {
    setFormError(null)
    setDryNote(null)
    const { manifest, errors, specError } = buildManifest()
    if (reportInvalid(errors, specError) || !manifest) return
    setDryBusy(true)
    try {
      await kube.apply(manifest as unknown as Parameters<typeof kube.apply>[0], {
        cluster: cp,
        dryRun: true,
      })
      setDryNote({ tone: 'ok', text: 'The apiserver accepted this manifest. Nothing was created.' })
    } catch (e) {
      setDryNote({ tone: 'error', text: (e as Error).message })
    } finally {
      setDryBusy(false)
    }
  }

  // The live manifest, for the YAML pane. Errors are ignored here on purpose:
  // a half-filled form should still show what it is building.
  const formYaml = useMemo(() => {
    // While detached, `buildManifest` returns the EDITED document, so asking it
    // here would make the preview echo the draft back at itself. The pane shows
    // the draft directly in that case (`shownYaml`), and this stays the form's
    // own rendering — what "Revert to form" goes back to.
    if (yamlDraft !== null) return ''
    const { manifest } = buildManifest()
    if (!manifest) return ''
    const yaml = toYaml(manifest as unknown as Record<string, unknown>)
    // Every input the form offers is in the YAML too: unset optional ones as
    // comments, which uncommenting sets.
    return fields ? withOptionalHints(yaml, fields, values, Boolean(config.parametersMode)) : yaml
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name, nameOverride, ns, values, extras, labelsText, specText, variantName, fields, config, initial, namespaced, yamlDraft])

  /** What the YAML pane shows: the hand-edited text, else the live preview. */
  const shownYaml = yamlDraft ?? formYaml

  /** Parse feedback for the edited document, shown as you type. */
  const yamlProblem = useMemo(() => {
    if (yamlDraft === null) return null
    const { specError } = manifestFromYaml(yamlDraft)
    return specError ?? null
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [yamlDraft, config, initial, mode, namespaced])

  if (typeof document === 'undefined') return null
  return createPortal(
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-4" role="dialog" aria-modal="true">
      <button
        type="button"
        aria-label="Close"
        className="absolute inset-0 bg-scrim/40 backdrop-blur-[2px]"
        onClick={() => {
          if (!applyMut.isPending) onClose()
        }}
      />
      <div ref={dialogRef} tabIndex={-1} className="relative flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-edge-default bg-surface-app shadow-2xl outline-none">
        <header className="border-b border-edge-default bg-surface-raised px-5 py-4">
          <div className="text-xs font-semibold uppercase tracking-wider text-content-subtle">
            {mode === 'create' ? 'Self-service provisioning' : 'Edit claim'}
          </div>
          <h2 className="mt-0.5 text-lg font-semibold text-content">
            {mode === 'create' ? `Provision ${config.singular}` : `Edit ${initial?.metadata.name ?? ''}`}
          </h2>
          <p className="mt-1 text-[12px] leading-relaxed text-content-muted">
            {mode === 'create'
              ? `Creates a real ${claimKind(config)} claim via server-side apply — Crossplane reconciles it into backing infrastructure.`
              : 'Updates the claim via server-side apply — Crossplane reconciles the change into the backing infrastructure.'}
          </p>

          {/* The form builds it; the YAML is what gets sent. Both views are of
              one manifest, so the second can never describe a different claim
              than the one the button applies. */}
          <div className={cn('mt-3', segmentedTrackClass, applied && 'hidden')}>
            {(['form', 'yaml'] as const).map((id) => (
              <button
                key={id}
                type="button"
                onClick={() => switchPane(id)}
                aria-pressed={pane === id}
                className={segmentClass(pane === id, { size: 'sm' })}
              >
                {id === 'form' ? 'Form' : 'YAML'}
              </button>
            ))}
          </div>
        </header>

        {applied && live ? (
          <ProvisionStatus
            xr={live}
            kind={claimKind(config)}
            stale={watch.isError}
            onOpenDetails={() => onApplied(live)}
            onClose={onClose}
          />
        ) : null}

        {pane === 'yaml' && !applied ? (
          <div className="flex-1 space-y-3 overflow-y-auto px-5 py-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-[12px] text-content-muted">
                {yamlDraft === null
                  ? 'Exactly what server-side apply will send. Edit it here and the form follows.'
                  : yamlProblem
                  ? 'The form keeps its last valid reading until this parses.'
                  : 'Edited by hand — the form follows every change.'}
              </p>
              <div className="flex items-center gap-1.5">
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    void navigator.clipboard?.writeText(shownYaml)
                    setCopied(true)
                    setTimeout(() => setCopied(false), 1600)
                  }}
                >
                  {copied ? 'Copied' : 'Copy'}
                </Button>
                {/* The reason this pane exists at all: a claim belongs in the
                    GitOps repository, and this is the file to put there. */}
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    const blob = new Blob([shownYaml], { type: 'application/yaml' })
                    const url = URL.createObjectURL(blob)
                    const a = document.createElement('a')
                    a.href = url
                    a.download = `${(name.trim() || claimKind(config).toLowerCase())}.yaml`
                    a.click()
                    URL.revokeObjectURL(url)
                  }}
                >
                  Download
                </Button>
              </div>
            </div>
            {yamlProblem ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-rose-50 px-3 py-2 dark:bg-rose-500/10">
                <span className="font-mono text-[11px] text-rose-800 dark:text-rose-200">{yamlProblem}</span>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    setYamlDraft(null)
                    setFormError(null)
                    setDryNote(null)
                  }}
                >
                  Discard YAML edits
                </Button>
              </div>
            ) : null}
            <YamlView
              value={shownYaml}
              ariaLabel="Claim manifest as YAML"
              onChange={(next) => {
                setYamlDraft(next)
                syncFromYaml(next)
                setFormError(null)
                setDryNote(null)
              }}
            />
          </div>
        ) : null}

        <form
          className={cn(
            'flex-1 space-y-5 overflow-y-auto px-5 py-4',
            (pane === 'yaml' || applied) && 'hidden',
          )}
          onSubmit={(e) => {
            e.preventDefault()
            submit()
          }}
        >
          {/*
            Only an edit that does not parse is left behind on the YAML pane
            (a valid one is read into these fields as it is typed). Say so
            where the typing is: these fields are its last valid reading.
          */}
          {yamlDraft !== null ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-amber-50 px-3 py-2 dark:bg-amber-500/10">
              <span className="text-[12px] text-amber-900 dark:text-amber-200">
                The YAML has an error, so the form shows — and applies — its last valid reading.
              </span>
              <Button size="sm" variant="secondary" onClick={() => { setYamlDraft(null); setFormError(null); setDryNote(null) }}>
                Discard YAML edits
              </Button>
            </div>
          ) : null}

          {/* The document this form edits, as its YAML starts. */}
          <p className="font-mono text-[11px] text-content-muted">
            <span className="text-content-subtle">apiVersion:</span> {initial?.apiVersion ?? claimApiVersion(config.gvr)}
            <span className="mx-2 text-content-subtle">·</span>
            <span className="text-content-subtle">kind:</span> {kind}
          </p>

          {/* ── metadata ── */}
          <fieldset className="space-y-3" disabled={applyMut.isPending}>
            <legend className="text-[11px] font-semibold uppercase tracking-wider text-content-subtle">
              Metadata <span className="font-mono font-normal normal-case tracking-normal">metadata</span>
            </legend>
            {nameField ? (
              /* ONE name: the kind's own `name` input, with the object name derived from it. */
              <div>
                <FormFieldInput
                  field={{ ...nameField, required: true }}
                  path={`${config.parametersMode ? 'spec.parameters' : 'spec'}.name`}
                  value={values.name}
                  error={fieldErrors.name}
                  onChange={(v) => setValues((prev) => ({ ...prev, name: v }))}
                />
                <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-content-muted">
                  <span className="font-mono text-content-subtle">metadata.name</span>
                  {mode === 'edit' || nameOverride === null ? (
                    <>
                      <code className="rounded bg-surface-sunken px-1.5 py-0.5 font-mono text-content">{effectiveName || '—'}</code>
                      {mode === 'create' ? (
                        <>
                          <span>{kind === 'Team' ? 'organisation-team, so team names only need to be unique inside their organisation' : 'the same name'}</span>
                          <button type="button" className="text-brand-700 hover:underline dark:text-brand-300" onClick={() => setNameOverride(effectiveName)}>
                            Override
                          </button>
                        </>
                      ) : null}
                    </>
                  ) : (
                    <>
                      <input
                        id="xr-form-name"
                        value={nameOverride}
                        onChange={(e) => setNameOverride(e.target.value)}
                        aria-label="metadata.name"
                        className="h-7 min-w-[14rem] flex-1 rounded-md border border-edge-default bg-surface-raised px-2 font-mono text-xs text-content outline-none focus:ring-2 focus:ring-brand-500/30"
                        aria-invalid={Boolean(fieldErrors.__name)}
                      />
                      <button type="button" className="text-brand-700 hover:underline dark:text-brand-300" onClick={() => setNameOverride(null)}>
                        Derive from name
                      </button>
                    </>
                  )}
                </div>
                {fieldErrors.__name ? <FieldError text={fieldErrors.__name} /> : null}
              </div>
            ) : (
            <div>
              <label className="mb-1 flex items-baseline gap-2 text-xs font-medium text-content" htmlFor="xr-form-name">
                <span>Name{mode === 'edit' ? '' : ' *'}</span>
                <span className="font-mono text-[10px] font-normal text-content-subtle">metadata.name</span>
              </label>
              <input
                id="xr-form-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                readOnly={mode === 'edit'}
                placeholder={`my-${config.gvr.resource.replace(/s$/, '')}`}
                className={cn(
                  'h-9 w-full rounded-md border border-edge-default bg-surface-raised px-2 font-mono text-xs text-content outline-none placeholder:text-content-subtle focus:ring-2 focus:ring-brand-500/30',
                  mode === 'edit' && 'opacity-70',
                )}
                aria-invalid={Boolean(fieldErrors.__name)}
              />
              {fieldErrors.__name ? <FieldError text={fieldErrors.__name} /> : null}
            </div>
            )}
            {namespaced ? (
              <div>
                <label className="mb-1 flex items-baseline gap-2 text-xs font-medium text-content" htmlFor="xr-form-ns">
                  <span>Namespace{mode === 'edit' ? '' : ' *'}</span>
                  <span className="font-mono text-[10px] font-normal text-content-subtle">metadata.namespace</span>
                </label>
                <input
                  id="xr-form-ns"
                  value={ns}
                  onChange={(e) => {
                    setNs(e.target.value)
                    setNsTouched(true)
                  }}
                  readOnly={mode === 'edit' || tenancyNs}
                  list={mode === 'create' && !tenancyNs ? 'xr-form-ns-options' : undefined}
                  className={cn(
                    'h-9 w-full rounded-md border border-edge-default bg-surface-raised px-2 font-mono text-xs text-content outline-none placeholder:text-content-subtle focus:ring-2 focus:ring-brand-500/30',
                    (mode === 'edit' || tenancyNs) && 'opacity-70',
                  )}
                  aria-invalid={Boolean(fieldErrors.__namespace)}
                />
                {mode === 'create' ? (
                  <datalist id="xr-form-ns-options">
                    {(namespacesQ.data ?? []).map((n) => (
                      <option key={n.metadata.name} value={n.metadata.name} />
                    ))}
                  </datalist>
                ) : null}
                {fieldErrors.__namespace ? (
                  <FieldError text={fieldErrors.__namespace} />
                ) : tenancyNs ? (
                  <p className="mt-1 text-[11px] text-content-muted">
                    Every {kind} lives in {TENANCY_NAMESPACE}: its composition refuses any other namespace.
                  </p>
                ) : null}
              </div>
            ) : null}
            {mode === 'create' ? (
              <div>
                <label className="mb-1 flex items-baseline gap-2 text-xs font-medium text-content" htmlFor="xr-form-labels">
                  <span>Labels</span>
                  <span className="font-mono text-[10px] font-normal text-content-subtle">metadata.labels</span>
                </label>
                <textarea
                  id="xr-form-labels"
                  value={labelsText}
                  onChange={(e) => setLabelsText(e.target.value)}
                  rows={Math.min(5, Math.max(1, labelsText.split('\n').length))}
                  placeholder="key=value, one per line"
                  spellCheck={false}
                  className="w-full rounded-md border border-edge-default bg-surface-raised p-2 font-mono text-xs leading-relaxed text-content outline-none placeholder:text-content-subtle focus:ring-2 focus:ring-brand-500/30"
                />
              </div>
            ) : null}
          </fieldset>

          {/* ── composition variant (spec.compositionSelector.matchLabels) ── */}
          {showVariants ? (
            <fieldset className="space-y-3" disabled={applyMut.isPending}>
              <legend className="text-[11px] font-semibold uppercase tracking-wider text-content-subtle">
                Variant
              </legend>
              {variantsQ.isLoading ? (
                <div className="flex items-center gap-2 text-[12px] text-content-muted">
                  <Spinner size={12} /> Discovering compositions…
                </div>
              ) : variantsQ.variants.length === 0 ? (
                <p className="text-[12px] text-content-muted">
                  No Compositions are installed for{' '}
                  <code className="font-mono">{claimKind(config)}</code> yet.
                  {config.compositionSelectorRequired
                    ? ' This kind requires one before it can be provisioned.'
                    : ' Crossplane will select a default composition.'}
                </p>
              ) : (
                <div>
                  <label
                    className="mb-1 block text-xs font-medium text-content"
                    htmlFor="xr-form-variant"
                  >
                    Composition{config.compositionSelectorRequired ? ' *' : ''}
                  </label>
                  <select
                    id="xr-form-variant"
                    value={variantName}
                    onChange={(e) => setVariantName(e.target.value)}
                    className={cn(
                      'h-9 w-full rounded-md border border-edge-default bg-surface-raised px-2 text-xs text-content outline-none focus:ring-2 focus:ring-brand-500/30',
                      fieldErrors.__variant && 'border-rose-400 dark:border-rose-500/60',
                    )}
                    aria-invalid={Boolean(fieldErrors.__variant)}
                  >
                    {variantsQ.variants.map((v) => (
                      <option key={v.name} value={v.name}>
                        {v.summary} — {v.name}
                      </option>
                    ))}
                  </select>
                  {fieldErrors.__variant ? (
                    <FieldError text={fieldErrors.__variant} />
                  ) : (
                    <p className="mt-1 text-[11px] text-content-muted">
                      Sets{' '}
                      <code className="font-mono">spec.compositionSelector.matchLabels</code> so
                      Crossplane picks this composition.
                    </p>
                  )}
                </div>
              )}
            </fieldset>
          ) : null}

          {/* ── spec (generated form or raw fallback) ── */}
          {fields && config.formNote ? (
            <p className="rounded-lg border border-edge-subtle bg-surface-sunken/50 px-3 py-2 text-[11px] leading-relaxed text-content-muted">{config.formNote}</p>
          ) : null}
          {fields ? (
            grouped.map((g) => (
              <fieldset key={g.label || '__default'} className="space-y-3" disabled={applyMut.isPending}>
                <legend className="text-[11px] font-semibold uppercase tracking-wider text-content-subtle">
                  {g.label || 'Configuration'}{' '}
                  <span className="font-mono font-normal normal-case tracking-normal">{config.parametersMode ? 'spec.parameters' : 'spec'}</span>
                </legend>
                {g.fields.map((f) => (
                  <FormFieldInput
                    key={f.key}
                    field={f}
                    path={`${config.parametersMode ? 'spec.parameters' : 'spec'}.${f.key}`}
                    value={values[f.key]}
                    error={fieldErrors[f.key]}
                    onChange={(v) => setValues((prev) => ({ ...prev, [f.key]: v }))}
                  />
                ))}
              </fieldset>
            ))
          ) : (
            <fieldset className="space-y-2" disabled={applyMut.isPending}>
              <legend className="text-[11px] font-semibold uppercase tracking-wider text-content-subtle">
                Spec
              </legend>
              <p className="text-[11px] text-content-muted">
                No form is defined for this kind yet — edit the claim spec directly. JSON object or
                simple <code className="font-mono">key: value</code> lines (two-space indentation
                for nesting; no lists).
              </p>
              <textarea
                value={specText}
                onChange={(e) => setSpecText(e.target.value)}
                rows={Math.min(18, Math.max(6, specText.split('\n').length + 1))}
                spellCheck={false}
                className="w-full rounded-lg border border-edge-default bg-surface-sunken p-2 font-mono text-[11px] leading-relaxed text-content outline-none focus:ring-2 focus:ring-brand-500/30"
                aria-label="Claim spec"
              />
            </fieldset>
          )}

          {formError ? (
            <p className="text-[12px] text-rose-700 dark:text-rose-300" role="alert">
              {formError}
            </p>
          ) : null}
          {applyMut.isError ? (
            <div
              className="rounded-lg bg-rose-50/70 dark:bg-rose-500/10 px-3 py-2 text-[12px] text-rose-800 dark:text-rose-300"
              role="alert"
            >
              <div className="font-semibold">Apply failed</div>
              {/* apiserver message verbatim — it names the exact field/reason */}
              <div className="mt-0.5 break-words font-mono text-[11px]">
                {(applyMut.error as Error).message}
              </div>
            </div>
          ) : null}
        </form>

        {dryNote && !applied ? (
          <div
            role="status"
            className={cn(
              'border-t px-5 py-2 text-[12px]',
              dryNote.tone === 'ok'
                ? 'border-transparent bg-emerald-50/70 text-emerald-800 dark:bg-emerald-500/10 dark:text-emerald-300'
                : 'border-transparent bg-rose-50/70 text-rose-800 dark:bg-rose-500/10 dark:text-rose-300',
            )}
          >
            <span className="font-semibold">{dryNote.tone === 'ok' ? 'Dry run passed' : 'Dry run failed'}</span>
            <span className="ml-1.5 break-words font-mono text-[11px]">{dryNote.text}</span>
          </div>
        ) : null}

        <footer className={cn('flex flex-wrap items-center justify-between gap-3 border-t border-edge-default bg-surface-raised px-5 py-3', applied && 'hidden')}>
          <span className="min-w-0 text-[10px] text-content-subtle">
            {applyDenied ? (
              <>
                Your RBAC doesn't allow{' '}
                <code className="font-mono">
                  {mode === 'create' ? 'create' : 'patch'} {config.gvr.resource}
                  {namespaced && (mode === 'create' ? ns.trim() : initial?.metadata.namespace)
                    ? ` in ${mode === 'create' ? ns.trim() : initial?.metadata.namespace}`
                    : ''}
                </code>
                {mode === 'create' ? ' — pick a namespace you can write to.' : '.'}
              </>
            ) : (
              <>
                Server-side apply · field manager <code className="font-mono">adhar-console</code>
              </>
            )}
          </span>
          <div className="ml-auto flex items-center gap-2">
            <Button variant="ghost" size="sm" onClick={onClose} disabled={applyMut.isPending}>
              Cancel
            </Button>
            {/* The apiserver's own verdict, before anything exists. Schema
                validation, admission and policy all run; nothing is written. */}
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void dryRun()}
              disabled={applyMut.isPending || dryBusy}
            >
              {dryBusy ? (
                <span className="inline-flex items-center gap-1.5">
                  <Spinner size={12} /> Checking…
                </span>
              ) : (
                'Dry run'
              )}
            </Button>
            {canApply ? (
            <Button size="sm" variant="primary" disabled={applyMut.isPending} onClick={submit}>
              {applyMut.isPending ? (
                <span className="inline-flex items-center gap-1.5">
                  <Spinner size={12} /> Applying…
                </span>
              ) : mode === 'create' ? (
                `Provision ${config.singular}`
              ) : (
                'Apply changes'
              )}
            </Button>
            ) : null}
          </div>
        </footer>
      </div>
    </div>,
    document.body,
  )
}

/**
 * What happened after Provision — the reconcile, while it happens.
 *
 * `provision-state.ts` decides what the conditions mean; this shows it. The
 * dialog stays open through this because closing on apply answered a question
 * the person had not asked yet: the apiserver accepting a manifest is not the
 * same event as the infrastructure existing, and only the second one is what
 * "provision" means to the person who pressed the button.
 */
function ProvisionStatus({
  xr,
  kind,
  stale,
  onOpenDetails,
  onClose,
}: {
  xr: XR
  kind: string
  /** The watch stopped answering — what is shown may no longer be current. */
  stale: boolean
  onOpenDetails(): void
  onClose(): void
}) {
  const state = provisionState(xr.status?.conditions)
  const tone =
    state.phase === 'ready'
      ? 'healthy'
      : state.phase === 'failed'
        ? 'degraded'
        : ('info' as StatusKind)
  return (
    <div className="flex-1 space-y-4 overflow-y-auto px-5 py-5">
      <div className="flex items-start gap-3">
        <span className="mt-0.5">
          {state.settling && !stale ? <Spinner size={18} /> : null}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge kind={tone}>{state.title}</StatusBadge>
            {stale ? <StatusBadge kind="unknown">Not refreshing</StatusBadge> : null}
          </div>
          <p className="mt-1.5 break-words text-[12px] leading-relaxed text-content-muted">
            {state.detail ??
              (state.settling
                ? 'Crossplane is reconciling the claim into backing infrastructure.'
                : 'No further detail was reported.')}
          </p>
        </div>
      </div>

      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 rounded-lg border border-edge-default bg-surface-raised px-3.5 py-3 text-[12px]">
        <dt className="text-content-subtle">Kind</dt>
        <dd className="font-mono text-content">{kind}</dd>
        <dt className="text-content-subtle">Name</dt>
        <dd className="truncate font-mono text-content">{xr.metadata.name}</dd>
        {xr.metadata.namespace ? (
          <>
            <dt className="text-content-subtle">Namespace</dt>
            <dd className="truncate font-mono text-content">{xr.metadata.namespace}</dd>
          </>
        ) : null}
        <dt className="text-content-subtle">Synced</dt>
        <dd>{conditionBadge(xr, 'Synced')}</dd>
        <dt className="text-content-subtle">Ready</dt>
        <dd>{conditionBadge(xr, 'Ready')}</dd>
      </dl>

      {/*
        Provisioning real infrastructure takes minutes, and nobody should have
        to hold a dialog open to find out how it went. Saying so is the honest
        alternative to a progress bar that implies otherwise.
      */}
      {state.settling ? (
        <p className="text-[11px] leading-relaxed text-content-subtle">
          This can take several minutes. It continues whether or not this dialog
          is open — the details view shows the same reconcile, with its events
          and composed resources.
        </p>
      ) : null}

      <div className="flex items-center justify-end gap-2 pt-1">
        <Button variant="ghost" size="sm" onClick={onClose}>
          Close
        </Button>
        <Button size="sm" onClick={onOpenDetails}>
          Open details
        </Button>
      </div>
    </div>
  )
}

function FormFieldInput({
  field,
  path,
  value,
  error,
  onChange,
}: {
  field: XrFormField
  /** The field's place in the manifest, shown beside its label so the form reads like the YAML. */
  path?: string
  value: string | boolean | undefined
  error?: string
  onChange(v: string | boolean): void
}) {
  const id = `xr-field-${field.key.replace(/\./g, '-')}`
  // Reference fields list the objects they can name. Resolved here, per field,
  // so the form needs no knowledge of which kinds exist.
  const ref = useXrOptions(field.optionsFromKind)
  const refOptions = field.optionsFromKind ? ref.options : null
  useEffect(() => {
    // One possible parent and nothing chosen yet: choose it. A required field
    // with a single legal value should not ask.
    if (refOptions && refOptions.length === 1 && field.required && !value) onChange(refOptions[0].value)
  }, [refOptions, field.required, value, onChange])
  const inputCls = cn(
    'w-full rounded-md border border-edge-default bg-surface-raised px-2 text-xs text-content outline-none placeholder:text-content-subtle focus:ring-2 focus:ring-brand-500/30',
    field.mono && 'font-mono',
    error && 'border-rose-400 dark:border-rose-500/60',
  )

  if (field.type === 'boolean') {
    return (
      <div className="flex items-start gap-2.5">
        <input
          id={id}
          type="checkbox"
          checked={value === true}
          onChange={(e) => onChange(e.target.checked)}
          className="mt-0.5 h-4 w-4 rounded border-edge-default accent-brand-600"
        />
        <div className="min-w-0">
          <label htmlFor={id} className="flex items-baseline gap-2 text-xs font-medium text-content">
            <span>{field.label}</span>
            {path ? <span className="font-mono text-[10px] font-normal text-content-subtle">{path}</span> : null}
          </label>
          {field.help ? <p className="mt-0.5 text-[11px] text-content-muted">{field.help}</p> : null}
        </div>
      </div>
    )
  }

  return (
    <div>
      <label className="mb-1 flex items-baseline gap-2 text-xs font-medium text-content" htmlFor={id}>
        <span>{field.label}{field.required ? ' *' : ''}</span>
        {path ? <span className="font-mono text-[10px] font-normal text-content-subtle">{path}</span> : null}
      </label>
      {field.optionsFromKind && refOptions && refOptions.length === 0 && !ref.isLoading ? (
        // Nothing of that kind exists yet. Typing a name still works — the
        // composition resolves it when the parent appears — but say so.
        <input
          id={id}
          type="text"
          value={typeof value === 'string' ? value : ''}
          onChange={(e) => onChange(e.target.value)}
          placeholder={`No ${field.optionsFromKind} exists yet — type its name, or create one first`}
          className={cn(inputCls, 'h-9')}
          aria-invalid={Boolean(error)}
        />
      ) : field.type === 'select' ? (
        <select
          id={id}
          value={typeof value === 'string' ? value : ''}
          onChange={(e) => onChange(e.target.value)}
          className={cn(inputCls, 'h-9')}
          aria-invalid={Boolean(error)}
          disabled={Boolean(field.optionsFromKind) && ref.isLoading}
        >
          {!field.required || (typeof value === 'string' && value === '') ? (
            <option value="">{field.optionsFromKind && ref.isLoading ? 'Loading…' : '— none —'}</option>
          ) : null}
          {(refOptions ?? field.options ?? []).map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      ) : field.type === 'textarea' || field.type === 'json' ? (
        <textarea
          id={id}
          value={typeof value === 'string' ? value : ''}
          onChange={(e) => onChange(e.target.value)}
          placeholder={field.placeholder ?? (field.type === 'json' ? '{ }' : undefined)}
          rows={4}
          spellCheck={false}
          className={cn(inputCls, 'p-2 leading-relaxed')}
          aria-invalid={Boolean(error)}
        />
      ) : (
        <input
          id={id}
          type={field.type === 'number' ? 'number' : 'text'}
          value={typeof value === 'string' ? value : ''}
          onChange={(e) => onChange(e.target.value)}
          placeholder={field.placeholder}
          min={field.min}
          max={field.max}
          className={cn(inputCls, 'h-9')}
          aria-invalid={Boolean(error)}
        />
      )}
      {error ? <FieldError text={error} /> : null}
      {!error && field.help ? (
        <p className="mt-1 text-[11px] text-content-muted">{field.help}</p>
      ) : null}
    </div>
  )
}

function FieldError({ text }: { text: string }) {
  return <p className="mt-1 text-[11px] text-rose-700 dark:text-rose-300">{text}</p>
}

/* ───── detail drawer ───── */

function XrDrawer({
  config,
  xr,
  onClose,
  onMutated,
  onClone,
}: {
  config: XrKindConfig
  xr: XR
  onClose(): void
  onMutated(): void
  /** Opens the provisioning form pre-filled from this resource. */
  onClone?(xr: XR): void
}) {
  const width = useDrawerWidth('platform.xr', { base: 'max-w-2xl' })
  const { cluster } = useActiveCluster()
  const cp = clusterParam(cluster)
  // Each action asks for exactly the request it sends: Edit is a server-side
  // apply (PATCH), Deprovision a DELETE, Clone a create in the same namespace.
  const objectRef = { namespace: xr.metadata.namespace, name: xr.metadata.name }
  const canEdit = useCan(canResource(config.gvr, 'patch', objectRef))
  const canDelete = useCan(canResource(config.gvr, 'delete', objectRef))
  const canClone = useCan(canResource(config.gvr, 'create', { namespace: xr.metadata.namespace }))
  const [editing, setEditing] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deleteTyped, setDeleteTyped] = useState('')
  const [deleteRequested, setDeleteRequested] = useState(false)

  // Live-refresh the single resource so the drawer reflects reconcile progress.
  const live = useQuery({
    queryKey: [
      'platform',
      'xr',
      config.gvr.group,
      config.gvr.version,
      config.gvr.resource,
      xr.metadata.namespace ?? '-',
      xr.metadata.name,
    ],
    queryFn: () =>
      client.getGeneric(cp, config.gvr, xr.metadata.namespace, xr.metadata.name),
    // One object: watch just it.
    refetchInterval: useLiveRefetch(
      watchOf(config.gvr, { namespace: xr.metadata.namespace, fieldSelector: `metadata.name=${xr.metadata.name}`, cluster: cp }),
      [['platform', 'xr', config.gvr.group, config.gvr.version, config.gvr.resource, xr.metadata.namespace ?? '-', xr.metadata.name]],
      POLL_FLOOR_MS,
    ),
    initialData: xr as unknown as k8s.Generic,
    retry: false,
  })
  const current = ((live.data as unknown) ?? xr) as XR
  const isGone = live.isError && (live.error as { status?: number })?.status === 404

  const deleteMut = useMutation({
    mutationFn: () =>
      kube.delete(config.gvr, current.metadata.namespace, current.metadata.name, { cluster: cp }),
    onSuccess: () => {
      setDeleteRequested(true)
      setConfirmDelete(false)
      setDeleteTyped('')
      onMutated()
    },
  })

  // The overlay stack hands Esc to the topmost layer only, so the edit modal
  // and the delete confirm close first; the `editing` guard stays as a belt.
  const panelRef = useRef<HTMLElement>(null)
  useOverlayDismiss(true, () => {
    if (!editing) onClose()
  }, { focusRef: panelRef })

  const ready = findCondition(current, 'Ready')
  const synced = findCondition(current, 'Synced')
  const deleting = Boolean(current.metadata.deletionTimestamp) || deleteRequested

  if (typeof document === 'undefined') return null
  return createPortal(
    <div className="fixed inset-0 z-[60] flex justify-end" role="dialog" aria-modal="true">
      <button
        type="button"
        aria-label="Close"
        className="absolute inset-0 bg-scrim/40 backdrop-blur-[2px]"
        onClick={onClose}
      />
      <aside ref={panelRef} tabIndex={-1} className={cn('relative flex h-full w-full flex-col overflow-hidden outline-none border-l border-edge-default bg-surface-canvas shadow-xl', width.className)}>
        <header className="flex items-start justify-between gap-4 border-b border-edge-default bg-surface-raised px-6 py-4">
          <div className="min-w-0">
            <div className="text-xs font-semibold uppercase tracking-wider text-content-subtle">
              {config.singular} ·{' '}
              {current.metadata.namespace ? current.metadata.namespace : 'cluster'}
            </div>
            <h2 className="mt-0.5 truncate text-lg font-semibold text-content">
              {current.metadata.name}
            </h2>
            <div className="mt-1 flex items-center gap-2 text-[11px] font-mono text-content-muted">
              {current.apiVersion}/{current.kind}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {!isGone ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => downloadText(`${current.metadata.name}.yaml`, toYamlBundle([current]), 'application/yaml')}
                title="Download the manifest, without status or server fields"
              >
                Export YAML
              </Button>
            ) : null}
            {canEdit && !deleting && !isGone ? (
              <Button size="sm" variant="secondary" onClick={() => setEditing(true)}>
                Edit
              </Button>
            ) : null}
            <DrawerWidenButton wide={width.wide} onToggle={width.toggle} />
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-content-subtle hover:bg-surface-sunken hover:text-content"
            >
              <IconClose />
            </button>
          </div>
        </header>

        {isGone ? (
          <div
            className="border-b border-edge-default bg-surface-sunken px-6 py-3 text-[12px] text-content-muted"
            role="status"
          >
            This {config.singular.toLowerCase()} no longer exists on the cluster — the claim has
            been deleted and Crossplane has finished (or is finishing) tearing down its resources.
          </div>
        ) : deleting ? (
          <div
            className="bg-amber-50/70 dark:bg-amber-500/10 px-6 py-3 text-[12px] text-amber-900 dark:text-amber-200"
            role="status"
          >
            <span className="font-semibold">Deprovision in progress.</span> The claim is marked for
            deletion — Crossplane is tearing down the backing infrastructure. Composed resources
            disappear from the list below as they are cleaned up.
          </div>
        ) : null}
        {deleteMut.isError ? (
          <div
            className="bg-rose-50/70 dark:bg-rose-500/10 px-6 py-2 text-[12px] text-rose-800 dark:text-rose-300"
            role="alert"
          >
            Deprovision failed: {(deleteMut.error as Error).message}
          </div>
        ) : null}

        <div className="flex-1 space-y-6 overflow-y-auto px-6 py-5">
          {/* ─── Status ─── */}
          <section className="grid grid-cols-2 gap-3">
            <StatusTile
              label="Ready"
              badge={
                ready ? (
                  <StatusBadge kind={ready.status === 'True' ? 'healthy' : 'degraded'}>
                    {ready.status === 'True' ? 'Ready' : (ready.reason ?? 'Not ready')}
                  </StatusBadge>
                ) : (
                  <StatusBadge kind="unknown">—</StatusBadge>
                )
              }
              message={ready?.message}
            />
            <StatusTile
              label="Synced"
              badge={
                synced ? (
                  <StatusBadge kind={synced.status === 'True' ? 'healthy' : 'degraded'}>
                    {synced.status === 'True' ? 'Synced' : (synced.reason ?? 'Out of sync')}
                  </StatusBadge>
                ) : (
                  <StatusBadge kind="unknown">—</StatusBadge>
                )
              }
              message={synced?.message}
            />
          </section>

          {/* ─── Spec ─── */}
          <Card>
            <CardHeader>
              <div className="text-sm font-semibold text-content">Spec</div>
            </CardHeader>
            <CardBody className="divide-y divide-edge-subtle text-sm">
              <SpecRow
                label="Composition"
                value={
                  compositionOf(current) || '—'
                }
                mono
              />
              {(config.specFields ?? []).map((f) => (
                <SpecRow
                  key={f.key}
                  label={f.label}
                  value={formatSpecValue(getPath(current.spec, f.key))}
                  mono={f.mono}
                />
              ))}
            </CardBody>
          </Card>

          {/* ─── Operations: reconcile, pause, protection, ownership, clone ─── */}
          {!isGone && !deleting ? (
            <Card>
              <CardHeader>
                <div className="text-sm font-semibold text-content">Operations</div>
              </CardHeader>
              <CardBody>
                <OperationsPanel
                  gvr={config.gvr}
                  xr={current}
                  cluster={cp}
                  onMutated={() => {
                    live.refetch()
                    onMutated()
                  }}
                  onClone={canClone && onClone ? () => onClone(current) : undefined}
                />
              </CardBody>
            </Card>
          ) : null}

          {/* ─── Database: topology, replication, backups, traffic ─── */}
          {claimKind(config) === 'Database' ? (
            <DatabaseInsightSection xr={current} cluster={cp} />
          ) : null}

          {/* ─── Connection details ─── */}
          {config.connectionSecret ? (
            <ConnectionSecretSection config={config} xr={current} cluster={cp} />
          ) : null}

          {/* ─── Composed resources ─── */}
          <ComposedResourcesSection xr={current} cluster={cp} />

          {/* ─── Events ─── */}
          <EventsSection xr={current} cluster={cp} />

          {/* ─── Change log (field managers) ─── */}
          <Card>
            <CardHeader>
              <div className="text-sm font-semibold text-content">Change log</div>
            </CardHeader>
            <CardBody>
              <ChangeLog xr={current} />
            </CardBody>
          </Card>

          {/* ─── All conditions ─── */}
          {current.status?.conditions?.length ? (
            <Card>
              <CardHeader>
                <div className="text-sm font-semibold text-content">Conditions</div>
              </CardHeader>
              <CardBody>
                <ul className="divide-y divide-edge-subtle">
                  {current.status.conditions.map((c) => (
                    <li key={c.type} className="flex items-start gap-3 px-1 py-2 text-sm">
                      <StatusBadge
                        kind={
                          c.status === 'True' && (c.type === 'Ready' || c.type === 'Synced')
                            ? 'healthy'
                            : c.status === 'False'
                              ? 'degraded'
                              : 'info'
                        }
                      >
                        {c.type}
                      </StatusBadge>
                      <div className="min-w-0 flex-1">
                        <div className="text-content">{c.reason ?? c.status}</div>
                        {c.message ? (
                          <div className="mt-0.5 text-xs text-content-muted">{c.message}</div>
                        ) : null}
                        {c.lastTransitionTime ? (
                          <div className="mt-0.5 text-[11px] text-content-subtle">
                            {age(c.lastTransitionTime)} ago
                          </div>
                        ) : null}
                      </div>
                    </li>
                  ))}
                </ul>
              </CardBody>
            </Card>
          ) : null}

          {/* ─── Metadata ─── */}
          <Card>
            <CardHeader>
              <div className="text-sm font-semibold text-content">Metadata</div>
            </CardHeader>
            <CardBody className="divide-y divide-edge-subtle text-sm">
              <SpecRow label="UID" value={current.metadata.uid ?? '—'} mono />
              <SpecRow label="Created" value={age(current.metadata.creationTimestamp)} />
              <SpecRow
                label="Labels"
                value={renderTags(current.metadata.labels)}
              />
              <SpecRow
                label="Annotations"
                value={renderTags(current.metadata.annotations, 3)}
              />
            </CardBody>
          </Card>

          {/* ─── Raw YAML ─── */}
          <Card>
            <CardHeader>
              <div className="text-sm font-semibold text-content">Raw object</div>
            </CardHeader>
            <CardBody>
              <pre
                className={cn(
                  'max-h-96 overflow-auto rounded-lg bg-slate-950 p-4 font-mono text-[11px] leading-relaxed text-slate-100',
                )}
              >
                {JSON.stringify(current, null, 2)}
              </pre>
            </CardBody>
          </Card>

          {/* ─── Danger zone: deprovision ─── */}
          {!isGone && !deleting && canDelete ? (
            <Card>
              <CardHeader>
                <div className="text-sm font-semibold text-rose-700 dark:text-rose-300">
                  Danger zone
                </div>
              </CardHeader>
              <CardBody>
                {!confirmDelete ? (
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <p className="min-w-0 flex-1 text-[12px] leading-relaxed text-content-muted">
                      Deprovisioning deletes this claim — Crossplane then{' '}
                      <span className="font-semibold text-content">
                        tears down the real backing infrastructure
                      </span>{' '}
                      it composed ({composedRefs(current).length} composed resource
                      {composedRefs(current).length === 1 ? '' : 's'}). This cannot
                      be undone.
                    </p>
                    {isProtected(current) ? (
                      <span className="inline-flex items-center gap-1.5 rounded-md border border-edge-default px-2 py-1 text-[11px] text-content-muted" title="Turn deletion protection off under Operations first">
                        Protected — turn protection off to deprovision
                      </span>
                    ) : (
                      <Button variant="danger" size="sm" onClick={() => setConfirmDelete(true)}>
                        Deprovision
                      </Button>
                    )}
                  </div>
                ) : (
                  <div
                    className="rounded-lg bg-rose-50/70 dark:bg-rose-500/10 p-3"
                    role="alertdialog"
                    aria-label="Confirm deprovision"
                  >
                    <div className="text-sm font-semibold text-rose-900 dark:text-rose-300">
                      Deprovision this {config.singular.toLowerCase()}?
                    </div>
                    <p className="mt-0.5 text-[12px] leading-relaxed text-content-muted">
                      Deletes the claim{' '}
                      <code className="font-mono">{current.metadata.name}</code>
                      {current.metadata.namespace ? (
                        <>
                          {' '}in <code className="font-mono">{current.metadata.namespace}</code>
                        </>
                      ) : null}
                      . Crossplane will delete every composed resource — databases, buckets, DNS
                      records, whatever this claim provisioned —{' '}
                      <span className="font-semibold text-rose-800 dark:text-rose-300">
                        including their data
                      </span>
                      .
                    </p>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <input
                        value={deleteTyped}
                        onChange={(e) => setDeleteTyped(e.target.value)}
                        placeholder={`Type "${current.metadata.name}" to confirm`}
                        className="h-8 w-full max-w-xs rounded-md border border-edge-default bg-surface-raised px-2 font-mono text-xs text-content outline-none placeholder:text-content-subtle focus:ring-2 focus:ring-rose-500/30"
                        aria-label="Type the claim name to confirm deprovision"
                      />
                      <div className="ml-auto flex items-center gap-2">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setConfirmDelete(false)
                            setDeleteTyped('')
                          }}
                          disabled={deleteMut.isPending}
                        >
                          Cancel
                        </Button>
                        <Button
                          variant="danger"
                          size="sm"
                          disabled={deleteTyped !== current.metadata.name || deleteMut.isPending}
                          onClick={() => {
                            if (canDelete) deleteMut.mutate()
                          }}
                        >
                          {deleteMut.isPending ? 'Deleting…' : 'Deprovision'}
                        </Button>
                      </div>
                    </div>
                  </div>
                )}
              </CardBody>
            </Card>
          ) : null}
        </div>
      </aside>

      {editing ? (
        <ClaimFormModal
          config={config}
          mode="edit"
          initial={current}
          onClose={() => setEditing(false)}
          onApplied={() => {
            setEditing(false)
            onMutated()
            live.refetch()
          }}
        />
      ) : null}
    </div>,
    document.body,
  )
}

/* ───── connection details ───── */

interface SecretObj {
  metadata: { name: string; namespace?: string }
  type?: string
  data?: Record<string, string>
}

/** Resolve the connection Secret's name from config + the live claim. */
function resolveConnectionSecretName(config: XrKindConfig, xr: XR): string | undefined {
  const cfg = config.connectionSecret
  if (!cfg) return undefined
  if (cfg.nameFromSpec) {
    const v = getPath(xr.spec, cfg.nameFromSpec)
    if (typeof v === 'string' && v) return v
  }
  if (cfg.nameTemplate) {
    return cfg.nameTemplate
      .replaceAll('<name>', xr.metadata.name)
      .replaceAll('<namespace>', xr.metadata.namespace ?? '')
  }
  return undefined
}

function ConnectionSecretSection({
  config,
  xr,
  cluster,
}: {
  config: XrKindConfig
  xr: XR
  cluster?: string
}) {
  const [revealed, setRevealed] = useState<Record<string, boolean>>({})
  const [copied, setCopied] = useState<string | null>(null)

  const secretName = resolveConnectionSecretName(config, xr)
  const connRef = xr.spec?.writeConnectionSecretToRef as
    | { name?: string; namespace?: string }
    | undefined
  const secretNs = xr.metadata.namespace ?? connRef?.namespace
  // Revealing decodes what `get secrets` returned — ask for exactly that.
  const readCheck = canResource(GVRS.secrets, 'get', { namespace: secretNs, name: secretName })
  const canReveal = useCan(readCheck, { enabled: Boolean(secretName && secretNs) })

  const secretQ = useQuery({
    queryKey: ['platform', 'xr-conn-secret', secretNs ?? '-', secretName ?? '-', cluster ?? '-'],
    enabled: Boolean(secretName && secretNs),
    queryFn: () => kube.get<SecretObj>(GVRS.secrets, secretNs, secretName as string, { cluster }),
    // Connection details change on rotation, not while the drawer is open
    // (and `get` on one secret does not imply `watch` on secrets).
    staleTime: 5 * 60_000,
    retry: false,
  })

  const status = (secretQ.error as { status?: number } | null)?.status
  const secret = secretQ.data
  const keys = Object.keys(secret?.data ?? {}).sort((a, b) => a.localeCompare(b))

  const copyValue = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(key)
      setTimeout(() => setCopied((c) => (c === key ? null : c)), 1500)
    } catch {
      /* clipboard unavailable — nothing to surface */
    }
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between">
          <div className="text-sm font-semibold text-content">Connection details</div>
          {secretName ? (
            <code className="text-[11px] font-mono text-content-subtle">{secretName}</code>
          ) : null}
        </div>
      </CardHeader>
      <CardBody>
        {!secretName || !secretNs ? (
          <p className="text-[12px] text-content-muted">
            No connection secret is referenced by this claim yet.
          </p>
        ) : secretQ.isLoading ? (
          <div className="flex items-center gap-2 text-[12px] text-content-muted">
            <Spinner size={14} /> Checking for connection secret…
          </div>
        ) : status === 404 ? (
          <p className="text-[12px] text-content-muted">
            No connection secret yet — Crossplane writes{' '}
            <code className="font-mono">{secretName}</code> once provisioning completes.
          </p>
        ) : status === 403 ? (
          <AccessDenied what="this connection secret" check={readCheck} compact />
        ) : secretQ.isError ? (
          <p className="text-[12px] text-rose-700 dark:text-rose-300">
            Couldn't read the connection secret: {(secretQ.error as Error).message}
          </p>
        ) : keys.length === 0 ? (
          <p className="text-[12px] text-content-muted">
            The connection secret exists but has no data keys yet.
          </p>
        ) : (
          <>
            <div
              className="mb-3 rounded-lg bg-amber-50/70 dark:bg-amber-500/10 px-3 py-2 text-[11px] text-amber-900 dark:text-amber-200"
              role="note"
            >
              Sensitive material — values stay redacted until you reveal them per key. Revealed
              values are visible on screen and copied to your clipboard in plain text.
            </div>
            <ul className="divide-y divide-edge-subtle">
              {keys.map((k) => {
                const raw = secret?.data?.[k] ?? ''
                const isRevealed = Boolean(revealed[k]) && canReveal
                const decoded = isRevealed ? b64Decode(raw) : null
                return (
                  <li key={k} className="space-y-2 px-1 py-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <code className="font-mono text-xs font-semibold text-content">{k}</code>
                      <div className="flex items-center gap-1.5">
                        {canReveal ? (
                          <Button
                            size="xs"
                            variant={isRevealed ? 'secondary' : 'ghost'}
                            onClick={() => setRevealed((r) => ({ ...r, [k]: !r[k] }))}
                            title={isRevealed ? 'Hide the decoded value' : 'Decode and show this value'}
                          >
                            {isRevealed ? 'Hide' : 'Reveal'}
                          </Button>
                        ) : null}
                        {isRevealed && decoded ? (
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={() => copyValue(k, decoded.ok ? decoded.text : raw)}
                            title={decoded.ok ? 'Copy decoded value' : 'Copy base64 value (binary content)'}
                          >
                            {copied === k ? 'Copied' : 'Copy'}
                          </Button>
                        ) : null}
                      </div>
                    </div>
                    {isRevealed && decoded ? (
                      <pre className="max-h-40 overflow-auto rounded-lg border border-edge-default bg-surface-sunken p-2 font-mono text-[11px] leading-relaxed text-content">
                        {decoded.ok ? decoded.text : `${raw}  (binary — showing base64)`}
                      </pre>
                    ) : (
                      <div className="flex items-center gap-2 rounded-lg bg-surface-sunken px-2 py-1.5">
                        <span className="font-mono text-xs tracking-widest text-content-subtle">
                          ••••••••••••
                        </span>
                        <span className="text-[10px] text-content-subtle">
                          {Math.ceil((raw.length * 3) / 4)} bytes
                        </span>
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          </>
        )}
      </CardBody>
    </Card>
  )
}

/* ───── composed resources (with live health) ───── */

interface RefHealth {
  state: StatusKind
  label: string
}

function ComposedResourcesSection({ xr, cluster }: { xr: XR; cluster?: string }) {
  const refs = composedRefs(xr)

  // One cached discovery pass maps each ref's apiVersion+kind to its plural
  // resource so we can GET it. Best-effort only — never blocks the list.
  const discoveryQ = useQuery({
    queryKey: ['k8s', 'discovery', cluster ?? '-'],
    queryFn: () => kube.discovery({ cluster }),
    staleTime: 300_000,
    retry: false,
    enabled: refs.length > 0,
  })

  const refsKey = refs
    .map((r) => `${r.apiVersion ?? ''}|${r.kind ?? ''}|${r.namespace ?? ''}|${r.name ?? ''}`)
    .join(',')

  const healthQ = useQuery({
    // Keyed on the parent's resourceVersion: Crossplane rewrites the XR's
    // status whenever a composed resource's readiness moves, and the drawer
    // watches the XR — so this re-reads the N composed objects exactly when
    // that happens, instead of N GETs on a timer.
    queryKey: ['platform', 'xr-refs-health', xr.metadata.uid ?? xr.metadata.name, refsKey, (xr.metadata as { resourceVersion?: string }).resourceVersion ?? '-', cluster ?? '-'],
    enabled: refs.length > 0 && Boolean(discoveryQ.data),
    placeholderData: (prev) => prev,
    staleTime: 5 * 60_000,
    retry: false,
    queryFn: async (): Promise<Array<RefHealth | null>> => {
      const resources = discoveryQ.data?.resources ?? []
      // Cap the fan-out so a huge composition can't hammer the apiserver.
      const capped = refs.slice(0, 25)
      const results = await Promise.all(
        capped.map(async (ref): Promise<RefHealth | null> => {
          if (!ref.apiVersion || !ref.kind || !ref.name) return null
          const match = resources.find(
            (r) => !r.subresource && r.kind === ref.kind && r.groupVersion === ref.apiVersion,
          )
          if (!match) return null
          try {
            const obj = await kube.get<XR>(
              { group: match.group, version: match.version, resource: match.name, namespaced: match.namespaced },
              match.namespaced ? (ref.namespace ?? xr.metadata.namespace) : undefined,
              ref.name,
              { cluster },
            )
            if (obj.metadata?.deletionTimestamp) return { state: 'paused', label: 'Deleting' }
            const conds = obj.status?.conditions ?? []
            const cond =
              conds.find((c) => c.type === 'Ready') ??
              conds.find((c) => c.type === 'Healthy') ??
              conds.find((c) => c.type === 'Available') ??
              conds.find((c) => c.type === 'Synced')
            if (!cond) return null // no convention to read — stay honest, show nothing
            if (cond.status === 'True') return { state: 'healthy', label: cond.type }
            if (cond.status === 'False') return { state: 'degraded', label: cond.reason ?? `Not ${cond.type.toLowerCase()}` }
            return { state: 'unknown', label: cond.reason ?? 'Unknown' }
          } catch {
            // RBAC denial / not found / transient — silently omit health.
            return null
          }
        }),
      )
      // Anything past the cap gets no health, honestly.
      return [...results, ...refs.slice(25).map(() => null)]
    },
  })

  if (!refs.length) return null
  const health = healthQ.data ?? []

  return (
    <ComposedResourcesCard
      xr={xr}
      refs={refs}
      health={health}
      fetching={healthQ.isFetching}
      discovery={discoveryQ.data?.resources ?? []}
      cluster={cluster}
    />
  )
}

interface DiscoveryResource {
  group: string
  version: string
  name: string
  kind: string
  groupVersion: string
  namespaced: boolean
  subresource?: boolean
}

/** Resolve a composed-resource ref to its GVR via the discovery map. */
function resolveRefGvr(
  ref: ResourceRef,
  discovery: DiscoveryResource[],
): { gvr: k8s.GVR; namespace?: string } | null {
  const match = discovery.find(
    (r) => !r.subresource && r.kind === ref.kind && r.groupVersion === ref.apiVersion,
  )
  if (!match) return null
  return {
    gvr: { group: match.group, version: match.version, resource: match.name, namespaced: match.namespaced },
    namespace: match.namespaced ? ref.namespace : undefined,
  }
}

/**
 * Composed-resources card with a Graph ⇄ List toggle. The graph is a live
 * composition topology (the composite → every managed resource it created,
 * coloured by real health); the list is the compact per-resource breakdown.
 * Both read the same discovered health data, so the toggle is free.
 */
function ComposedResourcesCard({
  xr,
  refs,
  health,
  fetching,
  discovery,
  cluster,
}: {
  xr: XR
  refs: ResourceRef[]
  health: Array<RefHealth | null>
  fetching: boolean
  discovery: DiscoveryResource[]
  cluster?: string
}) {
  const [view, setView] = useState<'graph' | 'list'>('graph')
  const [selected, setSelected] = useState<number | null>(null)
  const toggle = (i: number) => setSelected((s) => (s === i ? null : i))
  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <div className="text-sm font-semibold text-content">Composed resources</div>
            <span className="rounded-full bg-surface-sunken px-1.5 py-0.5 font-mono text-[11px] text-content-subtle">
              {refs.length}
            </span>
            {fetching ? <Spinner size={11} /> : null}
          </div>
          <div className={segmentedTrackClass}>
            {(['graph', 'list'] as const).map((v) => (
              <button
                key={v}
                type="button"
                aria-pressed={view === v}
                onClick={() => setView(v)}
                className={segmentClass(view === v, { size: 'sm', className: 'capitalize' })}
              >
                {v}
              </button>
            ))}
          </div>
        </div>
      </CardHeader>
      <CardBody>
        {view === 'graph' ? (
          <CompositionGraph xr={xr} refs={refs} health={health} selected={selected} onSelect={toggle} />
        ) : (
          <ul className="divide-y divide-edge-subtle">
            {refs.map((r, i) => (
              <li key={i}>
                <button
                  type="button"
                  onClick={() => toggle(i)}
                  className={cn(
                    'flex w-full items-center justify-between gap-3 rounded-md px-1.5 py-2 text-left text-sm transition-colors hover:bg-surface-sunken',
                    selected === i && 'bg-surface-sunken',
                  )}
                >
                  <div className="min-w-0">
                    <div className="truncate font-medium text-content">
                      {r.kind}/{r.name}
                    </div>
                    <div className="text-[11px] font-mono text-content-muted">
                      {r.apiVersion}
                      {r.namespace ? ` · ${r.namespace}` : ''}
                    </div>
                  </div>
                  {health[i] ? (
                    <StatusBadge kind={health[i]!.state}>{health[i]!.label}</StatusBadge>
                  ) : null}
                </button>
              </li>
            ))}
          </ul>
        )}
        {selected != null && refs[selected] ? (
          <ComposedResourceInspector
            refItem={refs[selected]}
            discovery={discovery}
            cluster={cluster}
            onClose={() => setSelected(null)}
          />
        ) : null}
      </CardBody>
    </Card>
  )
}

/**
 * Live inspector for one composed (managed) resource — fetched on demand
 * through the per-user gateway. Shows real conditions, key status fields, age,
 * and the exact GVR. Honest states: RBAC-denied / not-found / unresolvable GVR
 * each say so rather than guessing.
 */
function ComposedResourceInspector({
  refItem,
  discovery,
  cluster,
  onClose,
}: {
  refItem: ResourceRef
  discovery: DiscoveryResource[]
  cluster?: string
  onClose(): void
}) {
  const resolved = useMemo(() => resolveRefGvr(refItem, discovery), [refItem, discovery])

  const inspectKey = ['platform', 'composed-inspect', cluster ?? '-', refItem.apiVersion, refItem.kind, refItem.namespace ?? '', refItem.name]
  const inspectInterval = useLiveRefetch(
    resolved && refItem.name
      ? watchOf(resolved.gvr, { namespace: resolved.namespace, fieldSelector: `metadata.name=${refItem.name}`, cluster })
      : null,
    [inspectKey],
    POLL_FLOOR_MS,
    Boolean(resolved && refItem.name),
  )
  const q = useQuery({
    queryKey: inspectKey,
    enabled: Boolean(resolved && refItem.name),
    refetchInterval: inspectInterval,
    retry: false,
    queryFn: () =>
      kube.get<XR>(resolved!.gvr, resolved!.namespace, refItem.name!, { cluster }) as Promise<XR>,
  })

  const obj = q.data
  const conds = obj?.status?.conditions ?? []

  return (
    <div className="mt-3 rounded-lg bg-brand-50/40 dark:bg-brand-500/5 p-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="truncate text-sm font-semibold text-content">
            {refItem.kind}/{refItem.name}
          </div>
          <div className="truncate text-[11px] font-mono text-content-subtle">
            {refItem.apiVersion}
            {refItem.namespace ? ` · ${refItem.namespace}` : ''}
            {obj?.metadata?.creationTimestamp ? ` · ${age(obj.metadata.creationTimestamp)}` : ''}
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close inspector"
          className="shrink-0 rounded-md p-1 text-content-subtle transition-colors hover:bg-surface-sunken hover:text-content"
        >
          <IconClose />
        </button>
      </div>

      {!resolved ? (
        <p className="mt-2 text-[12px] text-content-muted">
          This resource type isn’t discoverable on the cluster (no matching served API), so it
          can’t be inspected here.
        </p>
      ) : q.isLoading ? (
        <div className="mt-2 flex items-center gap-2 text-[12px] text-content-muted">
          <Spinner size={12} /> loading…
        </div>
      ) : q.isError ? (
        <p className="mt-2 text-[12px] text-content-muted">
          Couldn’t read this resource ({(q.error as { status?: number })?.status === 403
            ? 'not authorized'
            : (q.error as { status?: number })?.status === 404
              ? 'not found — it may still be provisioning'
              : 'unavailable'}
          ).
        </p>
      ) : conds.length ? (
        <ul className="mt-2 space-y-1.5">
          {conds.map((c, i) => (
            <li key={i} className="flex items-start justify-between gap-3 text-[12px]">
              <div className="min-w-0">
                <span className="font-medium text-content">{c.type}</span>
                {c.reason ? (
                  <span className="ml-1.5 font-mono text-[11px] text-content-subtle">{c.reason}</span>
                ) : null}
                {c.message ? (
                  <div className="truncate text-[11px] text-content-muted" title={c.message}>
                    {c.message}
                  </div>
                ) : null}
              </div>
              {conditionStatusBadge(c)}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-[12px] text-content-muted">
          No conditions reported yet — this resource doesn’t publish status conditions.
        </p>
      )}
    </div>
  )
}

interface ResourceRef {
  apiVersion?: string
  kind?: string
  name?: string
  namespace?: string
}

/** Health-state → a concrete colour usable in SVG (theme-agnostic, legible on both). */
function refStateColor(state: RefHealth['state'] | undefined): string {
  switch (state) {
    case 'healthy':
      return '#10b981'
    case 'degraded':
      return '#f43f5e'
    case 'unknown':
      return '#f59e0b'
    case 'paused':
      return '#64748b'
    default:
      return '#94a3b8'
  }
}

/**
 * Live composition topology. The composite sits at the left; each managed
 * resource it created fans out on the right, connected by a curved edge and
 * coloured by its real health. Nodes are theme-aware HTML (absolute-positioned)
 * over an SVG edge layer, so it reads correctly in light + dark. Horizontally
 * scrolls on narrow drawers; caps at 25 nodes like the underlying health query.
 */
function CompositionGraph({
  xr,
  refs,
  health,
  selected,
  onSelect,
}: {
  xr: XR
  refs: ResourceRef[]
  health: Array<RefHealth | null>
  selected?: number | null
  onSelect?: (i: number) => void
}) {
  const shown = refs.slice(0, 25)
  const rowH = 54
  const nodeW = 208
  const nodeH = 42
  const rootX = 4
  const childX = 272
  const width = childX + nodeW + 4
  const height = Math.max(shown.length * rowH + 12, nodeH + 24)
  const rootMidY = height / 2
  const rootReady = findCondition(xr, 'Ready')
  const rootState: RefHealth['state'] =
    rootReady?.status === 'True' ? 'healthy' : rootReady?.status === 'False' ? 'degraded' : 'unknown'

  return (
    <div className="overflow-x-auto">
      <div className="relative" style={{ width, height }}>
        <svg className="absolute inset-0" width={width} height={height} aria-hidden>
          {shown.map((_, i) => {
            const cy = i * rowH + 6 + nodeH / 2
            const x1 = rootX + nodeW
            const x2 = childX
            const mx = (x1 + x2) / 2
            return (
              <path
                key={i}
                d={`M${x1},${rootMidY} C${mx},${rootMidY} ${mx},${cy} ${x2},${cy}`}
                fill="none"
                stroke={refStateColor(health[i]?.state)}
                strokeWidth={1.5}
                strokeOpacity={0.65}
              />
            )
          })}
        </svg>
        <GraphNode
          left={rootX}
          top={rootMidY - nodeH / 2}
          width={nodeW}
          kind={xr.kind}
          name={xr.metadata.name}
          state={rootState}
          label={rootReady?.status === 'True' ? 'Ready' : rootReady?.reason ?? 'Reconciling'}
          root
        />
        {shown.map((r, i) => (
          <GraphNode
            key={i}
            left={childX}
            top={i * rowH + 6}
            width={nodeW}
            kind={r.kind ?? '—'}
            name={r.name ?? '—'}
            sub={r.apiVersion}
            state={health[i]?.state}
            label={health[i]?.label}
            selected={selected === i}
            onClick={onSelect ? () => onSelect(i) : undefined}
          />
        ))}
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-edge-subtle pt-2.5">
        {([
          ['healthy', 'Healthy'],
          ['degraded', 'Degraded'],
          ['unknown', 'Unknown'],
          ['paused', 'Deleting'],
        ] as const).map(([state, label]) => {
          const count = health.filter((h) => h?.state === state).length
          if (count === 0) return null
          return (
            <span key={state} className="inline-flex items-center gap-1.5 text-[11px] text-content-muted">
              <span className="h-2 w-2 rounded-full" style={{ backgroundColor: refStateColor(state) }} />
              {count} {label.toLowerCase()}
            </span>
          )
        })}
        {refs.length > shown.length ? (
          <span className="text-[11px] text-content-subtle">+{refs.length - shown.length} more not shown</span>
        ) : null}
      </div>
    </div>
  )
}

function GraphNode({
  left,
  top,
  width,
  kind,
  name,
  sub,
  state,
  label,
  root,
  selected,
  onClick,
}: {
  left: number
  top: number
  width: number
  kind: string
  name: string
  sub?: string
  state?: RefHealth['state']
  label?: string
  root?: boolean
  selected?: boolean
  onClick?: () => void
}) {
  const color = refStateColor(state)
  const cls = cn(
    'absolute flex flex-col justify-center gap-0.5 rounded-lg border bg-surface-raised px-2.5 py-1.5 text-left shadow-sm transition-colors',
    root ? 'border-brand-300 dark:border-brand-500/40 ring-1 ring-brand-500/20' : 'border-edge-default',
    onClick && 'cursor-pointer hover:border-edge-strong focus-visible:outline-2 focus-visible:outline-brand-500',
    selected && 'ring-2 ring-brand-500/50',
  )
  const style = { left, top, width, borderLeftColor: color, borderLeftWidth: 3 } as const
  const title = `${kind}/${name}${label ? ` · ${label}` : ''}`
  const inner = (
    <>
      <div className="flex items-center gap-1.5">
        <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: color }} />
        <span className="truncate text-xs font-semibold text-content">{name}</span>
      </div>
      <div className="truncate pl-3 text-[10px] font-mono text-content-subtle">
        {root ? 'composite · ' : ''}
        {kind}
        {sub ? ` · ${sub.split('/').pop()}` : ''}
      </div>
    </>
  )
  return onClick ? (
    <button type="button" onClick={onClick} className={cls} style={style} title={title} aria-pressed={selected}>
      {inner}
    </button>
  ) : (
    <div className={cls} style={style} title={title}>
      {inner}
    </div>
  )
}

/* ───── events ───── */

interface KubeEventObj {
  metadata: { name: string; namespace?: string; uid?: string; creationTimestamp?: string }
  type?: string
  reason?: string
  message?: string
  count?: number
  firstTimestamp?: string
  lastTimestamp?: string
  eventTime?: string
  source?: { component?: string }
  reportingComponent?: string
}

function eventTime(e: KubeEventObj): string | undefined {
  return e.lastTimestamp ?? e.eventTime ?? e.firstTimestamp ?? e.metadata.creationTimestamp
}

function EventsSection({ xr, cluster }: { xr: XR; cluster?: string }) {
  const name = xr.metadata.name
  const ns = xr.metadata.namespace
  const selector = [
    `involvedObject.name=${name}`,
    ...(xr.metadata.uid ? [`involvedObject.uid=${xr.metadata.uid}`] : []),
  ].join(',')

  const eventsKey = ['platform', 'xr-events', ns ?? '-', name, xr.metadata.uid ?? '-', cluster ?? '-']
  const eventsQ = useQuery({
    queryKey: eventsKey,
    // Namespaced claims → the claim's namespace. Cluster-scoped XRs → search
    // events across all namespaces (the apiserver records them in one).
    queryFn: () =>
      kube
        .list<KubeEventObj>(GVRS.events, { namespace: ns, fieldSelector: selector, cluster })
        .then((l) => l.items),
    // Same namespace + field selector as the list: a small, quiet watch.
    refetchInterval: useLiveRefetch(watchOf(GVRS.events, { namespace: ns, fieldSelector: selector, cluster }), [eventsKey], POLL_FLOOR_MS),
    retry: false,
  })

  const events = useMemo(
    () =>
      [...(eventsQ.data ?? [])].sort((a, b) => {
        const ta = eventTime(a) ?? ''
        const tb = eventTime(b) ?? ''
        return tb.localeCompare(ta) // newest first
      }),
    [eventsQ.data],
  )

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between">
          <div className="text-sm font-semibold text-content">Events</div>
          {events.length ? (
            <span className="text-xs text-content-subtle">{events.length}</span>
          ) : null}
        </div>
      </CardHeader>
      <CardBody>
        {eventsQ.isLoading ? (
          <div className="flex items-center gap-2 text-[12px] text-content-muted">
            <Spinner size={14} /> Loading events…
          </div>
        ) : eventsQ.isError ? (
          <p className="text-[12px] text-content-muted">
            Couldn't load events: {(eventsQ.error as Error).message}
          </p>
        ) : !events.length ? (
          <p className="text-[12px] text-content-muted">No events recorded for this resource.</p>
        ) : (
          <ul className="divide-y divide-edge-subtle">
            {events.map((e) => (
              <li key={e.metadata.uid ?? e.metadata.name} className="flex items-start gap-3 px-1 py-2 text-sm">
                <StatusBadge kind={e.type === 'Warning' ? 'degraded' : 'info'}>
                  {e.reason ?? e.type ?? 'Event'}
                </StatusBadge>
                <div className="min-w-0 flex-1">
                  <div className="break-words text-xs text-content">{e.message ?? '—'}</div>
                  <div className="mt-0.5 text-[11px] text-content-subtle">
                    {eventTime(e) ? `${age(eventTime(e))} ago` : ''}
                    {e.count && e.count > 1 ? ` · ×${e.count}` : ''}
                    {e.source?.component || e.reportingComponent
                      ? ` · ${e.source?.component ?? e.reportingComponent}`
                      : ''}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </CardBody>
    </Card>
  )
}

/* ───── helpers + atoms ───── */

type StateFilter = 'all' | 'ready' | 'progressing' | 'attention' | 'paused' | 'deleting'

const STATE_FILTER_STATES: Record<StateFilter, XrState[]> = {
  all: [],
  ready: ['ready'],
  progressing: ['progressing'],
  attention: ['stuck', 'failing'],
  paused: ['paused'],
  deleting: ['deleting'],
}

function CountTile({
  label,
  value,
  tone,
  active,
  onClick,
}: {
  label: string
  value: number
  tone?: StatusKind
  active: boolean
  onClick(): void
}) {
  const valueCls = tone === 'healthy'
    ? 'text-emerald-700 dark:text-emerald-300'
    : tone === 'degraded'
      ? 'text-rose-700 dark:text-rose-300'
      : tone === 'paused'
        ? 'text-amber-700 dark:text-amber-300'
        : 'text-content'
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        'rounded-xl border bg-surface-raised px-3 py-2.5 text-left shadow-sm transition-colors',
        active ? 'border-brand-400 ring-1 ring-brand-400 dark:border-brand-500/60 dark:ring-brand-500/60' : 'border-edge-default hover:border-edge-strong',
      )}
    >
      <div className="text-[10px] font-semibold uppercase tracking-[0.08em] text-content-subtle">{label}</div>
      <div className={cn('mt-1 font-mono text-[20px] font-semibold tabular-nums leading-none', valueCls)}>{value}</div>
    </button>
  )
}

/**
 * A row's write actions, each asked for on its own object: Clone is a create
 * in the row's namespace, Delete a delete of the row itself.
 */
function XrRowMutations({
  gvr,
  xr,
  singular,
  onClone,
  onDelete,
}: {
  gvr: k8s.GVR
  xr: XR
  singular: string
  onClone(): void
  onDelete(): void
}) {
  const canClone = useCan(canResource(gvr, 'create', { namespace: xr.metadata.namespace }))
  const canDelete = useCan(
    canResource(gvr, 'delete', { namespace: xr.metadata.namespace, name: xr.metadata.name }),
  )
  return (
    <>
      {canClone ? (
        <RowBtn title={`Provision a copy of ${xr.metadata.name}`} onClick={onClone}>
          Clone
        </RowBtn>
      ) : null}
      {canDelete && !xr.metadata.deletionTimestamp && !isProtected(xr) ? (
        <RowBtn title={`Delete this ${singular.toLowerCase()}`} danger onClick={onDelete}>
          Delete
        </RowBtn>
      ) : null}
    </>
  )
}

function RowBtn({ title, onClick, danger = false, children }: { title: string; onClick(): void; danger?: boolean; children: React.ReactNode }) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      className={cn(
        'rounded-md border px-2 py-1 text-[11px] font-medium transition-colors',
        danger
          ? 'border-edge-default text-rose-700 hover:bg-rose-50 dark:text-rose-300 dark:hover:bg-rose-500/10'
          : 'border-edge-default text-content-muted hover:border-edge-strong hover:text-content',
      )}
    >
      {children}
    </button>
  )
}

/** Inline confirmation — a delete here tears down real infrastructure. */
function ConfirmDelete({ what, onCancel, onConfirm }: { what: string; onCancel(): void; onConfirm(): void }) {
  // Registers as the top overlay, so Esc cancels this — not the drawer under it.
  const boxRef = useRef<HTMLDivElement>(null)
  useOverlayDismiss(true, onCancel, { focusRef: boxRef })
  return createPortal(
    <div className="fixed inset-0 z-[70] flex items-center justify-center p-4" role="alertdialog" aria-modal="true">
      <button type="button" aria-label="Cancel" className="fixed inset-0 bg-scrim/40" onClick={onCancel} />
      <div ref={boxRef} tabIndex={-1} className="relative w-full max-w-md rounded-2xl border border-edge-default bg-surface-raised p-5 shadow-2xl outline-none">
        <h3 className="text-sm font-semibold text-content">Delete {what}?</h3>
        <p className="mt-1.5 text-[13px] text-content-muted">
          Crossplane will deprovision everything this claim composed. This cannot be undone.
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <Button size="sm" variant="secondary" onClick={onCancel}>
            Cancel
          </Button>
          <Button size="sm" variant="danger" onClick={onConfirm}>
            Delete
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  )
}

function conditionBadge(xr: XR, type: 'Ready' | 'Synced') {
  const c = findCondition(xr, type)
  if (!c) return <StatusBadge kind="unknown">—</StatusBadge>
  const kind: StatusKind = c.status === 'True' ? 'healthy' : c.status === 'False' ? 'degraded' : 'info'
  return (
    <div title={c.message} className="inline-flex">
      <StatusBadge kind={kind}>{c.status === 'True' ? type : (c.reason ?? type)}</StatusBadge>
    </div>
  )
}

/**
 * Badge for a single condition already in hand (the composed-resource drill-in
 * lists every condition). Previously this called `conditionBadge(c)` with the
 * condition as if it were an XR, so every row rendered "—".
 */
function conditionStatusBadge(c: { status: string }) {
  const kind: StatusKind = c.status === 'True' ? 'healthy' : c.status === 'False' ? 'degraded' : 'unknown'
  return <StatusBadge kind={kind}>{c.status}</StatusBadge>
}

function findCondition(xr: XR, type: string) {
  return (xr.status?.conditions ?? []).find((c) => c.type === type)
}

function formatSpecValue(v: unknown): React.ReactNode {
  if (v === undefined || v === null) return '—'
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v)
  return (
    <code className="font-mono text-xs">{JSON.stringify(v)}</code>
  )
}

function renderTags(map: Record<string, string> | undefined, max = 6) {
  if (!map) return <span className="text-content-subtle">—</span>
  const entries = Object.entries(map)
  if (!entries.length) return <span className="text-content-subtle">—</span>
  const shown = entries.slice(0, max)
  return (
    <div className="flex flex-wrap justify-end gap-1">
      {shown.map(([k, v]) => (
        <code
          key={k}
          title={`${k}=${v}`}
          className="max-w-[20rem] truncate rounded bg-surface-sunken px-1.5 py-0.5 text-[11px] text-content-muted"
        >
          {k}={v}
        </code>
      ))}
      {entries.length > max ? (
        <span className="text-[11px] text-content-subtle">+{entries.length - max}</span>
      ) : null}
    </div>
  )
}

function StatusTile({
  label,
  badge,
  message,
}: {
  label: string
  badge: React.ReactNode
  message?: string
}) {
  return (
    <div className="rounded-xl border border-edge-default bg-surface-raised p-4 shadow-sm">
      <div className="flex items-center justify-between gap-2">
        <div className="text-xs font-medium uppercase tracking-wide text-content-subtle">
          {label}
        </div>
        {badge}
      </div>
      {message ? (
        <div className="mt-2 line-clamp-3 text-xs text-content-muted">{message}</div>
      ) : null}
    </div>
  )
}

function SpecRow({
  label,
  value,
  mono,
}: {
  label: string
  value: React.ReactNode
  mono?: boolean
}) {
  return (
    <div className="flex items-start justify-between gap-4 py-2 first:pt-0 last:pb-0">
      <span className="shrink-0 text-xs font-medium uppercase tracking-wide text-content-subtle">
        {label}
      </span>
      <span className={cn('min-w-0 break-words text-right text-sm text-content', mono && 'break-all font-mono text-xs')}>
        {value}
      </span>
    </div>
  )
}

function IconClose() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.25"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  )
}
