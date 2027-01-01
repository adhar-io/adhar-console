import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { Badge, Button, Checkbox, CONSOLE_PERMISSIONS, consoleCheck, EmptyState, Field, Input, Select, Skeleton, Tabs, Textarea, useCan, useOptionalUser, useToast } from '@adhar/shell-ui'
import { cn } from '@adhar/utils'
import { toYaml } from '../../data/manifest-yaml.ts'
import { ChaosDrawer } from '../../views/chaos-run-canvas.tsx'
import { useWorkflowCluster } from '../../workflows/data/hooks.ts'
import { familyLabel, titleOf } from '../data/catalogue.ts'
import { applyPlan, approveProduction, startPlan, useCatalogue, useInvalidateGameDays, usePlan, useSafety } from '../data/hooks.ts'
import {
  type AbortCondition,
  ENVIRONMENTS,
  estimateSeconds,
  FAULT_MODES,
  type FaultMode,
  type GameDayEnvironment,
  type GameDayFault,
  gameDayManifest,
  type GameDayParameters,
  GAMEDAY_TYPES,
  type GameDayType,
  NAME_RE,
  ON_FAILURE,
  type OnHypothesisFailure,
  type Participant,
  type ParticipantRole,
  planState,
  ROLES,
  type Sli,
  SLI_KINDS,
  type SliKind,
  TYPE_LABEL,
  uniqueName,
  validatePlan,
} from '../data/plan.ts'
import {
  addFault,
  addStage,
  blastSentence,
  escalationLadder,
  graphToPlan,
  moveStage,
  planToGraph,
  removeFault,
  removeStage,
  setCheckpoint,
  type StagedGraph,
  updateFault,
  updateStage,
} from '../data/staged.ts'
import { LABEL_DRAFT } from '../data/program.ts'
import { fmtSeconds, TabIcon } from './ui.tsx'

/** gamedaysApprovePlan (design §6.4). */
const APPROVE_CHECK = consoleCheck(CONSOLE_PERMISSIONS.gamedaysApprovePlan)

const BLANK: GameDayParameters = { objective: '', environment: 'test', mode: 'attended', stages: [{ name: 'stage-1', faults: [] as GameDayFault[] }] }

type Tab = 'canvas' | 'overview' | 'scope' | 'steady' | 'abort' | 'people' | 'comms' | 'schedule' | 'runbooks' | 'yaml'
type Sel = { stage: number; fault?: number } | null

/**
 * The plan designer (design 0026 §8.8 surface 2): a staged canvas — one
 * column per stage, its checkpoint gate before it — with charter tabs for
 * everything that is not on the canvas. The plan ↔ graph mapping is lossless
 * (staged.ts), so saving never drops a field this console does not know.
 */
export function PlanDesigner({ namespace: ns0, name: name0, namespaces, initial, taken = [], onClose, onRun }: {
  namespace?: string
  /** Undefined = a new plan. */
  name?: string
  namespaces: readonly string[]
  /** Parameters to start a NEW plan from (template, duplicate, AI draft). */
  initial?: { name?: string; parameters: GameDayParameters; labels?: Record<string, string>; annotations?: Record<string, string> }
  taken?: readonly string[]
  onClose(): void
  onRun?(o: { namespace: string; run: string }): void
}) {
  const existing = usePlan(ns0, name0)
  const catalogue = useCatalogue()
  const safety = useSafety()
  const user = useOptionalUser()
  const toast = useToast()
  const invalidate = useInvalidateGameDays()
  const { cluster } = useWorkflowCluster()
  const canApprove = useCan(APPROVE_CHECK)
  const [graph, setGraph] = useState<StagedGraph | null>(null)
  const [namespace, setNamespace] = useState(ns0 ?? namespaces[0] ?? '')
  const [name, setName] = useState(name0 ?? initial?.name ?? '')
  const [tab, setTab] = useState<Tab>('canvas')
  const [sel, setSel] = useState<Sel>(null)
  const [busy, setBusy] = useState<string | null>(null)

  // Seed once: from the stored plan, or the initial parameters, or a blank one.
  useEffect(() => {
    if (graph) return
    if (name0) {
      if (existing.data) setGraph(planToGraph(existing.data.spec.parameters))
      return
    }
    const p = structuredClone(initial?.parameters ?? BLANK)
    if (!p.participants?.length && (user?.email || user?.name)) p.participants = [{ role: 'owner', user: user.email || user.name }]
    setGraph(planToGraph(p))
    if (!name) setName(uniqueName(initial?.name ?? 'gameday', taken))
  }, [existing.data, graph, name0, initial, user, name, taken])

  const plan = useMemo(() => (graph ? graphToPlan(graph) : undefined), [graph])
  const entries = catalogue.data?.entries ?? []
  const state = existing.data ? planState(existing.data) : undefined
  const issues = useMemo(() => (plan ? validatePlan(plan, {
    scenarios: new Set(entries.map((e) => e.id)),
    allowProductionGameDays: safety.data?.allowProductionGameDays,
    maxRunMinutes: safety.data?.maxRunMinutes,
    productionApproved: state?.approved,
  }) : []), [plan, entries, safety.data, state?.approved])
  const manifest = useMemo(() => {
    if (!plan) return undefined
    // Only our own keys: applying the controller's labels/annotations would take ownership of them.
    // Saving from the designer IS the review, so an AI draft's draft label goes; its drafted-by annotation stays.
    const ours = (r: Record<string, string> | undefined) => Object.fromEntries(Object.entries(r ?? {}).filter(([k]) => k.startsWith('adhar.io/') && k !== LABEL_DRAFT))
    const m = gameDayManifest(name, namespace, plan, ours(existing.data?.metadata.labels ?? initial?.labels))
    const annotations = ours(existing.data?.metadata.annotations ?? (name0 ? undefined : initial?.annotations))
    if (annotations && Object.keys(annotations).length) m.metadata.annotations = { ...annotations }
    return m
  }, [plan, name, namespace, existing.data, initial, name0])
  const stored = useMemo(() => (existing.data ? JSON.stringify(graphToPlan(planToGraph(existing.data.spec.parameters))) : undefined), [existing.data])
  const dirty = Boolean(plan && stored !== undefined && JSON.stringify(plan) !== stored)
  const blocking = issues.filter((i) => i.level === 'block')
  const edit = (f: (g: StagedGraph) => StagedGraph) => setGraph((g) => (g ? f(g) : g))
  const setCharter = (patch: Partial<StagedGraph['charter']>) => edit((g) => ({ ...g, charter: { ...g.charter, ...patch } }))

  const save = async () => {
    if (!manifest) return
    setBusy('Saving…')
    try {
      await applyPlan(manifest, cluster)
      toast.success(`Saved ${namespace}/${name}. The control plane validates and renders it.`)
      invalidate()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(null)
    }
  }
  const run = async (dryRun: boolean) => {
    setBusy('Starting…')
    try {
      const r = await startPlan(namespace, name, dryRun)
      invalidate()
      onRun?.({ namespace, run: r.run.name })
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(null)
    }
  }
  const approve = async () => {
    setBusy('Approving…')
    try {
      await approveProduction(namespace, name)
      toast.success('Approved for production (this version of the plan).')
      invalidate()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(null)
    }
  }

  if (name0 && existing.isLoading) return <ChaosDrawer widthKey="gameday-designer" base="max-w-6xl" title="Loading plan…" onClose={onClose}><div className="p-5"><Skeleton height={300} /></div></ChaosDrawer>
  if (name0 && existing.error) return <ChaosDrawer widthKey="gameday-designer" base="max-w-6xl" title={name0} onClose={onClose}><div className="p-5"><EmptyState tone="error" title="The plan could not be read" description={(existing.error as Error).message} /></div></ChaosDrawer>
  if (!graph || !plan) return null
  const prod = plan.environment === 'prod'
  const ownerIsMe = (plan.participants ?? []).some((p) => p.role === 'owner' && (p.user === user?.email || p.user === user?.name))

  return (
    <ChaosDrawer
      widthKey="gameday-designer"
      base="max-w-6xl"
      eyebrow={name0 ? `Game-day plan · ${namespace}` : 'New game-day plan'}
      title={plan.displayName || name || 'Untitled plan'}
      badge={<>{state ? (state.blocked ? <Badge tone="rose">invalid</Badge> : state.ready ? <Badge tone="emerald">ready</Badge> : <Badge tone="slate">rendering</Badge>) : null}{prod ? <Badge tone={state?.approved ? 'violet' : 'amber'}>{state?.approved ? 'production · approved' : 'production · needs approval'}</Badge> : null}{dirty ? <Badge tone="amber">unsaved</Badge> : null}</>}
      onClose={onClose}
      actions={
        <>
          {prod && name0 && canApprove && !ownerIsMe && !state?.approved ? <Button size="sm" variant="secondary" disabled={!!busy || dirty} onClick={() => void approve()}>Approve for production</Button> : null}
          {name0 && state?.ready && !dirty ? <Button size="sm" variant="secondary" disabled={!!busy} onClick={() => void run(true)}>Rehearse</Button> : null}
          {name0 && state?.ready && !dirty ? <Button size="sm" variant="secondary" disabled={!!busy || (prod && !state.approved)} onClick={() => void run(false)}>Run</Button> : null}
          <Button size="sm" variant="primary" disabled={!!busy || blocking.length > 0 || !NAME_RE.test(name) || !namespace} onClick={() => void save()}>{busy ?? 'Save'}</Button>
        </>
      }
    >
      <div className="space-y-3 p-4 sm:p-5">
        <ValidationStrip issues={issues} server={existing.data?.status?.validation} estimate={estimateSeconds(plan)} />
        <Tabs<Tab>
          value={tab}
          onChange={setTab}
          ariaLabel="Plan"
          tabs={[
            { id: 'canvas', label: 'Stages', icon: <TabIcon d="M3 5h5v14H3zM10 5h5v9h-5zM17 5h4v6h-4z" /> },
            { id: 'overview', label: 'Overview', icon: <TabIcon d="M4 4h7v7H4zM13 4h7v4h-7zM13 11h7v9h-7zM4 14h7v6H4z" /> },
            { id: 'scope', label: 'Scope & blast radius', icon: <TabIcon d="M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 11.5v1" /> },
            { id: 'steady', label: 'Steady state', icon: <TabIcon d="M3 12h4l3-8 4 16 3-8h4" /> },
            { id: 'abort', label: 'Abort conditions', icon: <TabIcon d="M8 3h8l5 5v8l-5 5H8l-5-5V8zM12 8v5M12 16h.01" /> },
            { id: 'people', label: 'Participants', icon: <TabIcon d="M16 20v-1.5a3.5 3.5 0 0 0-3.5-3.5h-5A3.5 3.5 0 0 0 4 18.5V20M10 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM20 20v-1.5a3.5 3.5 0 0 0-2.5-3.3M15.5 4.2a3.5 3.5 0 0 1 0 6.6" /> },
            { id: 'comms', label: 'Comms', icon: <TabIcon d="M4 5h16v11H9l-5 4z" /> },
            { id: 'schedule', label: 'Schedule', icon: <TabIcon d="M4 5h16v15H4zM4 10h16M9 3v4M15 3v4" /> },
            { id: 'runbooks', label: 'Runbooks', icon: <TabIcon d="M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3zM9 9h6M9 13h6" /> },
            { id: 'yaml', label: 'YAML', icon: <TabIcon d="m8 8-4 4 4 4M16 8l4 4-4 4M13.5 5l-3 14" /> },
          ]}
        />
        {tab === 'canvas'
          ? (
            <div className="grid gap-3 lg:grid-cols-[14rem_1fr_18rem]">
              <Palette
                onAdd={(scenario) => {
                  const stage = sel?.stage ?? graph.columns.length - 1
                  const app = graph.columns.flatMap((c) => c.faults).find((f) => f.app)?.app ?? ''
                  edit((g) => addFault(g.columns.length ? g : addStage(g), Math.max(0, stage), { scenario, app }))
                }}
                onBlock={(b) => {
                  const app = graph.columns.flatMap((c) => c.faults).find((f) => f.app)?.app ?? ''
                  if (b === 'stage') edit((g) => addStage(g))
                  if (b === 'ladder') edit((g) => escalationLadder(g, g.columns.length, 'pod-delete-one', app))
                  if (b === 'checkpoint' && sel) edit((g) => setCheckpoint(g, sel.stage, g.columns[sel.stage]?.checkpoint ? null : { question: '', timeout: '15m' }))
                }}
                entries={entries.map((e) => ({ id: e.id, title: titleOf(e, e.id), family: familyLabel(e.family), blast: e.blast }))}
                canCheckpoint={!!sel}
              />
              <Canvas graph={graph} sel={sel} onSelect={setSel} edit={edit} />
              <Inspector graph={graph} sel={sel} edit={edit} onDeselect={() => setSel(null)} scenarios={entries.map((e) => e.id)} />
            </div>
          )
          : null}
        {tab === 'overview'
          ? (
            <Form>
              <Field label="Name" required hint={name0 ? 'fixed once saved' : 'DNS-1123'}>
                <Input value={name} disabled={!!name0} onChange={(e) => setName(e.target.value.toLowerCase())} />
              </Field>
              <Field label="Project namespace" required>
                <Select value={namespace} disabled={!!name0} onChange={(e) => setNamespace(e.target.value)} options={(ns0 && !namespaces.includes(ns0) ? [ns0, ...namespaces] : namespaces).map((n) => ({ value: n, label: n }))} />
              </Field>
              <Field label="Title"><Input value={plan.displayName ?? ''} maxLength={80} onChange={(e) => setCharter({ displayName: e.target.value || undefined })} /></Field>
              <Field label="Type">
                <Select value={plan.type ?? 'exploratory'} onChange={(e) => setCharter({ type: e.target.value as GameDayType })} options={GAMEDAY_TYPES.map((t) => ({ value: t, label: TYPE_LABEL[t] }))} />
              </Field>
              <Field label="Objective" required className="sm:col-span-2"><Textarea rows={3} maxLength={500} value={plan.objective} onChange={(e) => setCharter({ objective: e.target.value })} /></Field>
              <Field label="Environment" required>
                <Select value={plan.environment} onChange={(e) => setCharter({ environment: e.target.value as GameDayEnvironment })} options={ENVIRONMENTS.map((e) => ({ value: e, label: e }))} />
              </Field>
              <Field label="Mode">
                <Select value={plan.mode ?? 'attended'} onChange={(e) => setCharter({ mode: e.target.value as 'attended' | 'unattended' })} options={[{ value: 'attended', label: 'attended' }, { value: 'unattended', label: 'unattended (non-production)' }]} />
              </Field>
              <Field label="Program" hint="groups recurring plans"><Input value={plan.program ?? ''} onChange={(e) => setCharter({ program: e.target.value || undefined })} /></Field>
              <Checkbox label="Rehearsal by default (dry run)" checked={plan.dryRun === true} onChange={(e) => setCharter({ dryRun: e.target.checked || undefined })} />
            </Form>
          )
          : null}
        {tab === 'scope' ? <Scope plan={plan} namespace={existing.data?.status?.namespace} /> : null}
        {tab === 'steady' ? <SteadyState plan={plan} set={setCharter} /> : null}
        {tab === 'abort' ? <AbortTab plan={plan} set={setCharter} /> : null}
        {tab === 'people' ? <People plan={plan} set={setCharter} /> : null}
        {tab === 'comms'
          ? (
            <Form>
              <Field label="Channels" hint="comma-separated: inapp, email, chat">
                <Input value={(plan.comms?.channels ?? []).join(', ')} onChange={(e) => setCharter({ comms: { ...plan.comms, channels: list(e.target.value).filter((c) => ['inapp', 'email', 'chat'].includes(c)) as Array<'inapp' | 'email' | 'chat'> } })} />
              </Field>
              <Field label="Announce before" hint="e.g. 24h, 1h, 10m"><Input value={(plan.comms?.announce ?? []).join(', ')} onChange={(e) => setCharter({ comms: { ...plan.comms, announce: list(e.target.value) } })} /></Field>
              <Checkbox label="Silence paging receivers for the run window" description="Detection is still measured from ALERTS." checked={plan.comms?.silencePaging === true} onChange={(e) => setCharter({ comms: { ...plan.comms, silencePaging: e.target.checked || undefined } })} />
            </Form>
          )
          : null}
        {tab === 'schedule'
          ? (
            <Form>
              <Field label="Start at" hint="ISO date-time"><Input value={plan.schedule?.at ?? ''} placeholder="2027-01-14T10:00:00+08:00" onChange={(e) => setCharter({ schedule: { ...plan.schedule, at: e.target.value || undefined } })} /></Field>
              <Field label="Window"><Input value={plan.schedule?.window ?? ''} placeholder="2h" onChange={(e) => setCharter({ schedule: { ...plan.schedule, window: e.target.value || undefined } })} /></Field>
              <Field label="Recurring (cron)" hint="unattended, non-production only; one per line" className="sm:col-span-2">
                <Textarea rows={2} value={(plan.schedule?.cron ?? []).join('\n')} onChange={(e) => setCharter({ schedule: { ...plan.schedule, cron: e.target.value.split('\n').map((s) => s.trim()).filter(Boolean) } })} />
              </Field>
              <Field label="Timezone"><Input value={plan.schedule?.timezone ?? ''} placeholder="Asia/Singapore" onChange={(e) => setCharter({ schedule: { ...plan.schedule, timezone: e.target.value || undefined } })} /></Field>
            </Form>
          )
          : null}
        {tab === 'runbooks'
          ? (
            <Form>
              <Field label="Runbooks" hint="one URL per line" className="sm:col-span-2"><Textarea rows={3} value={(plan.runbooks ?? []).join('\n')} onChange={(e) => setCharter({ runbooks: lines(e.target.value) })} /></Field>
              <Field label="Dashboards" hint="one URL per line" className="sm:col-span-2"><Textarea rows={3} value={(plan.dashboards ?? []).join('\n')} onChange={(e) => setCharter({ dashboards: lines(e.target.value) })} /></Field>
              <Field label="Action items go to">
                <Select value={plan.actionItems?.tracker ?? 'gitea'} onChange={(e) => setCharter({ actionItems: { ...plan.actionItems, tracker: e.target.value as 'gitea' | 'plane' } })} options={[{ value: 'gitea', label: 'Gitea issues' }, { value: 'plane', label: 'Plane' }]} />
              </Field>
              <Field label={plan.actionItems?.tracker === 'plane' ? 'Plane project' : 'Repository'} hint={plan.actionItems?.tracker === 'plane' ? 'project id' : 'org/repo'}>
                <Input value={plan.actionItems?.repo ?? ''} onChange={(e) => setCharter({ actionItems: { ...plan.actionItems, repo: e.target.value || undefined } })} />
              </Field>
            </Form>
          )
          : null}
        {tab === 'yaml' && manifest ? <pre className="max-h-[60vh] overflow-auto rounded-xl border border-edge-default bg-surface-sunken p-3 font-mono text-[11.5px] text-content">{toYaml(manifest as unknown as Record<string, unknown>)}</pre> : null}
      </div>
    </ChaosDrawer>
  )
}

const list = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean)
const lines = (s: string) => {
  const l = s.split('\n').map((x) => x.trim()).filter(Boolean)
  return l.length ? l : undefined
}

function Form({ children }: { children: ReactNode }) {
  return <div className="grid gap-3 rounded-xl border border-edge-default bg-surface-raised p-4 sm:grid-cols-2">{children}</div>
}

function ValidationStrip({ issues, server, estimate }: { issues: ReturnType<typeof validatePlan>; server?: Array<{ level: string; message: string }>; estimate: number }) {
  const all = [...issues, ...(server ?? []).filter((s) => !issues.some((i) => i.message === s.message)).map((s) => ({ ...s, server: true }))]
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-xl border border-edge-default bg-surface-raised px-3 py-2 text-[12px]">
      <span className="text-content-subtle">Estimated {fmtSeconds(estimate)}</span>
      {all.length === 0 ? <Badge tone="emerald">valid</Badge> : null}
      {all.map((i, n) => <Badge key={n} tone={i.level === 'block' ? 'rose' : i.level === 'confirm' ? 'amber' : 'slate'}>{'server' in i ? 'platform: ' : ''}{i.message}</Badge>)}
    </div>
  )
}

function Palette({ entries, onAdd, onBlock, canCheckpoint }: { entries: Array<{ id: string; title: string; family: string; blast: string }>; onAdd(id: string): void; onBlock(b: 'stage' | 'ladder' | 'checkpoint'): void; canCheckpoint: boolean }) {
  const families = [...new Set(entries.map((e) => e.family))]
  return (
    <aside className="space-y-3 rounded-xl border border-edge-default bg-surface-raised p-3" aria-label="Palette">
      <div>
        <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-content-subtle">Building blocks</div>
        <div className="flex flex-wrap gap-1">
          <Button size="xs" variant="secondary" onClick={() => onBlock('stage')}>+ Stage</Button>
          <Button size="xs" variant="secondary" disabled={!canCheckpoint} onClick={() => onBlock('checkpoint')}>Checkpoint</Button>
          <Button size="xs" variant="secondary" onClick={() => onBlock('ladder')}>Escalation ladder</Button>
        </div>
      </div>
      {families.map((f) => (
        <div key={f}>
          <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-content-subtle">{f}</div>
          <ul className="space-y-0.5">
            {entries.filter((e) => e.family === f).map((e) => (
              <li key={e.id}>
                <button type="button" onClick={() => onAdd(e.id)} className="w-full rounded-md px-1.5 py-1 text-left text-[12px] text-content hover:bg-surface-sunken">
                  {e.title} <span className="text-[10.5px] text-content-subtle">{e.blast}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </aside>
  )
}

function Canvas({ graph, sel, onSelect, edit }: { graph: StagedGraph; sel: Sel; onSelect(s: Sel): void; edit(f: (g: StagedGraph) => StagedGraph): void }) {
  return (
    <div className="flex min-h-64 gap-2 overflow-x-auto rounded-xl border border-edge-default bg-surface-sunken p-3" aria-label="Stages">
      {graph.load?.length ? <div className="shrink-0 self-start rounded-lg bg-sky-50 px-2 py-1.5 text-[11.5px] text-sky-800 dark:bg-sky-500/10">Load: {graph.load.map((l) => `${l.app} ${l.rate}`).join(', ')}</div> : null}
      {graph.columns.map((c, i) => (
        <div key={i} className="flex shrink-0 items-start gap-2">
          {c.checkpoint ? <div className="self-start rounded-lg bg-amber-50 px-2 py-1.5 text-[11px] font-medium text-amber-800 dark:bg-amber-500/10 dark:text-amber-200" title={c.checkpoint.question}>Checkpoint</div> : null}
          <div className={cn('w-52 rounded-xl border bg-surface-raised p-2', sel?.stage === i && sel.fault === undefined ? 'border-edge-strong ring-2 ring-brand-500/40' : 'border-edge-default')}>
            <div className="mb-1.5 flex items-center gap-1">
              <button type="button" onClick={() => onSelect({ stage: i })} className="min-w-0 flex-1 truncate text-left text-[12px] font-semibold text-content">{i + 1}. {c.name}</button>
              <button type="button" aria-label="Move left" disabled={i === 0} onClick={() => edit((g) => moveStage(g, i, i - 1))} className="text-content-subtle disabled:opacity-30">‹</button>
              <button type="button" aria-label="Move right" disabled={i === graph.columns.length - 1} onClick={() => edit((g) => moveStage(g, i, i + 1))} className="text-content-subtle disabled:opacity-30">›</button>
              <button type="button" aria-label="Remove stage" disabled={graph.columns.length === 1} onClick={() => { edit((g) => removeStage(g, i)); onSelect(null) }} className="text-content-subtle hover:text-rose-600 disabled:opacity-30">✕</button>
            </div>
            {c.faults.length === 0 ? <p className="text-[11px] text-content-subtle">Select this stage, then pick a scenario.</p> : null}
            <ul className="space-y-1">
              {c.faults.map((f, j) => (
                <li key={j}>
                  <button type="button" onClick={() => onSelect({ stage: i, fault: j })} className={cn('w-full rounded-lg border px-2 py-1 text-left text-[11.5px]', sel?.stage === i && sel.fault === j ? 'border-transparent bg-brand-500/10' : 'border-edge-default')}>
                    <div className="font-medium text-content">{f.scenario}</div>
                    <div className="text-content-subtle">{f.app || <span className="text-rose-600">app?</span>} · {f.mode ?? 'one'}{f.mode === 'percent' ? ` ${f.percent ?? '?'}%` : ''} · {f.duration ?? '60s'}</div>
                  </button>
                </li>
              ))}
            </ul>
            {c.alerts?.length ? <div className="mt-1 text-[10.5px] text-content-subtle">expects {c.alerts.map((a) => a.name || 'an alert').join(', ')}</div> : null}
          </div>
        </div>
      ))}
    </div>
  )
}

function Inspector({ graph, sel, edit, onDeselect, scenarios }: { graph: StagedGraph; sel: Sel; edit(f: (g: StagedGraph) => StagedGraph): void; onDeselect(): void; scenarios: string[] }) {
  if (!sel || !graph.columns[sel.stage]) return <aside className="rounded-xl border border-edge-default bg-surface-raised p-3 text-[12px] text-content-subtle">Select a stage or a fault to edit it.</aside>
  const col = graph.columns[sel.stage]
  if (sel.fault !== undefined && col.faults[sel.fault]) {
    const f = col.faults[sel.fault]
    const set = (patch: Partial<GameDayFault>) => edit((g) => updateFault(g, sel.stage, sel.fault!, prunePatch({ ...f, ...patch })))
    return (
      <aside className="space-y-2 rounded-xl border border-edge-default bg-surface-raised p-3">
        <div className="text-[12px] font-semibold text-content">Fault</div>
        <Field label="Scenario"><Select value={f.scenario} onChange={(e) => set({ scenario: e.target.value })} options={[...new Set([f.scenario, ...scenarios])].map((s) => ({ value: s, label: s }))} /></Field>
        <Field label="Application"><Input value={f.app} onChange={(e) => set({ app: e.target.value.toLowerCase() })} /></Field>
        <Field label="Target"><Select value={f.mode ?? 'one'} onChange={(e) => set({ mode: e.target.value as FaultMode })} options={FAULT_MODES.map((m) => ({ value: m, label: m }))} /></Field>
        {f.mode === 'percent' ? <Field label="Percent"><Input type="number" min={1} max={100} value={String(f.percent ?? '')} onChange={(e) => set({ percent: e.target.value ? Number(e.target.value) : undefined })} /></Field> : null}
        <Field label="Duration" hint="≤ 10m"><Input value={f.duration ?? ''} placeholder="60s" onChange={(e) => set({ duration: e.target.value || undefined })} /></Field>
        <Field label="Probe path"><Input value={f.probe?.path ?? ''} placeholder="/" onChange={(e) => set({ probe: e.target.value ? { ...f.probe, path: e.target.value } : undefined })} /></Field>
        <Field label="Recovers within"><Input value={f.expect?.recoveryWithin ?? ''} placeholder="2m" onChange={(e) => set({ expect: e.target.value ? { recoveryWithin: e.target.value } : undefined })} /></Field>
        <Field label="Database" hint="failover scenarios"><Input value={f.database ?? ''} onChange={(e) => set({ database: e.target.value || undefined })} /></Field>
        <Field label="Batch job" hint="batch scenarios"><Input value={f.batchJob ?? ''} onChange={(e) => set({ batchJob: e.target.value || undefined })} /></Field>
        <Button size="xs" variant="danger" onClick={() => { edit((g) => removeFault(g, sel.stage, sel.fault!)); onDeselect() }}>Remove fault</Button>
      </aside>
    )
  }
  return (
    <aside className="space-y-2 rounded-xl border border-edge-default bg-surface-raised p-3">
      <div className="text-[12px] font-semibold text-content">Stage {sel.stage + 1}</div>
      <Field label="Name" hint="a-z 0-9 -"><Input value={col.name} maxLength={30} onChange={(e) => edit((g) => updateStage(g, sel.stage, { name: e.target.value.toLowerCase() }))} /></Field>
      <Field label="If a hypothesis breaks">
        <Select value={col.onHypothesisFailure ?? 'ask'} onChange={(e) => edit((g) => updateStage(g, sel.stage, { onHypothesisFailure: e.target.value as OnHypothesisFailure }))} options={ON_FAILURE.map((o) => ({ value: o, label: o === 'ask' ? 'ask at the next checkpoint' : o === 'stop' ? 'stop the game day' : 'continue' }))} />
      </Field>
      <Checkbox label="Checkpoint before this stage" checked={!!col.checkpoint} onChange={(e) => edit((g) => setCheckpoint(g, sel.stage, e.target.checked ? { question: '', timeout: '15m' } : null))} />
      {col.checkpoint
        ? (
          <>
            <Field label="Question"><Input value={col.checkpoint.question ?? ''} maxLength={200} onChange={(e) => edit((g) => setCheckpoint(g, sel.stage, { ...col.checkpoint, question: e.target.value }))} /></Field>
            <Field label="Aborts after"><Input value={col.checkpoint.timeout ?? ''} placeholder="15m" onChange={(e) => edit((g) => setCheckpoint(g, sel.stage, { ...col.checkpoint, timeout: e.target.value || undefined }))} /></Field>
          </>
        )
        : null}
      <Field label="Expected alerts" hint="name@within, comma-separated">
        <Input
          value={(col.alerts ?? []).map((a) => `${a.name ?? ''}${a.within ? `@${a.within}` : ''}`).join(', ')}
          onChange={(e) => edit((g) => updateStage(g, sel.stage, { alerts: list(e.target.value).map((s) => { const [name, within] = s.split('@'); return { ...(name ? { name } : {}), ...(within ? { within } : {}) } }) }))}
        />
      </Field>
    </aside>
  )
}

function prunePatch(f: GameDayFault): GameDayFault {
  return Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined)) as unknown as GameDayFault
}

function Scope({ plan, namespace }: { plan: GameDayParameters; namespace?: string }) {
  return (
    <div className="rounded-xl border border-edge-default bg-surface-raised p-4">
      <ul className="space-y-1.5 text-[12.5px]">
        {plan.stages.map((s, i) => (
          <li key={i}>
            <span className="font-semibold text-content">{i + 1}. {s.name}</span>
            <ul className="ml-4 list-disc text-content-muted">
              {s.faults.map((f, j) => <li key={j}>{f.scenario}: {blastSentence(f, undefined, namespace ?? `the ${plan.environment} environment`)} for {f.duration ?? '60s'}</li>)}
            </ul>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-[11px] text-content-subtle">Replica counts and the namespace come from the platform once the plan is saved (status.targets).</p>
    </div>
  )
}

function SteadyState({ plan, set }: { plan: GameDayParameters; set(p: Partial<GameDayParameters>): void }) {
  const slis = plan.steadyState?.slis ?? []
  const put = (next: Sli[]) => set({ steadyState: { ...plan.steadyState, slis: next } })
  return (
    <div className="space-y-2 rounded-xl border border-edge-default bg-surface-raised p-4">
      <Field label="Hold steady state for"><Input value={plan.steadyState?.holdFor ?? ''} placeholder="5m" onChange={(e) => set({ steadyState: { ...plan.steadyState, holdFor: e.target.value || undefined } })} /></Field>
      {slis.map((s, i) => (
        <div key={i} className="grid gap-2 sm:grid-cols-[1fr_1fr_1fr_1fr_auto]">
          <Input aria-label="SLI name" value={s.name} onChange={(e) => put(slis.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
          <Select aria-label="kind" value={s.kind} onChange={(e) => put(slis.map((x, j) => (j === i ? { ...x, kind: e.target.value as SliKind } : x)))} options={SLI_KINDS.map((k) => ({ value: k, label: k }))} />
          <Input aria-label="app" placeholder="app" value={s.app ?? ''} onChange={(e) => put(slis.map((x, j) => (j === i ? { ...x, app: e.target.value || undefined } : x)))} />
          <Input aria-label="objective" placeholder=">= 99%" value={s.objective} onChange={(e) => put(slis.map((x, j) => (j === i ? { ...x, objective: e.target.value } : x)))} />
          <Button size="xs" variant="ghost" onClick={() => put(slis.filter((_, j) => j !== i))}>✕</Button>
          {s.kind === 'promql' ? <Textarea className="sm:col-span-5" rows={2} placeholder="PromQL; $NS is the environment namespace" value={s.query ?? ''} onChange={(e) => put(slis.map((x, j) => (j === i ? { ...x, query: e.target.value } : x)))} /> : null}
        </div>
      ))}
      <Button size="xs" variant="secondary" onClick={() => put([...slis, { name: `sli-${slis.length + 1}`, kind: 'http-availability', objective: '>= 99%' }])}>+ SLI</Button>
    </div>
  )
}

function AbortTab({ plan, set }: { plan: GameDayParameters; set(p: Partial<GameDayParameters>): void }) {
  const rows = plan.abortWhen ?? []
  const put = (next: AbortCondition[]) => set({ abortWhen: next.length ? next : undefined })
  return (
    <div className="space-y-2 rounded-xl border border-edge-default bg-surface-raised p-4">
      {rows.map((r, i) => (
        <div key={i} className="grid gap-2 sm:grid-cols-[1fr_6rem_6rem_6rem_auto] items-center">
          <Input aria-label="SLI" placeholder="sli name" value={r.sli ?? ''} onChange={(e) => put(rows.map((x, j) => (j === i ? { ...x, sli: e.target.value || undefined } : x)))} />
          <Input aria-label="below" placeholder="below" value={r.below === undefined ? '' : String(r.below)} onChange={(e) => put(rows.map((x, j) => (j === i ? { ...x, below: e.target.value === '' ? undefined : Number(e.target.value) } : x)))} />
          <Input aria-label="above" placeholder="above" value={r.above === undefined ? '' : String(r.above)} onChange={(e) => put(rows.map((x, j) => (j === i ? { ...x, above: e.target.value === '' ? undefined : Number(e.target.value) } : x)))} />
          <Input aria-label="for" placeholder="1m" value={r.for ?? ''} onChange={(e) => put(rows.map((x, j) => (j === i ? { ...x, for: e.target.value || undefined } : x)))} />
          <Button size="xs" variant="ghost" onClick={() => put(rows.filter((_, j) => j !== i))}>✕</Button>
        </div>
      ))}
      <div className="flex flex-wrap gap-1">
        <Button size="xs" variant="secondary" onClick={() => put([...rows, { sli: plan.steadyState?.slis?.[0]?.name, below: 95, for: '1m' }])}>+ SLI floor</Button>
        <Button size="xs" variant="secondary" onClick={() => put([...rows, { alerts: { severity: 'critical' } }])}>+ Critical alert</Button>
        <Button size="xs" variant="secondary" onClick={() => put([...rows, { deploy: true }])}>+ Redeploy during run</Button>
        <Button size="xs" variant="secondary" onClick={() => put([...rows, { errorBudgetConsumed: '5%' }])}>+ Error budget</Button>
      </div>
      {rows.filter((r) => !r.sli).map((r, i) => <p key={i} className="text-[11.5px] text-content-muted">{r.alerts ? `Abort on a ${r.alerts.severity} alert` : r.deploy ? 'Abort if a target is redeployed' : r.errorBudgetConsumed ? `Abort at ${r.errorBudgetConsumed} error budget` : 'Other condition'}</p>)}
    </div>
  )
}

function People({ plan, set }: { plan: GameDayParameters; set(p: Partial<GameDayParameters>): void }) {
  const ps = plan.participants ?? []
  const put = (next: Participant[]) => set({ participants: next.length ? next : undefined })
  return (
    <div className="space-y-2 rounded-xl border border-edge-default bg-surface-raised p-4">
      {ps.map((p, i) => (
        <div key={i} className="grid items-center gap-2 sm:grid-cols-[9rem_1fr_1fr_auto_auto]">
          <Select aria-label="role" value={p.role} onChange={(e) => put(ps.map((x, j) => (j === i ? { ...x, role: e.target.value as ParticipantRole } : x)))} options={ROLES.map((r) => ({ value: r, label: r }))} />
          <Input aria-label="user" placeholder="user (email or username)" value={p.user ?? ''} onChange={(e) => put(ps.map((x, j) => (j === i ? { ...x, user: e.target.value || undefined } : x)))} />
          <Input aria-label="group" placeholder="or group" value={p.group ?? ''} onChange={(e) => put(ps.map((x, j) => (j === i ? { ...x, group: e.target.value || undefined } : x)))} />
          {p.role === 'responder' ? <Checkbox label="briefed" checked={p.briefed !== false} onChange={(e) => put(ps.map((x, j) => (j === i ? { ...x, briefed: e.target.checked ? undefined : false } : x)))} /> : <span />}
          <Button size="xs" variant="ghost" onClick={() => put(ps.filter((_, j) => j !== i))}>✕</Button>
        </div>
      ))}
      <Button size="xs" variant="secondary" onClick={() => put([...ps, { role: 'observer' }])}>+ Participant</Button>
      <p className="text-[11px] text-content-subtle">Owner and coordinator start the run; approvers (or the owner) decide checkpoints; an unbriefed responder sees the run room in blind view.</p>
    </div>
  )
}
