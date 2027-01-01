import { type KeyboardEvent, lazy, Suspense, useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Button, Kbd, Modal, useOptionalUser } from '@adhar/shell-ui'
import { cn, formatRelative } from '@adhar/utils'
import { type Capabilities, getTemplate, lintManifest, testRunDraft, WorkflowsApiError } from '../data/api.ts'
import { lintDurable } from '../data/temporal.ts'
import type { CatalogEntry } from '../data/catalog.ts'
import { draftAt, type DraftData, draftId, objectToYaml, prepareTestRun, staleDraft, testRunTargets, useDraftAutosave, useMyDrafts } from '../data/drafts.ts'
import { type Scope, useTemplates, useWorkflowCluster } from '../data/hooks.ts'
import { toJS } from '../model/doc.ts'
import { catalogueSteps, type CatalogueStep } from '../model/kinds.ts'
import { applyOp, OpError } from '../model/ops.ts'
import * as S from '../model/session.ts'
import { instantiate } from '../model/starters.ts'
import { adapterFor, argoAdapter, temporalAdapter } from '../model/engines.ts'
import { parse } from '../model/doc.ts'
import { kube } from '@adhar/api-clients/k8s'
import { DURABLE_WORKFLOWS } from '../data/gvr.ts'
import type { Diagnostic } from '../model/validate.ts'
import { DURABLE_KIND } from '../model/shape.ts'
import type { DesignerNode } from '../model/project.ts'
import type { ConvertTarget } from '../model/temporal/convert.ts'
import { ConvertDialog } from './convert-dialog.tsx'
import type { CanvasCommands } from '../canvas/designer-canvas.tsx'
import { type Action, cardProblems, connectionProblems, connectRules, copyText, currentView, type DesignerState, designerDiagnostics, emptyWorkflow, engine, init, NUDGE, NUDGE_FAR, reduce, testRunBlocker } from '../canvas/designer-state.ts'
import { stepFrom } from '../canvas/selection.ts'
import { clamp as clampSize, loadSizes, saveSizes, type Sizes, WIDE_QUERY, YAML_BESIDE_QUERY } from './panel-sizes.ts'
import { Sheet, Splitter, useMediaQuery } from './panels.tsx'
import { fallbackPositions } from '../model/tidy.ts'
import { DiagnosticsBar, summarise } from '../canvas/diagnostics-bar.tsx'
import { Inspector } from '../canvas/inspector.tsx'
import { type Command, commandIn, KEYMAP } from '../canvas/keys.ts'
import { Palette } from '../canvas/palette.tsx'
import { type LocalTemplate, TemplatePicker } from '../canvas/template-picker.tsx'
import { Toolbar } from '../canvas/toolbar.tsx'
import { YamlPanel } from '../canvas/yaml-panel.tsx'
import { ErrorNote, Loading } from './common.tsx'
import { TestRunDialog } from './test-run-dialog.tsx'
import { PublishDialog } from './publish-dialog.tsx'
import { ScheduleDialog } from './schedule-form.tsx'
import { defaultScheduleForm } from '../data/schedules.ts'
import { publishBlocker } from '../data/publish.ts'

/**
 * Workflows → Designer (`?section=workflow-designer`, design 0026 §6.5–§6.9;
 * W2-C2/C3). Opens a template from the cluster (`ns` + `q` [+ `view` = kind]),
 * a starter, or an empty canvas; the person's unsaved work autosaves to the
 * console database and is offered back when they return.
 *
 * The canvas is the one part that needs React Flow and is loaded on demand
 * (`chunks_test.ts`): this page, the palette, the inspector and the YAML
 * panel carry no @xyflow.
 */

const DesignerCanvas = lazy(() => import('../canvas/designer-canvas.tsx'))

const DNS_NAME = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/

/** A durable document's autosave is keyed apart from an Argo one of the same name. */
export const DURABLE_DRAFT_SUFFIX = '.durable'

/** Whether a document is the durable engine's (by its apiVersion and kind, as the registry decides). */
export function isDurableText(text: string): boolean {
  return adapterFor(parse(text)).id === 'temporal'
}

/** The name an autosave is keyed by: a durable document's apart from an Argo one of the same name. */
export function autosaveName(name: string, text: string): string {
  return isDurableText(text) ? `${name}${DURABLE_DRAFT_SUFFIX}` : name
}

/** A DurableWorkflow on the cluster, or null when there is none. */
async function getDurable(namespace: string, name: string, cluster?: string): Promise<Record<string, unknown> | null> {
  try {
    return await kube.get<Record<string, unknown>>(DURABLE_WORKFLOWS, namespace, name, { cluster })
  } catch (e) {
    if ((e as { isNotFound?: boolean })?.isNotFound) return null
    throw e
  }
}

export interface DesignerViewProps {
  scope: Scope
  caps: Capabilities
  /** `ns` + `q` name a template to open; `view` its kind. */
  ns?: string
  name?: string
  kind?: string
  onParams(p: { ns?: string; q?: string; view?: string }): void
  onOpenRun(run: { namespace: string; name: string }): void
  /** A durable test run started (design 0029 §8.7). */
  onOpenTemporalRun?(run: { namespace: string; scope: 'canvas'; workflowId: string; runId?: string }): void
}

type Opened = { text: string; namespace: string; name: string; origin: DraftData['origin']; restored?: string }

export function DesignerView({ scope, caps, ns, name, kind, onParams, onOpenRun, onOpenTemporalRun }: DesignerViewProps) {
  const user = useOptionalUser()
  const { cluster } = useWorkflowCluster()
  const templates = useTemplates(scope)
  const drafts = useMyDrafts(user?.id)
  const [opened, setOpened] = useState<Opened | null>(null)
  const catalogue = useMemo(() => catalogueSteps(templates.data?.cwts.items ?? []), [templates.data?.cwts.items])
  const local = useMemo<LocalTemplate[]>(() => (templates.data?.wts.items ?? [])
    .filter((t) => !ns || t.metadata.namespace === ns)
    .map((t) => ({ name: t.metadata.name, namespace: t.metadata.namespace, templates: ((t.spec as { templates?: Array<{ name?: string }> } | undefined)?.templates ?? []).map((x) => x.name).filter((x): x is string => Boolean(x)) })), [templates.data?.wts.items, ns])

  // A deep link to a template: the person's own unsaved draft of it wins, else the cluster's copy.
  const wanted = ns && name ? `${ns}/${name}` : null
  const source = useQuery({
    queryKey: ['workflows', 'designer', 'source', cluster ?? '', wanted, user?.id ?? ''],
    // Wait for the person's drafts first: their unsaved copy wins over the cluster's.
    enabled: Boolean(wanted) && (!opened || `${opened.namespace}/${opened.name}` !== wanted) && (!user?.id || !drafts.isLoading),
    queryFn: async (): Promise<Opened> => {
      const durable = kind === DURABLE_KIND
      if (user?.id) {
        // The person's own draft of THIS engine's document (an Argo and a durable draft may share a name).
        const saved = draftAt((drafts.data ?? []).filter((d) => isDurableText(d.text) === durable), ns!, name!)
        if (saved) return { text: saved.text, namespace: saved.namespace, name: saved.name, origin: saved.origin, restored: saved.savedAt }
      }
      if (durable) {
        const obj = await getDurable(ns!, name!, cluster)
        if (!obj) return { text: temporalAdapter.empty(name!, ns), namespace: ns!, name: name!, origin: { from: 'empty' } }
        return { text: objectToYaml(obj), namespace: ns!, name: name!, origin: { from: 'template', resourceVersion: (obj.metadata as { resourceVersion?: string } | undefined)?.resourceVersion } }
      }
      const k = (kind === 'CronWorkflow' || kind === 'ClusterWorkflowTemplate' ? kind : 'WorkflowTemplate') as CatalogEntry['kind']
      const obj = await getTemplate(k, ns, name!, cluster)
      if (!obj) return { text: emptyWorkflow(name!, ns), namespace: ns!, name: name!, origin: { from: 'empty' } }
      return { text: objectToYaml(obj as unknown as Record<string, unknown>), namespace: ns!, name: name!, origin: { from: 'template', resourceVersion: (obj.metadata as { resourceVersion?: string }).resourceVersion } }
    },
    retry: false,
    staleTime: Infinity,
  })
  useEffect(() => {
    if (source.data) setOpened(source.data)
  }, [source.data])

  if (!opened) {
    if (wanted && source.isLoading) return <Loading label={`Opening ${wanted}…`} />
    if (wanted && source.error) return <ErrorNote title={`Could not open ${wanted}`} error={source.error} />
    return (
      <Gallery
        scope={scope}
        caps={caps}
        drafts={drafts.data ?? []}
        signedIn={Boolean(user)}
        onOpen={(o) => {
          setOpened(o)
          onParams({ ns: o.namespace, q: o.name, view: undefined })
        }}
      />
    )
  }
  return (
    <DesignerWorkbench
      key={`${opened.namespace}/${opened.name}`}
      opened={opened}
      user={user?.id}
      catalogue={catalogue}
      local={local}
      scope={scope}
      caps={caps}
      onOpenRun={onOpenRun}
      onOpenTemporalRun={onOpenTemporalRun}
      onClose={() => {
        setOpened(null)
        onParams({ ns: undefined, q: undefined, view: undefined })
      }}
    />
  )
}

/* ─────────────────────────── the gallery ─────────────────────────── */

/** The engines a new draft may target here (design 0029 §8.4): the installed ones, Argo first. */
export function engineChoices(caps: Pick<Capabilities, 'installed' | 'temporal'>): Array<'argo' | 'temporal'> {
  const out: Array<'argo' | 'temporal'> = []
  if (caps.installed || !caps.temporal?.installed) out.push('argo')
  if (caps.temporal?.installed) out.push('temporal')
  return out
}

const ENGINE_LABEL = { argo: 'Argo Workflows', temporal: 'Temporal (durable)' } as const
const ENGINE_HINT = {
  argo: 'Pods per step, run by Argo. Best for CI-style jobs and fan-out over pods.',
  temporal: 'Durable: approvals, signals and timers that wait for days, retried and resumable. Run by the namespace interpreter.',
} as const

function Gallery({ scope, caps, drafts, signedIn, onOpen }: { scope: Scope; caps: Capabilities; drafts: ReadonlyArray<DraftData & { id: string }>; signedIn: boolean; onOpen(o: Opened): void }) {
  const engines = engineChoices(caps)
  const [engineId, setEngineId] = useState<'argo' | 'temporal'>(engines[0])
  const target = engineId === 'temporal' ? temporalAdapter : argoAdapter
  const choices = useMemo(() => [{ id: 'empty', title: 'Empty canvas', description: 'Nothing yet: drag the first step in.' }, ...target.starters({ batch: caps.batch, gamedays: caps.gamedays })], [target, caps.batch, caps.gamedays])
  const dev = testRunTargets(scope.namespaces)
  const namespaces = [...dev.dev, ...dev.unknown, ...dev.other.filter((n) => n.role !== 'platform')]
  const [choice, setChoice] = useState<string>('empty')
  const [name, setName] = useState('')
  const [namespace, setNamespace] = useState(namespaces[0]?.namespace ?? '')
  const nameOk = DNS_NAME.test(name) && name.length <= 52
  // A new canvas here would autosave over unsaved work of the same name: offer that back instead.
  const clash = nameOk && namespace ? draftAt(drafts, namespace, name) : undefined
  const start = () => {
    if (!nameOk || !namespace || clash) return
    const starter = target.starters({ batch: true, gamedays: true }).find((s) => s.id === choice)
    onOpen({ text: starter ? instantiate(starter, { name, namespace }) : target.empty(name, namespace), namespace, name, origin: starter ? { from: 'starter', starter: starter.id } : { from: 'empty' } })
  }
  return (
    <div className="space-y-6">
      <section aria-label="New workflow" className="space-y-3">
        <h2 className="text-sm font-semibold text-content">Start a workflow</h2>
        {engines.length > 1 ? (
          <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Engine">
            {engines.map((e) => (
              <button
                key={e}
                type="button"
                role="radio"
                aria-checked={engineId === e}
                title={ENGINE_HINT[e]}
                onClick={() => {
                  setEngineId(e)
                  setChoice('empty')
                }}
                className={cn('rounded-lg border px-3 py-1.5 text-left text-xs', engineId === e ? 'border-transparent bg-brand-500/5 font-semibold text-content' : 'border-edge-default bg-surface-raised text-content-muted hover:border-edge-strong')}
              >
                {ENGINE_LABEL[e]}
              </button>
            ))}
            <span className="self-center text-xs text-content-subtle">{ENGINE_HINT[engineId]}</span>
          </div>
        ) : null}
        <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4" role="radiogroup" aria-label="Start from">
          {choices.map((c) => (
            <button
              key={c.id}
              type="button"
              role="radio"
              aria-checked={choice === c.id}
              onClick={() => setChoice(c.id)}
              className={cn('rounded-xl border p-3 text-left transition-colors', choice === c.id ? 'border-transparent bg-brand-500/5' : 'border-edge-default bg-surface-raised hover:border-edge-strong')}
            >
              <div className="text-[13px] font-semibold text-content">{c.title}</div>
              <div className="mt-0.5 text-xs text-content-muted">{c.description}</div>
            </button>
          ))}
        </div>
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            start()
          }}
        >
          <label className="space-y-1 text-xs">
            <span className="block font-medium text-content">Name</span>
            <input aria-label="Workflow name" value={name} onChange={(e) => setName(e.currentTarget.value.toLowerCase())} placeholder="nightly-report" className="h-9 w-56 rounded-lg border border-edge-default bg-surface-raised px-2.5 font-mono text-sm focus:border-brand-500 focus:outline-none" />
          </label>
          <label className="space-y-1 text-xs">
            <span className="block font-medium text-content">Namespace</span>
            <select aria-label="Namespace" value={namespace} onChange={(e) => setNamespace(e.currentTarget.value)} className="h-9 w-56 rounded-lg border border-edge-default bg-surface-raised px-2 text-sm">
              {namespaces.length ? namespaces.map((n) => <option key={n.namespace} value={n.namespace}>{n.namespace}{n.environment ? ` · ${n.environment}` : ''}</option>) : <option value="">No namespace in scope</option>}
            </select>
          </label>
          <Button type="submit" disabled={!nameOk || !namespace || Boolean(clash)}>Open the designer</Button>
          {name && !nameOk ? <span className="text-xs text-rose-600">Lower-case letters, digits and -, at most 52.</span> : null}
          {clash ? (
            <span role="alert" className="flex items-center gap-2 text-xs text-amber-800 dark:text-amber-300">
              You have an unsaved draft of {name} in {namespace}. Resume it, or choose another name.
              <Button type="button" size="xs" variant="secondary" onClick={() => onOpen({ text: clash.text, namespace: clash.namespace, name: clash.name, origin: clash.origin, restored: clash.savedAt })}>Resume</Button>
            </span>
          ) : null}
        </form>
      </section>
      <section aria-label="Your unsaved drafts" className="space-y-2">
        <h2 className="text-sm font-semibold text-content">Your unsaved drafts</h2>
        {!signedIn ? <p className="text-xs text-content-subtle">Sign in to keep unsaved work between visits.</p> : drafts.length ? (
          <ul className="divide-y divide-edge-subtle rounded-xl border border-edge-default bg-surface-raised">
            {drafts.map((d) => (
              <li key={d.id} className="flex items-center gap-3 px-3 py-2 text-sm">
                <span className="font-mono text-content">{d.name}</span>
                <span className="text-xs text-content-subtle">{d.namespace}</span>
                <span className="ml-auto text-xs text-content-subtle">{d.savedAt ? formatRelative(d.savedAt) : ''}</span>
                <Button size="xs" variant="secondary" onClick={() => onOpen({ text: d.text, namespace: d.namespace, name: d.name, origin: d.origin, restored: d.savedAt })}>Resume</Button>
              </li>
            ))}
          </ul>
        ) : <p className="text-xs text-content-subtle">None. Work in the designer is kept here until you publish or discard it.</p>}
        <p className="text-xs text-content-subtle">To change a template that is already on the cluster, open it from the Catalog with “Open in designer”.</p>
      </section>
    </div>
  )
}

/* ─────────────────────────── the workbench ─────────────────────────── */

export interface WorkbenchProps {
  opened: Opened
  user?: string
  catalogue: readonly CatalogueStep[]
  local: readonly LocalTemplate[]
  scope: Scope
  caps: Pick<Capabilities, 'batch' | 'gamedays'> & Partial<Pick<Capabilities, 'temporal'>>
  onOpenRun(run: { namespace: string; name: string }): void
  /** A durable test run started: open its run view (design 0029 §8.7). */
  onOpenTemporalRun?(run: { namespace: string; scope: 'canvas'; workflowId: string; runId?: string }): void
  onClose(): void
}

/** Validation levels B (admission dry run) and C (argo-server lint), for the text they were run on. */
interface Remote {
  text: string
  diagnostics: Diagnostic[]
}

/**
 * What a refused level-B dry run says about the TEMPLATE. The BFF refuses a
 * namespace that is not dev (`not_dev`) or whose tier it cannot read
 * (`tier_unknown`) before the template is even looked at: that is a fact about
 * where the check ran, not an error in the workflow, and counting it as one
 * made Validate report a valid template as broken for anyone whose only
 * namespace has no tier the console can see.
 */
export function admissionDiagnostic(e: unknown): Diagnostic {
  const message = e instanceof Error ? e.message : String(e)
  if (e instanceof WorkflowsApiError && (e.code === 'not_dev' || e.code === 'tier_unknown')) {
    return { level: 'info', code: 'admission/skipped', message: `Admission check not run: ${message}`, path: [], source: 'admission' }
  }
  return { level: 'error', code: 'admission/refused', message, path: [], source: 'admission' }
}

/** Two levels of remote validation run by themselves once the text has been still this long (design 0029 §8.5). */
export const IDLE_ADMISSION_MS = 2000
export const IDLE_LINT_MS = 5000

export function commandAction(c: Command, now = Date.now()): Action | null {
  switch (c) {
    case 'remove':
      return { type: 'remove' }
    case 'select-all':
      return { type: 'select-all' }
    case 'duplicate':
      return { type: 'duplicate' }
    case 'go-left':
      return { type: 'go', dir: 'left' }
    case 'go-right':
      return { type: 'go', dir: 'right' }
    case 'go-up':
      return { type: 'go', dir: 'up' }
    case 'go-down':
      return { type: 'go', dir: 'down' }
    case 'connect':
      return { type: 'connect-start' }
    case 'group':
      return { type: 'group' }
    case 'undo':
      return { type: 'undo' }
    case 'redo':
      return { type: 'redo' }
    case 'layout':
      return { type: 'layout' }
    case 'deselect':
      return { type: 'select', node: null }
    case 'nudge-left':
      return { type: 'nudge', dx: -NUDGE, dy: 0, at: now }
    case 'nudge-right':
      return { type: 'nudge', dx: NUDGE, dy: 0, at: now }
    case 'nudge-up':
      return { type: 'nudge', dx: 0, dy: -NUDGE, at: now }
    case 'nudge-down':
      return { type: 'nudge', dx: 0, dy: NUDGE, at: now }
    case 'nudge-left-far':
      return { type: 'nudge', dx: -NUDGE_FAR, dy: 0, at: now }
    case 'nudge-right-far':
      return { type: 'nudge', dx: NUDGE_FAR, dy: 0, at: now }
    case 'nudge-up-far':
      return { type: 'nudge', dx: 0, dy: -NUDGE_FAR, at: now }
    case 'nudge-down-far':
      return { type: 'nudge', dx: 0, dy: NUDGE_FAR, at: now }
    default:
      return null
  }
}

export function DesignerWorkbench({ opened, user, catalogue, local, scope, caps, onOpenRun, onOpenTemporalRun, onClose }: WorkbenchProps) {
  const { cluster } = useWorkflowCluster()
  const opts = useMemo(() => ({ catalogue }), [catalogue])
  const [state, dispatch] = useReducer(reduce, undefined, () => init(opened.text, opts))
  const firstOpts = useRef(opts)
  useEffect(() => {
    if (firstOpts.current === opts) return
    firstOpts.current = opts
    dispatch({ type: 'catalogue', opts })
  }, [opts])
  const s = state.session
  const text = S.text(s)
  const dirty = S.isDirty(s) || Boolean(opened.restored)
  // A durable draft is kept apart from an Argo draft of the same name (design 0029 §8.4): one never overwrites the other.
  // Keyed by the engine the document had when it was opened, so a Convert keeps writing the same draft.
  const keyName = useRef(autosaveName(opened.name, opened.text)).current
  const id = useMemo(() => (user ? draftId(user, opened.namespace, keyName) : null), [user, opened.namespace, keyName])
  const autosave = useDraftAutosave(id, user ? { text, namespace: opened.namespace, name: opened.name, origin: opened.origin, user, savedAt: '' } : null, S.isDirty(s))
  const adapter = engine(state)
  // The palette of the document's engine (design 0029 §8.4): Argo's, or the durable engine's.
  const palette = useMemo(() => adapter.palette(catalogue, { batch: caps.batch, gamedays: caps.gamedays }), [adapter, catalogue, caps.batch, caps.gamedays])
  const rules = useMemo(() => connectRules(state), [s, opts])
  // A resumed draft of a cluster template: has the template changed since the draft began?
  const originKind = useRef(s.graph.resource.kind)
  const upstream = useQuery({
    queryKey: ['workflows', 'designer', 'upstream', cluster ?? '', opened.namespace, opened.name, opened.origin.resourceVersion ?? ''],
    enabled: Boolean(opened.restored && opened.origin.from === 'template' && opened.origin.resourceVersion),
    queryFn: async () => {
      if (originKind.current === DURABLE_KIND) {
        const obj = await getDurable(opened.namespace, opened.name, cluster).catch(() => null)
        return (obj?.metadata as { resourceVersion?: string } | undefined)?.resourceVersion ?? null
      }
      const k = (originKind.current === 'CronWorkflow' || originKind.current === 'ClusterWorkflowTemplate' ? originKind.current : 'WorkflowTemplate') as CatalogEntry['kind']
      const obj = await getTemplate(k, opened.namespace, opened.name, cluster).catch(() => null)
      return (obj?.metadata as { resourceVersion?: string } | undefined)?.resourceVersion ?? null
    },
    retry: false,
    staleTime: 60_000,
  })
  const stale = staleDraft(opened.origin, upstream.data)

  const [yamlOpen, setYamlOpen] = useState(false)
  const [help, setHelp] = useState(false)
  const [testing, setTesting] = useState(false)
  const [publishing, setPublishing] = useState(false)
  const [scheduling, setScheduling] = useState(false)
  const [convertTo, setConvertTo] = useState<ConvertTarget | null>(null)
  const [converting, setConverting] = useState(false)
  const [minimap, setMinimap] = useState(true)
  const [fullscreen, setFullscreen] = useState(false)
  const [reveal, setReveal] = useState<{ range: NonNullable<Diagnostic['range']>; nonce: number } | undefined>()
  // Levels B (admission dry run) and C (argo-server lint), each for the text it was run on.
  const [admission, setAdmission] = useState<Remote | null>(null)
  const [lint, setLint] = useState<Remote | null>(null)
  const [validating, setValidating] = useState(false)
  const [tidying, setTidying] = useState(false)
  const commands = useRef<CanvasCommands>({})
  const search = useRef<HTMLInputElement | null>(null)
  const inspector = useRef<HTMLDivElement | null>(null)

  const diagnostics = useMemo(() => [
    ...designerDiagnostics(state),
    ...(admission && admission.text === text ? admission.diagnostics : []),
    ...(lint && lint.text === text ? lint.diagnostics : []),
  ], [state, admission, lint, text])
  const counts = summarise(diagnostics)
  // Problems the canvas draws on cards and connections, with their one-click fixes (design 0029 §9 #11).
  const levelA = useMemo(() => designerDiagnostics(state), [state])
  const problemsOf = useCallback((uid: string) => cardProblems(state, uid, levelA), [state, levelA])
  const edgeProblems = useMemo(() => connectionProblems(state, levelA), [state, levelA])
  const fixesFor = useCallback((d: Diagnostic) => (s.frozen || d.source !== 'client' ? [] : adapter.quickFixes(s, d, opts)), [adapter, s, opts])
  const blocker = testRunBlocker(state)
  const devTarget = testRunTargets(scope.namespaces)

  const checkAdmission = useCallback(async (): Promise<Diagnostic[]> => {
    const out: Diagnostic[] = []
    const ns = devTarget.dev.find((n) => n.namespace === opened.namespace)?.namespace ?? devTarget.dev[0]?.namespace ?? devTarget.unknown[0]?.namespace
    if (adapter.remote.admission && ns && s.graph.resource.kind === 'WorkflowTemplate' && !s.frozen) {
      // Level B: the draft's apply as a dry run — RBAC, the CRD and Kyverno answer.
      const prepared = prepareTestRun(text, new Date(), ns)
      if (prepared.ok) await testRunDraft(ns, { yaml: prepared.yaml, dryRun: true }, cluster).catch((e) => out.push(admissionDiagnostic(e)))
    }
    setAdmission({ text, diagnostics: out })
    return out
  }, [cluster, devTarget.dev, devTarget.unknown, opened.namespace, s, text])

  const checkLint = useCallback(async (): Promise<Diagnostic[]> => {
    const out: Diagnostic[] = []
    // Level C: argo-server's own validation (template resolution, expressions, templateRef existence).
    const lintKind = s.graph.resource.kind
    if (adapter.remote.lint && !s.frozen && lintKind === DURABLE_KIND) {
      // Level C for a DurableWorkflow: the interpreter's own Validate, CEL compiled for real (adhar-interpreter-lint).
      const ns = s.graph.resource.namespace ?? opened.namespace
      if (ns) {
        const r = await lintDurable({ namespace: ns, manifest: toJS(s.doc) as Record<string, unknown> }, cluster).catch((e) => ({ valid: false, message: e instanceof Error ? e.message : String(e) }))
        if (!r.valid) out.push({ level: 'error', code: 'lint/invalid', message: r.message ?? 'The interpreter refused the definition.', path: [], source: 'lint' })
      }
    } else if (adapter.remote.lint && !s.frozen && lintKind && lintKind !== DURABLE_KIND) {
      const r = await lintManifest({ namespace: s.graph.resource.namespace ?? opened.namespace, kind: lintKind, manifest: toJS(s.doc) as Record<string, unknown> }, cluster).catch((e) => ({ valid: false, message: e instanceof Error ? e.message : String(e) }))
      if (!r.valid) out.push({ level: 'error', code: 'lint/invalid', message: r.message ?? 'argo-server refused the workflow.', path: [], source: 'lint' })
    }
    setLint({ text, diagnostics: out })
    return out
  }, [cluster, opened.namespace, s, text])

  const validate = useCallback(async () => {
    setValidating(true)
    try {
      await Promise.all([checkAdmission(), checkLint()])
    } finally {
      setValidating(false)
    }
  }, [checkAdmission, checkLint])

  // §8.5: B two seconds and C five seconds after the text stops changing; a newer text makes an older answer moot (it is keyed by text).
  useEffect(() => {
    if (s.frozen || !s.graph.editable) return
    const b = setTimeout(() => void checkAdmission(), IDLE_ADMISSION_MS)
    const c = setTimeout(() => void checkLint(), IDLE_LINT_MS)
    return () => {
      clearTimeout(b)
      clearTimeout(c)
    }
    // Keyed by the text alone: the callbacks change identity with it.
  }, [text])

  // Warn before leaving with work the database has not got.
  useEffect(() => {
    if (!S.isDirty(s) || autosave.status.state === 'saved') return
    const warn = (e: BeforeUnloadEvent) => e.preventDefault()
    globalThis.addEventListener('beforeunload', warn)
    return () => globalThis.removeEventListener('beforeunload', warn)
  }, [s, autosave.status.state])

  // "Tidy (ELK layered)": ELK is loaded on demand, in its own chunk (design 0029 §9 #5); the in-house layout if it cannot be.
  const runTidy = useCallback(async () => {
    const v = currentView(state)
    if (!v.editable || s.frozen || tidying) return
    const nodes = v.nodes.map((n) => ({ id: n.uid, lane: n.lane }))
    setTidying(true)
    try {
      const { tidy } = await import('../canvas/tidy.ts')
      const r = await tidy(nodes, v.edges)
      dispatch({ type: 'tidy', positions: r.positions, engine: r.engine, reason: r.reason })
    } catch (e) {
      dispatch({ type: 'tidy', positions: fallbackPositions(nodes, v.edges), engine: 'fallback', reason: e instanceof Error ? e.message : String(e) })
    } finally {
      setTidying(false)
    }
  }, [state, s.frozen, tidying])

  const run = (c: Command): boolean => {
    switch (c) {
      case 'fit':
        return void commands.current.fit?.(), true
      case 'tidy':
        return void runTidy(), true
      case 'zoom-in':
        return void commands.current.zoomIn?.(), true
      case 'zoom-out':
        return void commands.current.zoomOut?.(), true
      case 'zoom-reset':
        return void commands.current.zoomReset?.(), true
      case 'help':
        return setHelp(true), true
      case 'search':
        // On a narrow screen the palette is a sheet: open it (its search takes the focus).
        if (!wide) return setSheet('palette'), true
        return search.current?.focus(), true
      case 'inspect':
        // While connecting by keyboard, Enter makes the connection.
        if (state.connecting) return dispatch({ type: 'connect-finish' }), true
        return inspector.current?.querySelector<HTMLElement>('input, textarea, select, button')?.focus(), true
      case 'deselect':
        // Esc peels one layer: a connection in progress, then the selection, then an opened sub-flow.
        if (state.connecting) dispatch({ type: 'connect-cancel' })
        else if (state.selection.length || state.selected || state.edge) dispatch({ type: 'select', node: null })
        else if (state.scope) {
          const trail = currentView(state).trail
          dispatch({ type: 'open', scope: trail.length > 1 ? trail[trail.length - 2].template : null })
        }
        return true
      case 'next':
      case 'prev': {
        const dir = c === 'next' ? 1 : -1
        // Past the last card (or before the first) Tab leaves the canvas: no keyboard trap (WCAG 2.1.2).
        if (stepFrom(currentView(state), state.selected, dir) === null) commands.current.leave?.(dir)
        else dispatch({ type: 'step', dir })
        return true
      }
      case 'open': {
        const n = state.selected ? currentView(state).nodes.find((x) => x.uid === state.selected) : undefined
        if (n?.group && !n.group.recursive) dispatch({ type: 'open', scope: n.group.template })
        return true
      }
      case 'copy':
      case 'cut': {
        const clip = copyText(state)
        const count = state.selection.length || (state.selected ? 1 : 0)
        if (clip) {
          void navigator.clipboard?.writeText(clip).then(() => {
            dispatch({ type: 'status', status: { tone: 'info', text: `${c === 'cut' ? 'Cut' : 'Copied'} ${count === 1 ? 'the step' : `${count} steps`} as YAML` } })
            if (c === 'cut') dispatch({ type: 'remove' })
          }).catch(() => dispatch({ type: 'status', status: { tone: 'error', text: 'The browser did not allow writing to the clipboard.' } }))
        }
        return true
      }
      case 'paste':
        void navigator.clipboard?.readText().then((t) => dispatch({ type: 'paste', text: t })).catch(() => dispatch({ type: 'status', status: { tone: 'error', text: 'The browser did not allow reading the clipboard.' } }))
        return true
      case 'save':
        return void autosave.flush(), true
      case 'test-run':
        if (!blocker) setTesting(true)
        return true
      default: {
        const a = commandAction(c)
        if (a) dispatch(a)
        return true
      }
    }
  }

  const onKeyDown = (e: KeyboardEvent) => {
    // Scoped: not from a dialog's portal, and step edits only from the canvas (keys.ts commandIn).
    const c = commandIn(e, e.target as HTMLElement, e.currentTarget as HTMLElement)
    if (!c) return
    if (run(c)) e.preventDefault()
  }

  const preview = useMemo(() => {
    if (!converting) return null
    try {
      return applyOp(s.doc, { op: s.graph.readOnly === 'steps' ? 'convertStepsToDag' : 'wrapEntry' }, opts).changes
    } catch (e) {
      return [e instanceof OpError ? e.message : String(e)]
    }
  }, [converting, s.doc, s.graph.readOnly, opts])

  // Panels (design 0029 §9 #13): side columns when the window is wide, sheets when it is not; widths kept per browser.
  const wide = useMediaQuery(WIDE_QUERY)
  const yamlBeside = useMediaQuery(YAML_BESIDE_QUERY)
  const [sizes, setSizes] = useState<Sizes>(() => loadSizes())
  const resize = useCallback((panel: keyof Sizes, px: number) => {
    setSizes((cur) => {
      const next = { ...cur, [panel]: clampSize(panel, px) }
      saveSizes(next)
      return next
    })
  }, [])
  const [sheet, setSheet] = useState<'palette' | 'inspector' | null>(null)
  const paletteEl = (className: string, afterAdd?: () => void) => (
    <Palette
      ref={search}
      entries={palette}
      disabled={!s.graph.editable || s.frozen}
      onAdd={(entry) => {
        dispatch({ type: 'drop', entry })
        afterAdd?.()
      }}
      className={className}
    />
  )
  const fieldsOf = useMemo(() => (adapter.fields ? (n: DesignerNode) => adapter.fields!(n, catalogue) : undefined), [adapter, catalogue])
  const workflowFields = useMemo(() => adapter.workflowFields?.(), [adapter])
  const inspectorEl = (className: string) => (
    <div ref={inspector} className="h-full rounded-xl border border-edge-default bg-surface-raised p-3">
      <Inspector graph={s.graph} doc={s.doc} frozen={s.frozen} selected={state.selected} catalogue={catalogue} palette={palette} diagnostics={diagnostics} dispatch={dispatch} fieldError={state.fieldError} className={className} fieldsOf={fieldsOf} workflowFields={workflowFields} />
    </div>
  )

  const saveLabel = autosave.status.state === 'saving' ? 'Saving…' : autosave.status.state === 'saved' ? `Draft saved ${formatRelative(autosave.status.at)}` : !user ? 'Not saved (signed out)' : S.isDirty(s) ? 'Save draft' : 'Saved'
  const live = state.status?.text ?? ''

  return (
    <div className={cn('flex flex-col gap-3', fullscreen && 'fixed inset-0 z-50 overflow-auto bg-surface-app p-3')} onKeyDown={onKeyDown}>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="text-xs text-content-muted hover:text-content hover:underline" onClick={onClose}>← All drafts and starters</button>
        <h2 className="font-mono text-sm font-semibold text-content">{opened.name}</h2>
        <span className="text-xs text-content-subtle">{s.graph.resource.kind ?? ''} · {opened.namespace}</span>
        {dirty ? <span className="rounded bg-amber-500/15 px-1.5 text-[10px] font-semibold text-amber-800 dark:text-amber-300">unpublished</span> : null}
        {s.graph.resource.kind === 'WorkflowTemplate' || s.graph.resource.kind === 'ClusterWorkflowTemplate' ? (
          // The schedule tab (design 0026 §7.1, W4-C1): a CronWorkflow wrapping THIS template, published like it.
          <button type="button" className="text-xs text-brand-700 hover:underline dark:text-brand-300" onClick={() => setScheduling(true)}>Schedule…</button>
        ) : null}
        {s.graph.resource.kind === 'WorkflowTemplate' && caps.temporal?.installed ? (
          <button type="button" className="text-xs text-brand-700 hover:underline dark:text-brand-300" onClick={() => setConvertTo('temporal')}>Convert to Temporal…</button>
        ) : s.graph.resource.kind === DURABLE_KIND ? (
          <button type="button" className="text-xs text-brand-700 hover:underline dark:text-brand-300" onClick={() => setConvertTo('argo')}>Convert to Argo…</button>
        ) : null}
        {opened.restored ? <span className="text-xs text-content-subtle">restored your draft from {formatRelative(opened.restored)}</span> : null}
        {opened.restored ? (
          <button type="button" className="text-xs text-rose-600 hover:underline" onClick={() => void autosave.discard().then(onClose)}>Discard draft</button>
        ) : null}
      </div>
      <Toolbar
        canUndo={s.undo.length > 0}
        canRedo={s.redo.length > 0}
        editable={s.graph.editable && !s.frozen}
        yamlOpen={yamlOpen}
        problems={counts}
        validating={validating}
        testRunBlocked={blocker}
        save={{ label: saveLabel, disabled: !user || !S.isDirty(s) }}
        repair={s.graph.readOnly === 'steps' ? { label: 'Convert to DAG', onClick: () => setConverting(true) } : s.graph.readOnly === 'leaf-entry' ? { label: 'Wrap in a DAG', onClick: () => setConverting(true) } : undefined}
        onUndo={() => dispatch({ type: 'undo' })}
        onRedo={() => dispatch({ type: 'redo' })}
        onLayout={() => dispatch({ type: 'layout' })}
        onTidy={() => void runTidy()}
        tidying={tidying}
        onFit={() => commands.current.fit?.()}
        onZoomIn={() => commands.current.zoomIn?.()}
        onZoomOut={() => commands.current.zoomOut?.()}
        onValidate={() => void validate()}
        onToggleYaml={() => setYamlOpen((o) => !o)}
        onSave={() => void autosave.flush()}
        onTestRun={() => setTesting(true)}
        publishBlocked={publishBlocker({ signedIn: Boolean(user), frozen: s.frozen, errors: counts.errors, kind: s.graph.resource.kind })}
        onPublish={() => setPublishing(true)}
        onHelp={() => setHelp(true)}
        minimap={{ on: minimap, onToggle: () => setMinimap((m) => !m) }}
        fullscreen={{ on: fullscreen, onToggle: () => setFullscreen((f) => !f) }}
      />
      {s.frozen ? (
        <p role="alert" className="rounded-lg bg-rose-500/5 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
          YAML has errors. The canvas shows the last version that parsed and takes no edits until the YAML is fixed; nothing is fixed for you.
        </p>
      ) : s.graph.readOnly && s.graph.readOnly !== 'steps' && s.graph.readOnly !== 'leaf-entry' ? (
        <p role="status" className="rounded-lg border border-edge-default bg-surface-sunken px-3 py-2 text-xs text-content-muted">{READ_ONLY[s.graph.readOnly] ?? 'This document is shown read-only.'}</p>
      ) : s.graph.readOnly === 'steps' ? (
        <p role="status" className="rounded-lg border border-edge-default bg-surface-sunken px-3 py-2 text-xs text-content-muted">The entry is a steps template: shown as columns, read-only. Convert it to a DAG to edit it on the canvas.</p>
      ) : null}
      {stale ? (
        <p role="alert" className="rounded-lg bg-amber-500/5 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
          {opened.name} has changed on the cluster since this draft was started. Your draft is shown as you left it; publishing it would replace those changes. Discard the draft to start from the current version.
        </p>
      ) : null}
      {autosave.status.state === 'unavailable' || autosave.status.state === 'error' ? (
        <p role="status" className="rounded-lg bg-amber-500/5 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">{autosave.status.detail}</p>
      ) : null}
      {converting && preview ? (
        <div role="dialog" aria-label="Review the conversion" className="space-y-2 rounded-xl border border-edge-default bg-surface-raised p-3 text-xs">
          <div className="font-semibold text-content">{s.graph.readOnly === 'steps' ? 'Convert to DAG' : 'Wrap in a DAG'}: what changes</div>
          <ul className="list-disc space-y-0.5 pl-5 text-content-muted">{preview.map((c) => <li key={c}>{c}</li>)}</ul>
          <div className="flex gap-2">
            <Button size="xs" onClick={() => {
              dispatch({ type: s.graph.readOnly === 'steps' ? 'convert' : 'wrap' })
              setConverting(false)
            }}>Apply</Button>
            <Button size="xs" variant="ghost" onClick={() => setConverting(false)}>Cancel</Button>
          </div>
        </div>
      ) : null}
      {/*
        The canvas takes the height of the window and the width the side panels leave it (design 0029 §9 #13).
        Wide: palette | canvas (| YAML) | inspector, each side panel resizable by a splitter, the widths remembered.
        Narrow: the canvas alone, the palette and the inspector in sheets, the YAML below.
      */}
      {!wide ? (
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Panels">
          <Button size="xs" variant="secondary" onClick={() => setSheet('palette')} aria-haspopup="dialog">Steps</Button>
          <Button size="xs" variant="secondary" onClick={() => setSheet('inspector')} aria-haspopup="dialog">{state.selected ? `Inspect ${state.selected.split('/').pop()}` : 'Workflow details'}</Button>
        </div>
      ) : null}
      <div className={cn('flex min-w-0 gap-1', fullscreen ? 'min-h-0 flex-1' : wide ? 'min-h-[560px]' : '')}>
        {wide ? (
          <>
            <div className="shrink-0" style={{ width: sizes.palette }}>
              {paletteEl(PANE_HEIGHT[fullscreen ? 'full' : 'page'])}
            </div>
            <Splitter panel="palette" size={sizes.palette} grows="ArrowRight" label="Resize the step palette" onSize={(px) => resize('palette', px)} />
          </>
        ) : null}
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          {state.picking ? <TemplatePicker catalogue={catalogue} local={local} onPick={(ref) => dispatch({ type: 'pick', ref })} onCancel={() => dispatch({ type: 'cancel-pick' })} /> : null}
          <div className={cn('flex min-h-0 min-w-0 flex-1 gap-1', !yamlBeside && 'flex-col gap-3')}>
            {/* flex-1 only across: down a column a 0% flex basis would win over the height and collapse the canvas. */}
            <div className={cn('min-w-0 overflow-hidden rounded-xl border border-edge-default', yamlBeside && 'flex-1', wide ? PANE_HEIGHT[fullscreen ? 'full' : 'page'] : PANE_HEIGHT.narrow)}>
              <Suspense fallback={<Loading label="Loading the canvas…" />}>
                <DesignerCanvas
                  graph={s.graph}
                  doc={s.doc}
                  frozen={s.frozen}
                  selected={state.selected}
                  selection={state.selection}
                  edge={state.edge}
                  scope={state.scope}
                  connecting={state.connecting}
                  reveal={state.reveal}
                  minimap={minimap && wide}
                  connectOptions={rules}
                  problemsOf={problemsOf}
                  edgeProblems={edgeProblems}
                  dispatch={dispatch}
                  commands={commands}
                />
              </Suspense>
            </div>
            {yamlOpen ? (
              yamlBeside ? (
                <>
                  <Splitter panel="yaml" size={sizes.yaml} grows="ArrowLeft" label="Resize the YAML panel" onSize={(px) => resize('yaml', px)} />
                  <div className="shrink-0" style={{ width: sizes.yaml }}>
                    <YamlPanel doc={s.doc} diagnostics={diagnostics} reveal={reveal} onText={(t) => dispatch({ type: 'text', text: t })} className={PANE_HEIGHT[fullscreen ? 'full' : 'page']} />
                  </div>
                </>
              ) : <YamlPanel doc={s.doc} diagnostics={diagnostics} reveal={reveal} onText={(t) => dispatch({ type: 'text', text: t })} className={PANE_HEIGHT.narrow} />
            ) : null}
          </div>
        </div>
        {wide ? (
          <>
            <Splitter panel="inspector" size={sizes.inspector} grows="ArrowLeft" label="Resize the inspector" onSize={(px) => resize('inspector', px)} />
            <div className="shrink-0" style={{ width: sizes.inspector }}>
              {inspectorEl(PANE_HEIGHT[fullscreen ? 'inspector-full' : 'inspector'])}
            </div>
          </>
        ) : null}
      </div>
      <Sheet open={!wide && sheet === 'palette'} side="left" label="Steps" onClose={() => setSheet(null)}>
        {paletteEl('h-full', () => setSheet(null))}
      </Sheet>
      <Sheet open={!wide && sheet === 'inspector'} side="right" label="Inspector" onClose={() => setSheet(null)}>
        {inspectorEl('h-full')}
      </Sheet>
      <DiagnosticsBar
        diagnostics={diagnostics}
        fixesFor={fixesFor}
        onFix={(d, fix) => dispatch({ type: 'quick-fix', diagnostic: d, fix })}
        onSelect={(uid) => {
          // A problem in a sub-flow opens it; then the card is selected, brought into view and pulsed.
          const dag = uid.includes('/') ? uid.slice(0, uid.lastIndexOf('/')) : null
          const inScope = currentView(state).nodes.some((n) => n.uid === uid)
          if (!inScope) dispatch({ type: 'open', scope: dag && dag !== s.graph.exitLane?.template ? dag : null })
          dispatch({ type: 'select', node: uid })
          dispatch({ type: 'reveal', uids: [uid] })
        }}
        onReveal={(d) => {
          if (!d.range) return
          setYamlOpen(true)
          setReveal({ range: d.range, nonce: Date.now() })
        }}
      />
      {state.status ? (
        <p className={cn('text-xs', state.status.tone === 'error' ? 'text-rose-600' : 'text-content-muted')}>{state.status.text}</p>
      ) : null}
      {/* Validation and edits are announced (§6.8). */}
      <div className="sr-only" aria-live="polite" role="status">
        {`${live}${live ? '. ' : ''}${counts.errors} errors, ${counts.warnings} warnings.`}
      </div>
      {convertTo ? (
        <ConvertDialog
          doc={s.doc}
          to={convertTo}
          onCancel={() => setConvertTo(null)}
          onApply={(next) => {
            setConvertTo(null)
            // One undo step: the editor's text replaced, re-projected by the other engine.
            dispatch({ type: 'text', text: next })
            dispatch({ type: 'status', status: { tone: 'info', text: `Converted to ${convertTo === 'temporal' ? 'a DurableWorkflow' : 'an Argo WorkflowTemplate'}; undo puts it back.` } })
          }}
        />
      ) : null}
      {testing ? (
        <TestRunDialog
          name={opened.name}
          namespaces={scope.namespaces}
          params={s.graph.params}
          text={text}
          preferred={opened.namespace}
          engine={adapter.id === 'temporal' ? 'temporal' : 'argo'}
          onStartedDurable={(r) => {
            setTesting(false)
            dispatch({ type: 'status', status: { tone: 'info', text: r.workflowId ? `Started ${r.workflowId} in ${r.namespace}` : `Asked for a run of ${r.draft} in ${r.namespace} (${r.request}: ${r.phase})` } })
            if (r.workflowId) onOpenTemporalRun?.({ namespace: r.namespace, scope: 'canvas', workflowId: r.workflowId, runId: r.runId })
          }}
          onCancel={() => setTesting(false)}
          onStarted={(r) => {
            setTesting(false)
            dispatch({ type: 'status', status: { tone: 'info', text: `Started ${r.name} in ${r.namespace}` } })
            onOpenRun(r)
          }}
        />
      ) : null}
      {scheduling ? (
        <ScheduleDialog initial={defaultScheduleForm(opened.name, opened.namespace, s.graph.resource.kind === 'ClusterWorkflowTemplate')} namespaces={scope.namespaces} onClose={() => setScheduling(false)} />
      ) : null}
      {publishing ? (
        <PublishDialog
          name={opened.name}
          text={text}
          namespaces={scope.namespaces}
          onCancel={() => setPublishing(false)}
          onPublished={(r) => {
            const what = r.mode === 'none' ? 'Nothing changed in Git; no commit was made' : r.pullRequest ? `Pull request #${r.pullRequest.number} opened in ${r.home}` : `Committed to ${r.home}`
            dispatch({ type: 'status', status: { tone: 'info', text: what } })
          }}
        />
      ) : null}
      {help ? (
        <Modal open onClose={() => setHelp(false)} title="Keyboard" description="Every shortcut also has a button.">
          <table className="w-full text-sm">
            <tbody>
              {KEYMAP.map((k) => (
                <tr key={k.keys} className="border-b border-edge-subtle last:border-0">
                  <td className="py-1.5 pr-3"><Kbd>{k.keys}</Kbd></td>
                  <td className="py-1.5 text-content-muted">{k.does}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Modal>
      ) : null}
    </div>
  )
}

/** Pane heights: the window's height less the page chrome above, never under 560 px (design 0029 §9 #13). */
const PANE_HEIGHT = {
  page: 'h-[max(560px,calc(100dvh_-_17rem))]',
  narrow: 'h-[max(380px,calc(100dvh_-_16rem))]',
  full: 'h-[calc(100dvh_-_9rem)]',
  inspector: 'h-[max(536px,calc(100dvh_-_18.5rem))]',
  'inspector-full': 'h-[calc(100dvh_-_10.5rem)]',
} as const

const READ_ONLY: Partial<Record<NonNullable<DesignerState['session']['graph']['readOnly']>, string>> = {
  'not-a-workflow': 'This is not an Argo workflow document: edit it in the YAML panel.',
  'no-entry': 'This template has no entrypoint (a step library): its steps are called from other workflows.',
  'missing-entry': 'The entrypoint names a template that is not in this document.',
  'engine-pending': 'This engine has no canvas here: edit the YAML panel; it is kept exactly as written.',
}
