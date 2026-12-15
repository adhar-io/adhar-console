import { EmptyState, Spinner, type Column, type XrFamily } from '@adhar/shell-ui'
import { XrList, type XR, type XrKindConfig } from './xr-list.tsx'
import { ResourcePlaybooks } from '../components/resource-playbooks.tsx'
import { useXrds, type XrdInfo } from '../data/xrds.ts'
import { isManaged } from '../data/managed-kinds.ts'
import { age } from '../data/format.ts'
import { inAppLink, platformHref } from '../data/nav.ts'
import { columnsFor, columnValue, formatColumnValue, sectionForXrd, type XrColumn } from '../data/xr-registry.ts'

/**
 * Schema-driven registration for every Adhar Platform Crossplane composite.
 *
 * The create form's field set **and** the apply payload are generated from the
 * live CompositeResourceDefinition on the cluster (see `../data/xrds.ts`), so
 * they can never drift from the real XRD — which is what caused server-side
 * apply to fail with `field not declared in schema`. Category, label and
 * description come from shell-ui's `XR_SECTIONS` (via `sectionForXrd`, which
 * derives them for a kind the registry does not name) and the list's extra
 * columns from `columnsFor` (curated, else the XRD's printer columns). All this
 * file adds is a glyph and the connection-secret convention per kind.
 *
 * `XrListForKind` resolves a kind against the live XRDs and hands a fully
 * schema-derived {@link XrKindConfig} to the generic `<XrList/>`. The section
 * views below are thin wrappers over it, keyed by the XR's plural resource.
 */

/** An Adhar Resources category — the sidebar's, so the catalog and the pages agree. */
export type FamilyId = XrFamily

/** Glyph id — mapped to an SVG in `catalog.tsx`. */
export type GlyphId =
  | 'app'
  | 'bolt'
  | 'route'
  | 'git'
  | 'database'
  | 'zap'
  | 'archive'
  | 'radio'
  | 'layers'
  | 'waves'
  | 'compass'
  | 'globe'
  | 'scale'
  | 'file'
  | 'shield'
  | 'certificate'
  | 'key'
  | 'gauge'
  | 'eye'
  | 'coins'
  | 'network'
  | 'cluster'

export interface Curation {
  icon: GlyphId
  /** How to locate the claim's connection Secret (see XrKindConfig). */
  connectionSecret?: { nameFromSpec?: string; nameTemplate?: string }
}

/**
 * Per-kind glyph and connection-Secret convention. Field sets are NOT here —
 * they come from the live XRD schema — and neither are category, label or
 * description (shell-ui `XR_SECTIONS`). A kind not listed gets the generic
 * glyph and no connection Secret.
 */
export const CURATION: Record<string, Curation> = {
  Application: { icon: 'app' },
  Service: { icon: 'app' },
  Pipeline: { icon: 'git' },
  GitOps: { icon: 'git' },
  Release: { icon: 'route' },
  Scale: { icon: 'gauge' },
  Function: { icon: 'bolt' },
  Webhook: { icon: 'bolt' },
  BatchJob: { icon: 'layers' },
  DurableWorker: { icon: 'bolt' },
  TemporalNamespace: { icon: 'layers' },
  Model: { icon: 'zap' },
  AgentWorkload: { icon: 'app' },
  Database: {
    icon: 'database',
    connectionSecret: { nameFromSpec: 'writeConnectionSecretToRef.name', nameTemplate: '<name>-conn' },
  },
  NoSqlDatabase: { icon: 'database' },
  GraphDatabase: { icon: 'database' },
  Cache: { icon: 'zap', connectionSecret: { nameTemplate: '<name>-cache' } },
  Bucket: { icon: 'archive', connectionSecret: { nameTemplate: '<name>-bucket' } },
  Table: { icon: 'layers', connectionSecret: { nameTemplate: '<name>-table' } },
  Topic: { icon: 'radio', connectionSecret: { nameTemplate: '<name>-topic' } },
  Queue: { icon: 'waves', connectionSecret: { nameTemplate: '<name>-queue' } },
  Repository: { icon: 'git', connectionSecret: { nameTemplate: '<name>-repository' } },
  Storage: {
    icon: 'archive',
    connectionSecret: { nameFromSpec: 'writeConnectionSecretToRef.name', nameTemplate: '<name>-conn' },
  },
  Messaging: {
    icon: 'radio',
    connectionSecret: { nameFromSpec: 'writeConnectionSecretToRef.name', nameTemplate: '<name>-conn' },
  },
  Search: { icon: 'compass', connectionSecret: { nameTemplate: '<name>-admin-credentials' } },
  Vector: { icon: 'layers', connectionSecret: { nameTemplate: '<name>-api-key' } },
  Secret: { icon: 'key' },
  SecretRotation: { icon: 'key' },
  BackupPolicy: { icon: 'archive' },
  Restore: { icon: 'archive' },
  Network: { icon: 'network' },
  Health: { icon: 'eye' },
  Metrics: { icon: 'gauge' },
  Logging: { icon: 'waves' },
  Trace: { icon: 'waves' },
  CostTracker: { icon: 'coins' },
  Environment: { icon: 'shield' },
  Project: { icon: 'shield' },
  Organisation: { icon: 'shield' },
  Team: { icon: 'shield' },
  Cluster: { icon: 'cluster' },
  PlatformConfig: { icon: 'file' },
  CompliancePolicy: { icon: 'shield' },
  AuthStack: { icon: 'key' },
}

export function curationFor(kind: string): Curation {
  return CURATION[kind] ?? { icon: 'file' }
}

/**
 * A kind's extra list columns as table columns — {@link columnsFor} decides
 * which (a Model's served names, engine, phase and node; any other kind's
 * printer columns), this only renders them.
 */
export function extraColumnsFor(info: XrdInfo): Column<XR>[] {
  return columnsFor(info).map((c: XrColumn): Column<XR> => ({
    key: c.key,
    header: c.header,
    value: (r) => formatColumnValue(columnValue(r, c)),
    cell: (r) => {
      const v = columnValue(r, c)
      const text = formatColumnValue(v)
      if (!text) return <span className="text-content-subtle">—</span>
      if (c.type === 'date' && typeof v === 'string') {
        return <span className="text-xs text-content-muted" title={v}>{age(v)}</span>
      }
      return (
        <span
          className={c.mono ? 'block max-w-[18rem] truncate font-mono text-xs text-content-muted' : 'text-xs text-content'}
          title={text}
        >
          {text}
        </span>
      )
    },
  }))
}

/**
 * Build a fully schema-derived {@link XrKindConfig} from a discovered XRD plus
 * its presentation curation. The form fields + apply shape come from the XRD; a
 * matching drawer "Spec" view is generated from the same fields (paths honour
 * whether values live under `spec.parameters`).
 */
/**
 * Inputs a kind's form must not offer, because something above it owns them.
 * Environments belong to the PROJECT: every application of a project is
 * deployed into the project's dev → test → prod, so an Application form that
 * offered its own `environments` invited per-app overrides the platform no
 * longer supports. Existing values are read and carried through edits.
 */
export const PROJECT_MANAGED_FIELDS: Record<string, { keys: string[]; note: string }> = {
  Application: {
    keys: ['environments'],
    note: "Environments come from the application's project — every application in a project is deployed to the project's dev → test → prod. Change them in Platform → Projects.",
  },
}

export function configFromXrd(info: XrdInfo): XrKindConfig {
  const cur = curationFor(info.kind)
  // An operator's kind (CNPG `Cluster`, …) is not the XR of the same plural.
  const managedKind = isManaged(info) ? info : undefined
  const section = managedKind ? undefined : sectionForXrd(info)
  const managed = PROJECT_MANAGED_FIELDS[info.kind]
  const fields = managed ? info.fields.filter((f) => !managed.keys.includes(f.key)) : info.fields
  const singular = info.humanSingular
  const specFields = fields.slice(0, 12).map((f) => ({
    key: info.parametersMode ? `parameters.${f.key}` : f.key,
    label: f.label,
    mono: f.mono,
  }))
  return {
    gvr: info.gvr,
    kind: info.kind,
    singular,
    plural: section?.label ?? info.humanPlural,
    description: section?.description ?? managedKind?.managedDescription ?? `${info.kind} — operator-managed.`,
    docsHref: 'https://docs.adhar.io/platform',
    formFields: fields,
    ...(managed ? { preservedKeys: managed.keys, formNote: managed.note } : {}),
    specFields,
    extraColumns: managedKind ? undefined : extraColumnsFor(info),
    connectionSecret: cur.connectionSecret,
    parametersMode: info.parametersMode,
    supportsCompositionSelector: info.supportsCompositionSelector,
    compositionSelectorRequired: info.compositionSelectorRequired,
  }
}

/**
 * Resolve a kind against the live XRDs (by plural resource, kind, or singular)
 * and render the generic `<XrList/>` with a schema-derived config. Honest
 * states while discovery is loading and when the XRD isn't installed.
 */
export function XrListForKind({
  resource,
  kind,
  label: displayLabel,
  namespace,
}: {
  /** Display name for the "not installed" state, e.g. `Vector Stores`. */
  label?: string
  /** XR plural resource, e.g. `databases`. */
  resource?: string
  /** XR kind, e.g. `Database`. */
  kind?: string
  namespace?: string
}) {
  const xrdsQ = useXrds()

  if (xrdsQ.isLoading) {
    return (
      <div className="flex items-center gap-2 py-10 text-sm text-content-muted">
        <Spinner size={16} /> Discovering Adhar Resources…
      </div>
    )
  }

  const info = (xrdsQ.data ?? []).find(
    (x) =>
      (resource && x.plural === resource) ||
      (kind && x.kind === kind) ||
      (resource && x.humanSingular.toLowerCase() === resource.toLowerCase()),
  )

  if (!info) {
    const label = kind ?? resource ?? 'This resource'
    return (
      <EmptyState
        title={displayLabel ? `${displayLabel} isn’t installed on this cluster` : `${label} not installed`}
        description={
          <>
            No <code className="font-mono">CompositeResourceDefinition</code> for{' '}
            <code className="font-mono">{label}</code> is registered on this cluster. Install the
            Adhar Platform Crossplane stack to provision it, or browse the{' '}
            <a
              className="text-brand-700 underline hover:text-brand-800 dark:text-brand-300 dark:hover:text-brand-200"
              {...inAppLink(platformHref('catalog'))}
            >
              Adhar Resources catalog
            </a>{' '}
            for what is available.
          </>
        }
      />
    )
  }

  return (
    <div className="space-y-4">
      <XrList config={configFromXrd(info)} namespace={namespace} />
      <ResourcePlaybooks
        kind={info.kind}
        namespace={namespace}
        docsPath={`resources/${info.plural}`}
      />
    </div>
  )
}

/* ───── section views (thin wrappers, keyed by live XR plural resource) ─────
 *
 * These map the legacy platform section ids to live XRDs. Kinds that aren't
 * installed on the cluster render an honest "not installed" state via
 * <XrListForKind/>. The Adhar Resources catalog (catalog.tsx) is the dynamic,
 * complete registry of every discovered XRD.
 */

export function ApplicationsView({ namespace }: { namespace?: string }) {
  return <XrListForKind resource="applications" namespace={namespace} />
}
export function DatabasesView({ namespace }: { namespace?: string }) {
  return <XrListForKind resource="databases" namespace={namespace} />
}
export function DataPipelinesView({ namespace }: { namespace?: string }) {
  return <XrListForKind resource="datapipelines" namespace={namespace} />
}
export function PipelinesView({ namespace }: { namespace?: string }) {
  return <XrListForKind resource="pipelines" namespace={namespace} />
}
export function RoutesView({ namespace }: { namespace?: string }) {
  return <XrListForKind resource="routes" namespace={namespace} />
}
export function CachesView({ namespace }: { namespace?: string }) {
  return <XrListForKind resource="caches" namespace={namespace} />
}
export function BucketsView({ namespace }: { namespace?: string }) {
  return <XrListForKind resource="buckets" namespace={namespace} />
}
export function TopicsView({ namespace }: { namespace?: string }) {
  return <XrListForKind resource="topics" namespace={namespace} />
}
export function EnvironmentsView({ namespace }: { namespace?: string }) {
  return <XrListForKind resource="environments" namespace={namespace} />
}
export function DomainsView({ namespace }: { namespace?: string }) {
  return <XrListForKind resource="domains" namespace={namespace} />
}
export function ApiContractsView({ namespace }: { namespace?: string }) {
  return <XrListForKind resource="apicontracts" namespace={namespace} />
}
export function QueuesView({ namespace }: { namespace?: string }) {
  return <XrListForKind resource="queues" namespace={namespace} />
}
export function CertificatesView({ namespace }: { namespace?: string }) {
  return <XrListForKind resource="certificates" namespace={namespace} />
}
export function SecretStoresView({ namespace }: { namespace?: string }) {
  return <XrListForKind resource="secrets" namespace={namespace} />
}
export function LoadBalancersView({ namespace }: { namespace?: string }) {
  return <XrListForKind resource="loadbalancers" namespace={namespace} />
}
