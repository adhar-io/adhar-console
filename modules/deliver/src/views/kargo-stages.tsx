import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Button,
  Card,
  CardBody,
  CardHeader,
  EmptyState,
  Modal,
  PageActions,
  SearchInput,
  Spinner,
  StatusBadge,
  useAccessReview,
  useAssistAction,
  useAssistReadable,
  useCan,
  useToast,
  type StatusKind,
  DrawerWidenButton,
  useDrawerWidth,
} from '@adhar/shell-ui'
import { cn, formatAbsolute, formatRelative } from '@adhar/utils'
import { segmentClass, segmentedTrackClass } from '@adhar/shell-ui'
import { kargo } from '@adhar/api-clients'
import { StatTile } from '../components/stat-tile.tsx'
import { chaosReportsHref, freightCommit } from '../data/chaos-link.ts'
import { inAppLink } from '../data/nav.ts'
import { useUrlParam, writeUrlParam } from '../data/url-param.ts'

/** A freight by id, named by its application and build (see kargo.freightDisplayName). */
function freightName(list: readonly kargo.Freight[], id: string): string {
  const f = list.find((x) => x.id === id)
  return f ? kargo.freightDisplayName(f) : id.slice(0, 12)
}
import {
  CanvasBtn,
  edgeBetween,
  GraphCanvas,
  layoutLayers,
  statusHex,
  type CanvasEdge,
} from '../components/canvas.tsx'
import {
  useApproveFreight,
  useFreight,
  usePromote,
  usePromotions,
  useRefreshStage,
  useApplications,
  useRefreshWarehouse,
  useStages,
  useWarehouses,
} from '../data/delivery.ts'
import { orderStages, stageStatus } from '../data/stage-order.ts'
import { kargoListStagesCheck, useAbortVerification, useReverify, useStagesRaw, useTerminatePromotion } from '../data/kargo-api.ts'
import {
  actorLabel,
  downstreamPlan,
  filterPromotions,
  formatDuration,
  freightHistory,
  kargoErrorKind,
  type PromotionPhaseFilter,
  promotionMs,
  type RawStageFull,
  stageConfig,
  verificationActions,
} from '../data/kargo-detail.ts'
import { AutoBadge, ConfirmAction, type ConfirmRequest, FreightDrawer, KIcon, PromotionSteps, StageConfigTab, StageEventsTab, StageHistoryTab, type StageTab, StageTabs } from './kargo-extras.tsx'
import { kargoAbortCheck, kargoApproveCheck, kargoPromoteChecks, kargoRefreshStageCheck, kargoRefreshWarehouseCheck } from '../data/access.ts'
import { afterRender, heldFreight, kargoStageFacts, promoteRisk, promoteSummary, resolveFreight, stageFreightChoices } from '../data/assist-facts.ts'

const HEALTH_KIND: Record<string, StatusKind> = {
  Healthy: 'healthy',
  Unhealthy: 'degraded',
  Progressing: 'progressing',
  Unknown: 'unknown',
}
const PROMO_KIND: Record<string, StatusKind> = {
  Succeeded: 'healthy',
  Running: 'progressing',
  Pending: 'info',
  Failed: 'failed',
  Errored: 'failed',
  Aborted: 'paused',
  Unknown: 'unknown',
}
/** Kargo reports the verification as an Argo Rollouts AnalysisRun phase. */
function verificationKind(phase?: string): StatusKind {
  switch (phase) {
    case 'Successful':
      return 'healthy'
    case 'Failed':
    case 'Error':
      return 'failed'
    case 'Running':
    case 'Pending':
      return 'progressing'
    default:
      return 'unknown'
  }
}

/**
 * A stage is "moving" when a promotion is running against it.
 *
 * `status.phase` is deprecated and reports `NotApplicable` on a current
 * cluster, so `status.health` is checked first here too — otherwise a stage
 * that is actively progressing never looks busy.
 */
function isBusy(s: kargo.Stage): boolean {
  return stageStatus(s).kind === 'progressing' || !!s.currentPromotion
}

/** A shared stage carrying more than one application's freight — shown per app, never as one "current" freight. */
function multiApp(s: kargo.Stage): boolean {
  return kargo.isSharedStage(s) && Object.keys(s.freightByOrigin ?? {}).length + (s.origins?.length ?? 0) > 1
}

/** `app  alias` lines for a shared stage. */
function AppFreightList({ stage: s, freightList, max = 4 }: { stage: kargo.Stage; freightList: kargo.Freight[]; max?: number }) {
  const apps = [...new Set([...(s.origins ?? []), ...Object.keys(s.freightByOrigin ?? {})])].sort()
  return (
    <ul className="space-y-0.5">
      {apps.slice(0, max).map((app) => {
        const id = s.freightByOrigin?.[app]
        const f = id ? freightList.find((x) => x.id === id) : undefined
        return (
          <li key={app} className="flex min-w-0 items-center gap-1.5 text-[10px]">
            <span className="max-w-[55%] shrink-0 truncate text-content-muted" title={app}>{app}</span>
            {id
              ? <code className="truncate rounded bg-surface-sunken px-1 font-mono font-semibold text-content" title={id}>{f ? kargo.freightDisplayName(f) : id.slice(0, 12)}</code>
              : <span className="text-content-subtle">no freight</span>}
          </li>
        )
      })}
      {apps.length > max ? <li className="text-[10px] text-content-subtle">+{apps.length - max} more</li> : null}
    </ul>
  )
}

/* ─────────── canvas layout constants ─────────── */

const NODE_W = 268
const NODE_H = 142
const COL_GAP = 96
const ROW_GAP = 26

/* ─────────── view preference ─────────── */

type PipelineView = 'canvas' | 'list'
interface Prefs {
  view: PipelineView
  /** Kargo project (namespace) the page is scoped to. */
  project?: string
}
const PREFS_KEY = 'adhar.deliver.kargo.prefs.v1'
const DEFAULT_PREFS: Prefs = { view: 'canvas' }

function loadPrefs(): Prefs {
  try {
    const raw = globalThis.localStorage?.getItem(PREFS_KEY)
    return raw ? { ...DEFAULT_PREFS, ...(JSON.parse(raw) as Partial<Prefs>) } : DEFAULT_PREFS
  } catch {
    return DEFAULT_PREFS
  }
}

/**
 * Kargo promotion pipeline — everything the `kargo` CLI and dashboard expose
 * for a project, on one page, all read from and written to the Kargo CRDs
 * through the console's Kubernetes gateway (the signed-in user's RBAC applies):
 *
 *  - a stats strip (stages by phase, verification, freight, running / failed
 *    promotions) whose tiles filter the pipeline;
 *  - the pipeline as a pan/zoom canvas — stages placed by dependency depth on a
 *    dotted ground, upstream subscriptions drawn as edges that animate while a
 *    promotion is running, with fit-to-view / full-page and a list fallback that
 *    keeps the original tier columns;
 *  - a stage detail panel: current freight and its artifacts, verification,
 *    upstream / downstream, recent promotions, and the stage actions;
 *  - warehouses with their subscriptions, discovery interval, last freight and
 *    a "Discover now" action;
 *  - the freight inventory with search, warehouse filter, where each bundle is
 *    live / verified / approved, and manual approval for a stage;
 *  - promotion history with search, stage / outcome filters, who started each
 *    one, how long it took and its steps, and abort for running promotions;
 *  - warehouses drawn on the canvas as the source of each chain, auto / manual
 *    promotion per stage, and a freight panel showing where one bundle stands
 *    in every stage.
 *
 * Every write is confirmed first. Deep links:
 * `?section=stages&project=<kargo project>&stage=<name>&freight=<id>`.
 */
export function KargoStages() {
  const stages = useStages()
  const freight = useFreight()
  const warehouses = useWarehouses()
  const promotions = usePromotions()
  const promote = usePromote()
  const terminate = useTerminatePromotion()
  const reverify = useReverify()
  const abortVerification = useAbortVerification()
  const approve = useApproveFreight()
  const refreshWarehouse = useRefreshWarehouse()
  const refreshStage = useRefreshStage()
  const toast = useToast()
  const [promoteFor, setPromoteFor] = useState<kargo.Stage | null>(null)
  const [approveFor, setApproveFor] = useState<kargo.Freight | null>(null)
  const [phaseF, setPhaseF] = useState<'all' | 'attention' | 'active' | 'steady'>('all')
  const [search, setSearch] = useState('')
  const [warehouseF, setWarehouseF] = useState('all')
  const [prefs, setPrefsState] = useState<Prefs>(() => loadPrefs())
  /** The write waiting for a yes — every action on this page goes through it. */
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null)
  const [promoQ, setPromoQ] = useState('')
  const [promoStage, setPromoStage] = useState('all')
  const [promoPhase, setPromoPhase] = useState<PromotionPhaseFilter>('all')
  const [openPromo, setOpenPromo] = useState<string | null>(null)
  const narrow = useNarrowScreen()

  const setPrefs = (patch: Partial<Prefs>) =>
    setPrefsState((p) => {
      const next = { ...p, ...patch }
      try {
        globalThis.localStorage?.setItem(PREFS_KEY, JSON.stringify(next))
      } catch {
        /* storage unavailable — the preference just doesn't persist */
      }
      return next
    })

  // One Kargo project at a time: every project has its own `dev`/`test`/`prod`
  // (shared stages are named after the environment), so a cluster-wide graph
  // keyed by stage name would merge different projects' chains.
  const kargoProjects = useMemo(() => [...new Set((stages.data ?? []).map((s) => s.project))].sort(), [stages.data])
  // `?project=<kargo project>` — a link that names a project selects it, once
  // the stages have loaded and only if it exists (otherwise the page stays on
  // the remembered project). Applied once per link: picking another project
  // afterwards clears the param, so the stage list's refetches cannot pull the
  // page back.
  // Only while the URL is this page: `project` is also Environments' and
  // Scans' param, and this view can still be mounted when Back lands there.
  const urlProject = useUrlParam('project')
  const urlSection = useUrlParam('section')
  const linkedProject = urlSection === 'stages' ? urlProject : undefined
  const linkedKnown = !!linkedProject && kargoProjects.includes(linkedProject)
  // The open stage and the open freight live in the URL (`&stage=` /
  // `&freight=`), so a link lands on the panel and Back closes it.
  const onThisPage = urlSection === undefined || urlSection === 'stages'
  const urlStage = useUrlParam('stage')
  const urlFreight = useUrlParam('freight')
  const selected = onThisPage ? urlStage ?? null : null
  const setSelected = (name: string | null) => writeUrlParam('stage', name ?? undefined)
  const setOpenFreight = (id: string | null) => writeUrlParam('freight', id ?? undefined)
  useEffect(() => {
    if (!linkedProject || !linkedKnown) return
    setPrefs({ project: linkedProject })
  }, [linkedProject, linkedKnown])
  const activeProject = prefs.project && kargoProjects.includes(prefs.project) ? prefs.project : kargoProjects[0]
  // RBAC for the project on screen (docs/rbac.md) — asked once per project,
  // not per stage: Kargo roles are granted per project namespace.
  const canPromote = useCan(kargoPromoteChecks(activeProject), { enabled: !!activeProject })
  const canApprove = useCan(kargoApproveCheck(activeProject), { enabled: !!activeProject })
  const canAbort = useCan(kargoAbortCheck(activeProject), { enabled: !!activeProject })
  const canRefreshStage = useCan(kargoRefreshStageCheck(activeProject), { enabled: !!activeProject })
  const canRefreshWarehouse = useCan(kargoRefreshWarehouseCheck(activeProject), { enabled: !!activeProject })
  const inProject = <T extends { project: string }>(list: T[] | undefined) => (list ?? []).filter((x) => !activeProject || x.project === activeProject)
  const stageList = useMemo(() => inProject(stages.data), [stages.data, activeProject])
  const freightList = useMemo(() => inProject(freight.data), [freight.data, activeProject])
  const warehouseList = useMemo(() => inProject(warehouses.data), [warehouses.data, activeProject])
  const promotionList = useMemo(() => inProject(promotions.data), [promotions.data, activeProject])
  // Read access to Kargo at all — tells "you can't see it" from "nothing is there".
  const listAccess = useAccessReview(kargoListStagesCheck(), { enabled: stages.isSuccess && kargoProjects.length === 0 })
  // Re-running or aborting a verification patches the Stage, and Kargo's
  // admission webhook also asks for its `promote` verb on that stage.
  const canVerify = canRefreshStage && canPromote
  // The stages unflattened: configuration, freight history, verification ids.
  const rawStages = useStagesRaw(activeProject)
  const rawByName = useMemo(() => new Map<string, RawStageFull>((rawStages.data ?? []).map((r) => [r.metadata.name, r])), [rawStages.data])
  const autoOf = (name: string) => stageConfig(rawByName.get(name)).autoPromotion
  const chain = useMemo(() => orderStages(stageList), [stageList])
  const openFreight = useMemo(() => (onThisPage && urlFreight ? freightList.find((f) => f.id === urlFreight) ?? null : null), [onThisPage, urlFreight, freightList])
  const shownPromotions = useMemo(
    () => filterPromotions(promotionList, { q: promoQ, stage: promoStage, phase: promoPhase }, (id) => freightName(freightList, id)),
    [promotionList, promoQ, promoStage, promoPhase, freightList],
  )

  const stats = useMemo(() => {
    const s = { steady: 0, active: 0, failed: 0, unhealthy: 0, verifying: 0, running: 0, failedPromos: 0 }
    for (const st of stageList) {
      // Read through `stageStatus`: Kargo deprecated `status.phase` and a
      // current cluster reports `NotApplicable` for every stage, so counting
      // phases directly made this strip read 0 steady / 0 active / 0 needing
      // attention while three stages sat there healthy and verified.
      const kind = stageStatus(st).kind
      if (kind === 'healthy') s.steady++
      if (kind === 'progressing') s.active++
      if (kind === 'failed') s.failed++
      if (st.health === 'Unhealthy') s.unhealthy++
      if (st.verification?.phase === 'Running' || st.verification?.phase === 'Pending') s.verifying++
    }
    for (const p of promotionList) {
      if (p.phase === 'Running' || p.phase === 'Pending') s.running++
      if (p.phase === 'Failed' || p.phase === 'Errored') s.failedPromos++
    }
    return s
  }, [stageList, promotionList])

  /**
   * The pipeline as a graph: stages arranged in dependency tiers (warehouse-fed
   * first, then downstream), the canvas placement for those tiers, and the
   * upstream edges between them. Layout depends only on the stage set, never on
   * the filters, so the shape of the pipeline stays put while you filter.
   */
  const graph = useMemo(() => {
    const byName = new Map(stageList.map((s) => [s.name, s]))
    const depth = new Map<string, number>()
    const visit = (name: string, seen: Set<string>): number => {
      if (depth.has(name)) return depth.get(name)!
      if (seen.has(name)) return 0
      seen.add(name)
      const s = byName.get(name)
      const up = (s?.upstream ?? []).filter((u) => byName.has(u))
      const d = up.length ? 1 + Math.max(...up.map((u) => visit(u, seen))) : 0
      depth.set(name, d)
      return d
    }
    for (const s of stageList) visit(s.name, new Set())

    const groups = new Map<number, kargo.Stage[]>()
    for (const s of stageList) {
      const d = depth.get(s.name) ?? 0
      ;(groups.get(d) ?? groups.set(d, []).get(d)!).push(s)
    }
    const tiers = [...groups.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([d, list]) => ({ depth: d, stages: list.sort((a, b) => a.name.localeCompare(b.name)) }))

    // Feed the same levelling into the canvas layout, in tier order so the
    // columns on the canvas match the columns in the list view.
    // Warehouses are where every chain starts, so they take the first column
    // and the stages move one to the right. A warehouse no stage draws from
    // directly is still shown — it is producing freight nobody takes.
    const sources = warehouseList.filter((w) => stageList.some((s) => (s.origins ?? []).includes(w.name) || s.warehouse === w.name))
    const shift = sources.length ? 1 : 0
    const layout = layoutLayers(
      [
        ...sources.map((w) => ({ id: whId(w.name), level: 0 })),
        ...tiers.flatMap((t) => t.stages.map((s) => ({ id: s.name, level: t.depth + shift }))),
      ],
      { nodeWidth: NODE_W, nodeHeight: NODE_H, colGap: COL_GAP, rowGap: ROW_GAP },
    )

    const edges: CanvasEdge[] = []
    const downstream = new Map<string, string[]>()
    for (const s of stageList) {
      const to = layout.pos.get(s.name)
      if (!to) continue
      // Warehouse → stage, for the freight the stage accepts straight from it.
      // The raw spec says which origins are direct; until it has loaded, a
      // stage with no upstream is fed by its warehouses.
      const direct = rawByName.has(s.name)
        ? stageConfig(rawByName.get(s.name)).requested.filter((r) => r.direct).map((r) => r.origin)
        : (s.upstream?.length ? [] : [...new Set([...(s.origins ?? []), ...(s.warehouse ? [s.warehouse] : [])])])
      for (const w of direct) {
        const from = layout.pos.get(whId(w))
        if (from) edges.push({ ...edgeBetween(from, to, layout.nodeWidth, layout.nodeHeight), kind: 'unknown', flowing: false })
      }
      for (const u of s.upstream ?? []) {
        const from = layout.pos.get(u)
        if (!from) continue
        downstream.set(u, [...(downstream.get(u) ?? []), s.name])
        const up = byName.get(u)
        const kind = up ? stageStatus(up).kind : 'unknown'
        edges.push({
          ...edgeBetween(from, to, layout.nodeWidth, layout.nodeHeight),
          kind,
          // Dashes run while the upstream stage is actually moving freight.
          flowing: !!up && isBusy(up),
        })
      }
    }
    return { tiers, depth, layout, edges, downstream, sources, shift }
  }, [stageList, warehouseList, rawByName])

  /** Only the statuses actually present — the legend never invents states. */
  const legend = useMemo(() => {
    const seen = new Map<StatusKind, string>()
    for (const s of stageList) {
      const st = stageStatus(s)
      seen.set(st.kind, st.label)
    }
    return [...seen].map(([kind, label]) => ({ kind, label })).sort((a, b) => a.label.localeCompare(b.label))
  }, [stageList])

  const visibleStage = (s: kargo.Stage) => {
    const kind = stageStatus(s).kind
    if (phaseF === 'attention') return kind === 'failed' || s.health === 'Unhealthy' || (s.issues?.length ?? 0) > 0
    if (phaseF === 'active') return kind === 'progressing' || !!s.currentPromotion
    if (phaseF === 'steady') return kind === 'healthy'
    return true
  }

  const filteredFreight = useMemo(() => {
    const f = search.trim().toLowerCase()
    return freightList.filter((fr) => {
      if (warehouseF !== 'all' && fr.warehouse !== warehouseF) return false
      if (!f) return true
      return (
        fr.id.toLowerCase().includes(f) ||
        (fr.alias ?? '').toLowerCase().includes(f) ||
        kargo.freightDisplayName(fr).toLowerCase().includes(f) ||
        fr.images.some((i) => `${i.repoURL}:${i.tag}`.toLowerCase().includes(f)) ||
        (fr.commits ?? []).some((c) => c.id.toLowerCase().includes(f) || (c.message ?? '').toLowerCase().includes(f)) ||
        (fr.charts ?? []).some((c) => `${c.name ?? ''}${c.version}`.toLowerCase().includes(f))
      )
    })
  }, [freightList, search, warehouseF])

  /** The selected stage, re-read from the live list so the panel stays fresh. */
  const detail = useMemo(() => stageList.find((s) => s.name === selected) ?? null, [stageList, selected])

  // Escape closes the detail panel. The canvas handles its own Escape for
  // full-page, and that listener is only mounted while full-page is on.
  // The freight panel sits on top of the stage panel, so it closes first.
  // Neither closes while a confirm or a picker dialog is open over it.
  const dialogOpen = !!confirm || !!promoteFor || !!approveFor
  useEffect(() => {
    if ((!selected && !openFreight) || dialogOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (openFreight) setOpenFreight(null)
      else setSelected(null)
    }
    globalThis.addEventListener('keydown', onKey)
    return () => globalThis.removeEventListener('keydown', onKey)
  }, [selected, openFreight, dialogOpen])

  const act = async (label: string, fn: () => Promise<unknown>) => {
    try {
      await fn()
      toast.success(label)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : `${label} failed`)
    }
  }

  const doRefresh = (s: kargo.Stage) => act(`Refresh requested for ${s.name}.`, () => refreshStage.mutateAsync({ stage: s.name, project: s.project }))
  const doAbort = (promotion: string, project?: string) => {
    const p = promotionList.find((x) => x.name === promotion)
    setConfirm({
      title: 'Abort this promotion?',
      body: <>Kargo stops <b>{promotion}</b>{p ? <> — {freightName(freightList, p.freight)} into <b>{p.stage}</b></> : null} — and marks it aborted. Steps that already ran are not undone: a commit it pushed stays pushed. The stage keeps the freight it holds now.</>,
      confirmLabel: 'Abort promotion',
      danger: true,
      done: `Abort requested for ${promotion}.`,
      run: () => terminate.mutateAsync({ promotion, project: project || activeProject || '' }),
    })
  }
  const doReverify = (s: kargo.Stage, verificationId: string) =>
    setConfirm({
      title: 'Re-run verification?',
      body: <>Kargo runs the verification of <b>{s.name}</b> again for the freight it holds now. Its result replaces the current one: if it fails, that freight is no longer verified here and cannot move downstream.</>,
      confirmLabel: 'Re-run verification',
      done: `Verification of ${s.name} requested again.`,
      run: () => reverify.mutateAsync({ project: s.project, stage: s.name, verificationId }),
    })
  const doAbortVerification = (s: kargo.Stage, verificationId: string) =>
    setConfirm({
      title: 'Abort verification?',
      body: <>Kargo stops the verification running in <b>{s.name}</b>. The freight stays in the stage but is not verified, so it cannot move downstream until a verification passes.</>,
      confirmLabel: 'Abort verification',
      danger: true,
      done: `Abort requested for the verification of ${s.name}.`,
      run: () => abortVerification.mutateAsync({ project: s.project, stage: s.name, verificationId }),
    })
  const doPromoteDownstream = (s: kargo.Stage) => {
    const moves = downstreamPlan(s, stageList)
    setConfirm({
      title: `Promote downstream from ${s.name}?`,
      body: (
        <>
          <p>One promotion is created for each line. Kargo refuses any whose freight is not verified in <b>{s.name}</b> or approved for the target.</p>
          <ul className="mt-2 space-y-1">
            {moves.map((m) => (
              <li key={`${m.stage}-${m.freight}`} className="flex items-center gap-2 text-[12px]">
                <code className="rounded bg-surface-sunken px-1.5 py-0.5 font-mono text-[11px] font-semibold text-content">{freightName(freightList, m.freight)}</code>
                <span aria-hidden>→</span>
                <b className="text-content">{m.stage}</b>
              </li>
            ))}
          </ul>
        </>
      ),
      confirmLabel: moves.length === 1 ? 'Promote' : `Create ${moves.length} promotions`,
      done: `${moves.length} promotion${moves.length === 1 ? '' : 's'} requested downstream of ${s.name}.`,
      run: async () => {
        for (const m of moves) await promote.mutateAsync({ stage: m.stage, freight: m.freight, project: s.project })
      },
    })
  }
  const doPromoteFreight = (f: kargo.Freight, s: kargo.Stage) => {
    const ok = (f.verifiedIn ?? []).some((v) => (s.upstream ?? []).includes(v)) || (f.approvedFor ?? []).includes(s.name) || !(s.upstream ?? []).length
    setConfirm({
      title: `Promote into ${s.name}?`,
      body: <>{kargo.freightDisplayName(f)} becomes what <b>{s.name}</b> runs{multiApp(s) ? ` for ${f.warehouse ?? 'its application'} — the project’s other applications in this stage are not touched` : ''}.{ok ? '' : ` It is not verified in ${(s.upstream ?? []).join(' / ') || 'an upstream stage'} or approved for ${s.name}, so Kargo may refuse it.`}</>,
      confirmLabel: 'Promote',
      done: `Promotion of ${kargo.freightDisplayName(f)} to ${s.name} requested.`,
      run: () => promote.mutateAsync({ stage: s.name, freight: f.id, project: s.project }),
    })
  }

  /* ── Adhar AI: the pipeline, the open stage, and the panel's own actions ── */
  /** Like `act`, but the outcome goes back to the assistant too. */
  const actFor = async (label: string, fn: () => Promise<unknown>, ok: Record<string, unknown>) => {
    try {
      await fn()
      toast.success(label)
      return { ok: true, ...ok }
    } catch (e) {
      const msg = e instanceof Error ? e.message : `${label} failed`
      toast.error(msg)
      return { error: msg }
    }
  }
  const envOf = (s: kargo.Stage) => s.labels?.['adhar.io/environment'] ?? s.name
  const detailChoices = useMemo(() => (detail ? stageFreightChoices(detail, freightList) : []), [detail, freightList])
  const pickFreight = (ref: string | undefined) =>
    ref
      ? resolveFreight(detailChoices.map((c) => c.freight), ref, kargo.freightDisplayName)
      : (detailChoices.find((c) => c.eligible) ?? detailChoices[0])?.freight
  const runningName = (s: kargo.Stage) => heldFreight(s).map((id) => freightName(freightList, id)).join(', ') || undefined
  useAssistReadable(
    `Kargo promotion pipeline for project ${activeProject ?? '—'} (Deliver → Stages)`,
    stages.data
      ? {
        kargoProject: activeProject,
        stages: stageList.map((s) => ({
          stage: s.name,
          status: stageStatus(s).label,
          upstream: s.upstream ?? [],
          holds: runningName(s),
          promoting: s.currentPromotion,
        })),
        failedPromotions: promotionList.filter((p) => p.phase === 'Failed' || p.phase === 'Errored').slice(0, 5).map((p) => ({ promotion: p.name, stage: p.stage, message: p.message })),
      }
      : undefined,
  )
  useAssistReadable(
    'The Kargo stage open in the side panel (what it holds, its verification, and the freight the Promote dialog offers)',
    detail ? { ...kargoStageFacts(detail, detailChoices, freightList, kargo.freightDisplayName), canPromote, canApprove, canAbort } : undefined,
  )
  useAssistAction<{ stage: string }>({
    name: 'open_kargo_stage',
    title: 'Open stage',
    description: `Open one Kargo stage of project ${activeProject ?? ''} in the side panel, by name. The panel then offers promote / approve / abort for that stage.`,
    parameters: { type: 'object', properties: { stage: { type: 'string' } }, required: ['stage'] },
    risk: 'read',
    handler: async ({ stage }) => {
      const hit = stageList.find((s) => s.name === stage) ?? stageList.find((s) => s.name.toLowerCase() === String(stage).toLowerCase())
      if (!hit) return { error: `no stage "${stage}" in Kargo project ${activeProject}` }
      setSelected(hit.name)
      await afterRender()
      return { ok: true, opened: hit.name }
    },
  }, stageList.length > 0)
  useAssistAction<{ freight?: string }>({
    name: 'promote_kargo_stage',
    title: 'Promote stage',
    description: `Promote freight into the Kargo stage "${detail?.name ?? ''}" (project ${detail?.project ?? ''}), open in the side panel. freight is an id or name from the readable's "promotable" list; omitted, the first eligible one (what the Promote dialog preselects).`,
    parameters: { type: 'object', properties: { freight: { type: 'string', description: 'Freight id, id prefix, name or image tag' } } },
    risk: 'write',
    riskFor: () => promoteRisk(detail ? envOf(detail) : undefined),
    summarize: ({ freight: ref }) => {
      const f = pickFreight(ref)
      if (!detail || !f) return `Promote ${ref ?? 'freight'} into ${detail?.name ?? 'the open stage'} — no such freight is offered for it.`
      const eligible = detailChoices.find((c) => c.freight.id === f.id)?.eligible
      return promoteSummary({ what: kargo.freightDisplayName(f), stage: detail.name, project: detail.project, env: envOf(detail), running: runningName(detail), shared: multiApp(detail) }) +
        (eligible ? '' : ' It is not verified upstream yet; Kargo may refuse it.')
    },
    handler: ({ freight: ref }) => {
      if (!detail) return { error: 'no stage is open' }
      const f = pickFreight(ref)
      if (!f) return { error: ref ? `"${ref}" is not freight the Promote dialog offers for ${detail.name}` : `nothing to promote into ${detail.name}` }
      return actFor(`Promotion of ${kargo.freightDisplayName(f)} to ${detail.name} requested.`, () => promote.mutateAsync({ stage: detail.name, freight: f.id, project: detail.project }), { stage: detail.name, freight: f.id })
    },
  }, canPromote && !!detail)
  useAssistAction<{ stage: string }>({
    name: 'approve_kargo_freight',
    title: 'Approve freight',
    description: `Manually approve the freight that Kargo stage "${detail?.name ?? ''}" holds now for another stage (like \`kargo approve\`), so it can be promoted there without being verified upstream.`,
    parameters: { type: 'object', properties: { stage: { type: 'string', description: 'Stage to approve it for' } }, required: ['stage'] },
    risk: 'write',
    riskFor: ({ stage }) => promoteRisk(envOf(stageList.find((s) => s.name === stage) ?? ({ name: String(stage) } as kargo.Stage))),
    summarize: ({ stage }) => {
      const current = freightList.find((f) => f.id === detail?.currentFreight)
      return `Approve ${current ? kargo.freightDisplayName(current) : 'the current freight'} for ${stage}, letting it skip verification in ${(stageList.find((s) => s.name === stage)?.upstream ?? []).join(' / ') || 'upstream stages'}.`
    },
    handler: ({ stage }) => {
      const current = freightList.find((f) => f.id === detail?.currentFreight)
      if (!detail || !current) return { error: 'the open stage holds no freight to approve' }
      if (!stageList.some((s) => s.name === stage)) return { error: `no stage "${stage}" in Kargo project ${activeProject}` }
      if ((current.approvedFor ?? []).includes(stage) || (current.verifiedIn ?? []).includes(stage)) return { error: `${kargo.freightDisplayName(current)} is already verified or approved for ${stage}` }
      return actFor(`${kargo.freightDisplayName(current)} approved for ${stage}.`, () => approve.mutateAsync({ freight: current.id, stage, project: current.project }), { freight: current.id, stage })
    },
  }, canApprove && !!detail?.currentFreight)
  useAssistAction({
    name: 'abort_kargo_promotion',
    title: 'Abort promotion',
    description: `Abort the promotion ${detail?.currentPromotion ?? ''} running into Kargo stage "${detail?.name ?? ''}".`,
    risk: 'write',
    summarize: () => `Stop ${detail?.currentPromotion} promoting into ${detail?.name}; the stage keeps ${detail ? runningName(detail) ?? 'what it holds' : 'what it holds'}.`,
    handler: () => {
      if (!detail?.currentPromotion) return { error: 'no promotion is running in the open stage' }
      return actFor(`Abort requested for ${detail.currentPromotion}.`, () => terminate.mutateAsync({ promotion: detail.currentPromotion!, project: detail.project }), { aborted: detail.currentPromotion })
    },
  }, canAbort && !!detail?.currentPromotion)

  if (stages.isLoading || freight.isLoading) {
    return (
      <div className="flex items-center gap-2 rounded-xl bg-surface-raised p-6 text-sm text-content-muted">
        <Spinner size={14} /> Loading Kargo…
      </div>
    )
  }
  if (stages.isError) {
    const kind = kargoErrorKind(stages.error)
    const retry = <Button size="sm" variant="secondary" onClick={() => stages.refetch()} loading={stages.isFetching}>Retry</Button>
    if (kind === 'not-installed') {
      return <EmptyState title="Kargo is not installed on this cluster" description="The cluster has no Kargo Stage resources (kargo.akuity.io). Enable the Kargo package in the platform’s Marketplace, then promotion pipelines appear here." action={<><a {...inAppLink('/platform?section=marketplace')} className="inline-flex h-8 items-center rounded-md bg-brand-600 px-3 text-xs font-medium text-white hover:bg-brand-700">Open Marketplace</a>{retry}</>} />
    }
    if (kind === 'forbidden') {
      return <EmptyState title="You don’t have access to Kargo" description="Your account can’t list Kargo stages. Ask a platform admin for a Kargo role in your project." action={retry} />
    }
    return <EmptyState tone="error" title="Couldn't reach Kargo" description={stages.error instanceof Error ? stages.error.message : 'The Kargo API did not answer.'} action={retry} />
  }
  if (kargoProjects.length === 0) {
    // An empty list is also what a user with no Kargo role gets, so ask.
    if (listAccess.loading) {
      return <div className="flex items-center gap-2 rounded-xl bg-surface-raised p-6 text-sm text-content-muted"><Spinner size={14} /> Checking your access to Kargo…</div>
    }
    return listAccess.allowed || listAccess.unknown ? (
      <EmptyState
        title="No promotion pipelines yet"
        description="Kargo has no stages in any project you can see. A project gets its dev → test → prod chain when its first application is created."
        action={<a {...inAppLink('/deliver?section=environments')} className="inline-flex h-8 items-center rounded-md border border-edge-default bg-surface-raised px-3 text-xs font-medium text-content hover:bg-surface-hover">Open Environments</a>}
      />
    ) : (
      <EmptyState title="No Kargo project is visible to you" description="Your account can’t list Kargo stages across the cluster, and no project you belong to has any. Ask a platform admin for a Kargo role in your project." />
    )
  }

  const hiddenCount = phaseF === 'all' ? 0 : stageList.filter((s) => !visibleStage(s)).length

  return (
    <div className="space-y-5">
      {/* Which Kargo project — a page-level choice, so it lives in the header. */}
      <PageActions>
        <a {...inAppLink('/deliver?section=flow')} className={HEADER_LINK}>Delivery flow</a>
        <a {...inAppLink('/deliver?section=releases')} className={HEADER_LINK}>Releases</a>
        {kargoProjects.length > 1 ? (
          <label className="inline-flex items-center gap-2 text-[12px] text-content-muted">
            Project
            <select
              value={activeProject}
              onChange={(e) => {
                setSelected(null)
                setPrefs({ project: e.target.value })
                writeUrlParam('project', undefined)
              }}
              aria-label="Kargo project"
              className="h-9 min-w-36 rounded-lg border border-edge-default bg-surface-raised px-2.5 text-[13px] font-medium text-content focus:outline-none focus-visible:border-brand-400 focus-visible:ring-2 focus-visible:ring-brand-400/20"
            >
              {kargoProjects.map((p) => <option key={p} value={p}>{p}</option>)}
            </select>
          </label>
        ) : null}
      </PageActions>
      {/* ── stats strip (tiles filter the pipeline) ── */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-7">
        <StatTile label="Stages" value={stageList.length} onClick={phaseF === 'all' ? undefined : () => setPhaseF('all')} hint={phaseF === 'all' ? undefined : 'show all'} />
        <StatTile label="Steady" value={stats.steady} tone="healthy" active={phaseF === 'steady'} onClick={() => setPhaseF(phaseF === 'steady' ? 'all' : 'steady')} />
        <StatTile label="Promoting" hint="or verifying" value={stats.active} tone={stats.active ? 'progressing' : undefined} active={phaseF === 'active'} onClick={() => setPhaseF(phaseF === 'active' ? 'all' : 'active')} />
        <StatTile label="Needs attention" value={stats.failed + stats.unhealthy} tone={stats.failed + stats.unhealthy ? 'failed' : undefined} active={phaseF === 'attention'} onClick={() => setPhaseF(phaseF === 'attention' ? 'all' : 'attention')} hint={stats.unhealthy ? `${stats.unhealthy} unhealthy` : undefined} />
        <StatTile label="Freight" value={freightList.length} hint={`${warehouseList.length} warehouse${warehouseList.length === 1 ? '' : 's'}`} />
        <StatTile label="Running" hint="promotions" value={stats.running} tone={stats.running ? 'progressing' : undefined} />
        <StatTile label="Failed" value={stats.failedPromos} tone={stats.failedPromos ? 'failed' : undefined} hint="promotions · last 100" />
      </div>

      {/* ── pipeline ── */}
      <section>
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-content">Promotion pipeline</h2>
          <span className="text-[11px] text-content-subtle">
            tiers follow upstream subscriptions · newest freight flows left → right
            {hiddenCount ? ` · ${hiddenCount} dimmed by filter` : ''}
          </span>
          <div className="ml-auto">
            {narrow ? null : <ViewToggle value={prefs.view} onChange={(view) => setPrefs({ view })} />}
          </div>
        </div>

        {stageList.length === 0 ? (
          <EmptyState compact title="No stages yet" description="Create Kargo Stages in this project to build a promotion pipeline." />
        ) : prefs.view === 'canvas' && !narrow ? (
          <GraphCanvas
            width={graph.layout.width}
            height={graph.layout.height}
            edges={graph.edges}
            legend={legend}
            // As tall as the pipeline needs — a single row of stages used to
            // float in the middle of 520px of dotted ground.
            className={graph.layout.height <= NODE_H + ROW_GAP ? 'h-[300px]' : graph.layout.height <= 2 * (NODE_H + ROW_GAP) ? 'h-[420px]' : 'h-[540px]'}
            plain
            ariaLabel={`Promotion pipeline — ${graph.sources.length} warehouses feeding ${stageList.length} stages across ${graph.tiers.length} tiers`}
            toolbar={
              <>
                <CanvasBtn
                  label="Only stages needing attention"
                  active={phaseF === 'attention'}
                  onClick={() => setPhaseF(phaseF === 'attention' ? 'all' : 'attention')}
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" /><path d="M12 9v4M12 17h.01" /></svg>
                </CanvasBtn>
                <CanvasBtn
                  label="Only promoting / verifying stages"
                  active={phaseF === 'active'}
                  onClick={() => setPhaseF(phaseF === 'active' ? 'all' : 'active')}
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M22 12h-4l-3 9L9 3l-3 9H2" /></svg>
                </CanvasBtn>
              </>
            }
          >
            {/* Tier captions sit above each column. */}
            {graph.shift ? (
              <div aria-hidden className="absolute text-[10px] font-semibold uppercase tracking-wider text-content-subtle" style={{ left: 0, top: -22, width: NODE_W }}>
                warehouses
              </div>
            ) : null}
            {graph.tiers.map((t, col) => (
              <div
                key={`tier-${t.depth}`}
                aria-hidden
                className="absolute text-[10px] font-semibold uppercase tracking-wider text-content-subtle"
                style={{ left: (col + graph.shift) * (NODE_W + COL_GAP), top: -22, width: NODE_W }}
              >
                {graph.shift ? `stage tier ${t.depth + 1}` : t.depth === 0 ? 'from warehouse' : `tier ${t.depth}`}
              </div>
            ))}
            {graph.sources.map((w) => {
              const p = graph.layout.pos.get(whId(w.name))
              if (!p) return null
              return (
                <div key={whId(w.name)} className="adhar-node-in absolute" style={{ left: p.x, top: p.y, width: graph.layout.nodeWidth, height: graph.layout.nodeHeight }}>
                  <WarehouseNode
                    warehouse={w}
                    lastFreight={w.lastFreight ? freightName(freightList, w.lastFreight) : undefined}
                    count={freightList.filter((f) => f.warehouse === w.name).length}
                    active={warehouseF === w.name}
                    onOpen={() => {
                      setWarehouseF(warehouseF === w.name ? 'all' : w.name)
                      document.getElementById('kargo-freight')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                    }}
                  />
                </div>
              )
            })}
            {stageList.map((s) => {
              const p = graph.layout.pos.get(s.name)
              if (!p) return null
              return (
                <div
                  key={s.name}
                  className={cn('adhar-node-in absolute transition-opacity', !visibleStage(s) && 'opacity-35')}
                  style={{
                    left: p.x,
                    top: p.y,
                    width: graph.layout.nodeWidth,
                    height: graph.layout.nodeHeight,
                    animationDelay: `${((graph.depth.get(s.name) ?? 0) + graph.shift) * 70}ms`,
                  }}
                >
                  <StageNode
                    stage={s}
                    freightList={freightList}
                    auto={autoOf(s.name)}
                    selected={selected === s.name}
                    onOpen={() => setSelected(s.name)}
                  />
                </div>
              )
            })}
          </GraphCanvas>
        ) : (
          <div className="overflow-x-auto pb-2">
            <div className="flex flex-col items-stretch gap-3 sm:flex-row sm:items-start">
              {graph.tiers.map((tier, i) => (
                <div key={tier.depth} className="flex flex-col items-stretch gap-3 sm:flex-row sm:items-start">
                  <div className="flex flex-col gap-3">
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-content-subtle">
                      {tier.depth === 0 ? 'from warehouse' : `tier ${tier.depth}`}
                    </div>
                    {tier.stages.map((s) => (
                      <StageCard
                        key={s.name}
                        stage={s}
                        dimmed={!visibleStage(s)}
                        freightList={freightList}
                        promotions={promotionList}
                        onOpen={() => setSelected(s.name)}
                        onPromote={canPromote ? () => setPromoteFor(s) : undefined}
                        onRefresh={canRefreshStage ? () => doRefresh(s) : undefined}
                        onAbort={s.currentPromotion && canAbort ? () => doAbort(s.currentPromotion!, s.project) : undefined}
                        promoting={!!s.currentPromotion}
                        auto={autoOf(s.name)}
                      />
                    ))}
                  </div>
                  {i < graph.tiers.length - 1 ? <FlowArrow /> : null}
                </div>
              ))}
            </div>
          </div>
        )}
      </section>

      {/* ── warehouses ── */}
      <section>
        <div className="mb-2 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-content">Warehouses</h2>
          <span className="text-[11px] text-content-subtle">{warehouseList.length} watching artifact sources</span>
        </div>
        {warehouses.isLoading ? (
          <div className="flex items-center gap-2 text-[12px] text-content-muted"><Spinner size={12} /> Loading warehouses…</div>
        ) : warehouseList.length === 0 ? (
          <EmptyState compact title="No warehouses" description="A Warehouse subscribes to images, git repos or charts and produces Freight." />
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
            {warehouseList.map((w) => (
              <Card key={w.name}>
                <CardHeader>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="truncate text-sm font-semibold text-content">{w.name}</div>
                      <div className="text-[11px] text-content-subtle">
                        {w.interval ? `every ${w.interval}` : 'on demand'}
                        {w.lastDiscovered ? ` · discovered ${formatRelative(w.lastDiscovered)}` : ''}
                      </div>
                    </div>
                    {canRefreshWarehouse ? (
                      <Button size="sm" variant="secondary" className="shrink-0" onClick={() => act(`Discovery requested for ${w.name}.`, () => refreshWarehouse.mutateAsync({ warehouse: w.name, project: w.project }))} loading={refreshWarehouse.isPending && refreshWarehouse.variables?.warehouse === w.name}>
                        Discover now
                      </Button>
                    ) : null}
                  </div>
                </CardHeader>
                <CardBody className="space-y-2 text-[12px]">
                  <ul className="space-y-1">
                    {w.subscriptions.map((s, i) => (
                      <li key={i} className="flex items-center gap-2 font-mono text-[11px]">
                        <span className="rounded bg-surface-sunken px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wider text-content-muted">{s.kind}</span>
                        <span className="truncate text-content-muted" title={s.repoURL}>{s.repoURL.replace(/^https?:\/\//, '')}</span>
                        {s.selector ? <span className="shrink-0 text-content-subtle">{s.selector}</span> : null}
                      </li>
                    ))}
                  </ul>
                  <div className="text-[11px] text-content-subtle">
                    last freight{' '}
                    {w.lastFreight ? (
                      <code className="rounded bg-surface-sunken px-1 py-0.5 font-mono text-content">{freightName(freightList, w.lastFreight)}</code>
                    ) : '—'}
                  </div>
                  {w.issues?.length ? <p className="text-[11px] text-rose-700 dark:text-rose-300">{w.issues.join(' · ')}</p> : null}
                </CardBody>
              </Card>
            ))}
          </div>
        )}
      </section>

      {/* ── freight inventory ── */}
      <section id="kargo-freight" className="scroll-mt-20">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-content">Freight inventory</h2>
          <div className="ml-auto flex w-full flex-wrap items-center gap-1.5 sm:w-auto">
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search alias, id, image tag, commit…"
              aria-label="Search freight"
              className="h-8 min-w-0 flex-1 sm:w-64 sm:flex-none rounded-lg border border-edge-default bg-surface-raised px-2.5 text-[12px] text-content placeholder:text-content-subtle focus:border-brand-400 focus:outline-none focus:ring-2 focus:ring-brand-400/20"
            />
            {warehouseList.length > 1 ? (
              <select value={warehouseF} onChange={(e) => setWarehouseF(e.target.value)} aria-label="Warehouse" className="h-8 rounded-lg border border-edge-default bg-surface-raised px-2 text-[11px] text-content-muted focus:outline-none focus-visible:border-brand-400 focus-visible:ring-2 focus-visible:ring-brand-400/20">
                <option value="all">Warehouse: all</option>
                {warehouseList.map((w) => <option key={w.name} value={w.name}>{w.name}</option>)}
              </select>
            ) : null}
          </div>
        </div>
        {filteredFreight.length === 0 ? (
          <EmptyState
            compact
            title={freightList.length === 0 ? 'No freight yet' : 'No freight matches'}
            description={freightList.length === 0 ? 'A warehouse produces freight when it finds a new image, commit or chart.' : undefined}
            action={freightList.length === 0 ? undefined : <Button size="sm" variant="secondary" onClick={() => { setSearch(''); setWarehouseF('all') }}>Clear filters</Button>}
          />
        ) : (
          <Card>
            <CardBody className="p-0!">
              <ul className="divide-y divide-edge-subtle">
                {filteredFreight.map((f) => (
                  <FreightRow key={f.id} freight={f} stages={stageList} onOpen={() => setOpenFreight(f.id)} onApprove={canApprove ? () => setApproveFor(f) : undefined} />
                ))}
              </ul>
            </CardBody>
          </Card>
        )}
      </section>

      {/* ── promotion history ── */}
      <section>
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-content">Promotions</h2>
          <span className="text-[11px] text-content-subtle">newest first · last 100</span>
          {promotionList.length ? (
            <div className="ml-auto flex w-full flex-wrap items-center gap-1.5 sm:w-auto">
              <SearchInput value={promoQ} onChange={setPromoQ} placeholder="Search freight, who, message…" className="min-w-0 flex-1 sm:w-60 sm:flex-none" />
              {chain.length > 1 ? (
                <select value={promoStage} onChange={(e) => setPromoStage(e.target.value)} aria-label="Stage" className="h-9 rounded-lg border border-edge-default bg-surface-raised px-2 text-[12px] text-content focus:outline-none focus-visible:border-brand-400 focus-visible:ring-2 focus-visible:ring-brand-400/20">
                  <option value="all">All stages</option>
                  {chain.map((s) => <option key={s.name} value={s.name}>{s.name}</option>)}
                </select>
              ) : null}
              <div className={segmentedTrackClass} role="group" aria-label="Outcome">
                {([['all', 'All'], ['running', 'Running'], ['failed', 'Failed'], ['succeeded', 'Succeeded']] as const).map(([v, label]) => (
                  <button key={v} type="button" onClick={() => setPromoPhase(v)} aria-pressed={promoPhase === v} className={segmentClass(promoPhase === v, { size: 'sm' })}>{label}</button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
        {promotions.isLoading ? (
          <div className="flex items-center gap-2 text-[12px] text-content-muted"><Spinner size={12} /> Loading promotions…</div>
        ) : promotionList.length === 0 ? (
          <EmptyState compact title="No promotions yet" description="Promote freight into a stage, or let auto-promotion do it, and each run is listed here with its steps." />
        ) : shownPromotions.length === 0 ? (
          <EmptyState compact title="No promotions match" action={<Button size="sm" variant="secondary" onClick={() => { setPromoQ(''); setPromoStage('all'); setPromoPhase('all') }}>Clear filters</Button>} />
        ) : (
          <div className="overflow-x-auto rounded-xl bg-surface-raised">
            <table className="w-full min-w-[760px] text-[12px]">
              <thead className="border-b border-edge-subtle bg-surface-sunken/50 text-[10px] font-semibold uppercase tracking-wider text-content-subtle">
                <tr>
                  <th className="w-8 px-2 py-2" />
                  <th className="px-3 py-2 text-left">Stage</th>
                  <th className="px-3 py-2 text-left">Freight</th>
                  <th className="px-3 py-2 text-left">Phase</th>
                  <th className="px-3 py-2 text-left">Started</th>
                  <th className="px-3 py-2 text-left">Took</th>
                  <th className="px-3 py-2 text-left">Started by</th>
                  <th className="px-3 py-2 text-right" />
                </tr>
              </thead>
              <tbody className="divide-y divide-edge-subtle">
                {shownPromotions.map((p) => {
                  const running = p.phase === 'Running' || p.phase === 'Pending'
                  const isOpen = openPromo === p.name
                  return [
                    <tr key={p.name} className="hover:bg-surface-sunken/40">
                      <td className="px-2 py-2">
                        <button type="button" aria-expanded={isOpen} aria-label={`${isOpen ? 'Hide' : 'Show'} steps of ${p.name}`} title={isOpen ? 'Hide steps' : 'Show steps'} onClick={() => setOpenPromo(isOpen ? null : p.name)} className="flex h-6 w-6 items-center justify-center rounded text-content-subtle hover:bg-surface-sunken hover:text-content">
                          <KIcon name="chevron" size={13} className={cn('transition-transform', isOpen && 'rotate-90')} />
                        </button>
                      </td>
                      <td className="px-3 py-2 font-semibold text-content">
                        <button type="button" onClick={() => setSelected(p.stage)} className="hover:underline">{p.stage}</button>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-content-muted">
                        <button type="button" onClick={() => setOpenFreight(p.freight)} title={p.freight} className="hover:text-content hover:underline">{freightName(freightList, p.freight)}</button>
                      </td>
                      <td className="px-3 py-2"><StatusBadge kind={PROMO_KIND[p.phase] ?? 'unknown'}>{p.phase}</StatusBadge></td>
                      <td className="whitespace-nowrap px-3 py-2 text-content-muted" title={formatAbsolute(p.created)}>{formatRelative(p.created)}</td>
                      <td className="whitespace-nowrap px-3 py-2 tabular-nums text-content-muted" title={p.finished ? `Finished ${formatAbsolute(p.finished)}` : undefined}>
                        {running ? <span className="inline-flex items-center gap-1"><Spinner size={10} /> {formatDuration(promotionMs(p, Date.now()))}</span> : formatDuration(promotionMs(p, Date.now()))}
                      </td>
                      <td className="max-w-44 truncate px-3 py-2 text-content-muted" title={p.actor}>{actorLabel(p.actor)}</td>
                      <td className="px-3 py-2 text-right">
                        {running && canAbort ? <Button size="sm" variant="secondary" onClick={() => doAbort(p.name, p.project)}>Abort</Button> : null}
                      </td>
                    </tr>,
                    isOpen ? (
                      <tr key={`${p.name}-steps`}>
                        <td />
                        <td colSpan={7} className="px-3 pb-3 pt-1">
                          <div className="mb-1.5 truncate font-mono text-[10px] text-content-subtle" title="Promotion name">{p.name}{p.commit ? ` · pushed ${p.commit.slice(0, 8)}` : ''}</div>
                          <PromotionSteps project={p.project} name={p.name} running={running} />
                          {p.message ? <div className="mt-2 whitespace-pre-wrap break-words text-[11px] text-content-muted">{p.message}</div> : null}
                        </td>
                      </tr>
                    ) : null,
                  ]
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>


      {detail ? (
        <StageDetailPanel
          stage={detail}
          freightList={freightList}
          promotions={promotionList}
          downstream={graph.downstream.get(detail.name) ?? []}
          raw={rawByName.get(detail.name)}
          rawLoading={rawStages.isLoading}
          rawError={rawStages.error}
          onSelectStage={setSelected}
          onOpenFreight={setOpenFreight}
          onClose={() => setSelected(null)}
          onPromote={canPromote ? () => setPromoteFor(detail) : undefined}
          onPromoteDownstream={canPromote && downstreamPlan(detail, stageList).length ? () => doPromoteDownstream(detail) : undefined}
          onReverify={canVerify ? (id) => doReverify(detail, id) : undefined}
          onAbortVerification={canVerify ? (id) => doAbortVerification(detail, id) : undefined}
          onAbortPromotion={canAbort ? (p) => doAbort(p.name, p.project) : undefined}
          onApprove={canApprove
            ? () => {
              const current = freightList.find((f) => f.id === detail.currentFreight)
              if (current) setApproveFor(current)
            }
            : undefined}
          onRefresh={canRefreshStage ? () => doRefresh(detail) : undefined}
          onAbort={detail.currentPromotion && canAbort ? () => doAbort(detail.currentPromotion!, detail.project) : undefined}
          refreshing={refreshStage.isPending && refreshStage.variables?.stage === detail.name}
          aborting={terminate.isPending && terminate.variables?.promotion === detail.currentPromotion}
        />
      ) : null}

      {openFreight ? (
        <FreightDrawer
          freight={openFreight}
          stages={chain}
          promotions={promotionList}
          onClose={() => setOpenFreight(null)}
          onOpenStage={(name) => {
            setOpenFreight(null)
            setSelected(name)
          }}
          onPromote={canPromote ? (s) => doPromoteFreight(openFreight, s) : undefined}
          onApprove={canApprove ? () => setApproveFor(openFreight) : undefined}
          chaosLink={<ChaosReportsLink freight={openFreight} />}
        />
      ) : null}

      {confirm ? <ConfirmAction request={confirm} onClose={() => setConfirm(null)} /> : null}

      {promoteFor ? (
        <PromoteModal
          stage={promoteFor}
          freight={freightList}
          onClose={() => setPromoteFor(null)}
          onPromote={(freightId) => act(`Promotion of ${freightName(freightList, freightId)} to ${promoteFor.name} requested.`, () => promote.mutateAsync({ stage: promoteFor.name, freight: freightId, project: promoteFor.project }))}
          loading={promote.isPending}
        />
      ) : null}

      {approveFor ? (
        <ApproveModal
          freight={approveFor}
          stages={stageList}
          onClose={() => setApproveFor(null)}
          onApprove={(stage) => act(`${kargo.freightDisplayName(approveFor)} approved for ${stage}.`, () => approve.mutateAsync({ freight: approveFor.id, stage, project: approveFor.project }))}
          loading={approve.isPending}
        />
      ) : null}
    </div>
  )
}

/* ─────────── pieces ─────────── */

const HEADER_LINK = 'inline-flex h-9 items-center rounded-lg px-2.5 text-[12px] font-medium text-content-muted hover:bg-surface-sunken hover:text-content'

/** Canvas id of a warehouse node — stage names share the namespace otherwise. */
function whId(name: string): string {
  return `wh:${name}`
}

/** A phone-width screen: the pipeline is a stacked list, not a pannable canvas. */
function useNarrowScreen(): boolean {
  const query = '(max-width: 640px)'
  const [narrow, setNarrow] = useState(() => typeof matchMedia === 'function' && matchMedia(query).matches)
  useEffect(() => {
    if (typeof matchMedia !== 'function') return
    const mq = matchMedia(query)
    const on = () => setNarrow(mq.matches)
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [])
  return narrow
}

/**
 * Where a chain starts: the warehouse watching a repository or registry.
 * Clicking it filters the freight inventory to what it produced.
 */
function WarehouseNode({
  warehouse: w,
  lastFreight,
  count,
  active,
  onOpen,
}: {
  warehouse: kargo.Warehouse
  lastFreight?: string
  count: number
  active: boolean
  onOpen(): void
}) {
  const failing = !!w.issues?.length
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-pressed={active}
      title={`Show freight from ${w.name}`}
      className={cn(
        'card-hover relative flex h-full w-full flex-col overflow-hidden rounded-xl border border-dashed border-edge-strong bg-surface-raised px-3 py-2.5 text-left',
        active && 'ring-2 ring-brand-400/50',
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate text-[13px] font-semibold leading-tight text-content">{w.name}</div>
          <div className="truncate text-[10px] text-content-subtle">warehouse{w.interval ? ` · checks every ${w.interval}` : ''}</div>
        </div>
        {failing ? <span title={w.issues!.join('\n')}><StatusBadge kind="failed">Failing</StatusBadge></span> : null}
      </div>
      <div className="mt-2 min-w-0 space-y-0.5">
        {(w.subscriptions ?? []).slice(0, 2).map((sub, i) => (
          <div key={i} className="truncate font-mono text-[10px] text-content-muted" title={sub.repoURL}>
            <span className="text-content-subtle">{sub.kind} </span>{sub.repoURL.replace(/^https?:\/\//, '').split('/').slice(-2).join('/')}
          </div>
        ))}
        {(w.subscriptions?.length ?? 0) > 2 ? <div className="text-[10px] text-content-subtle">+{w.subscriptions!.length - 2} more</div> : null}
      </div>
      <div className="mt-auto flex items-center gap-2 pt-1.5 text-[10px] text-content-subtle">
        <span className="truncate">{lastFreight ? <>latest <span className="font-mono text-content-muted">{lastFreight}</span></> : 'no freight yet'}</span>
        <span className="ml-auto shrink-0">{count} freight</span>
      </div>
    </button>
  )
}

function ViewToggle({ value, onChange }: { value: PipelineView; onChange(v: PipelineView): void }) {
  return (
    <div className={segmentedTrackClass} role="group" aria-label="Pipeline layout">
      {(['canvas', 'list'] as const).map((v) => (
        <button
          key={v}
          type="button"
          onClick={() => onChange(v)}
          aria-pressed={value === v}
          className={segmentClass(value === v, { size: 'sm', className: 'capitalize' })}
        >
          {v}
        </button>
      ))}
    </div>
  )
}

/**
 * Canvas node. Same facts as the list card, at the size a graph node can carry:
 * health rail, name + upstream, phase / health, current freight and its lead
 * artifact, then a footer of last promotion + verification. Everything else
 * lives one click away in the detail panel.
 */
function StageNode({
  stage: s,
  freightList,
  auto,
  selected,
  onOpen,
}: {
  stage: kargo.Stage
  freightList: kargo.Freight[]
  /** Undefined until the stage's own status has loaded. */
  auto?: boolean
  selected: boolean
  onOpen(): void
}) {
  const current = freightList.find((f) => f.id === s.currentFreight)
  const busy = isBusy(s)
  const alias = (current ? kargo.freightDisplayName(current) : undefined) ?? s.currentFreightAlias ?? (s.currentFreight ? s.currentFreight.slice(0, 12) : null)
  const image = current?.images[0]
  const vKind = s.verification ? verificationKind(s.verification.phase) : null
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-pressed={selected}
      className={cn(
        // Status is the badge and the issue count — no coloured rail or border.
        'card-hover relative flex h-full w-full flex-col overflow-hidden rounded-xl border border-edge-default bg-surface-raised px-3 py-2.5 text-left',
        selected && 'ring-2 ring-brand-400/50',
      )}
    >

      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate text-[13px] font-semibold leading-tight text-content">{s.name}</div>
          <div className="truncate text-[10px] text-content-subtle">
            {s.upstream?.length ? `← ${s.upstream.join(', ')}` : s.warehouse ? `← warehouse ${s.warehouse}` : 'no upstream'}
          </div>
        </div>
        <StatusBadge kind={stageStatus(s).kind}>
          {busy ? <span className="inline-flex items-center gap-1"><Spinner size={9} /> {stageStatus(s).label}</span> : stageStatus(s).label}
        </StatusBadge>
      </div>

      <div className="mt-2 min-w-0 space-y-0.5">
        {multiApp(s) ? (
          <AppFreightList stage={s} freightList={freightList} max={3} />
        ) : alias ? (
          <div className="flex items-center gap-1.5">
            <code className="truncate rounded bg-surface-sunken px-1.5 py-0.5 font-mono text-[10px] font-semibold text-content">{alias}</code>
            {current ? <span className="shrink-0 text-[10px] text-content-subtle" title={formatAbsolute(current.created)}>{formatRelative(current.created)}</span> : null}
          </div>
        ) : (
          <div className="text-[11px] text-content-subtle">no freight yet</div>
        )}
        {image && !multiApp(s) ? (
          <div className="truncate font-mono text-[10px] text-content-muted" title={`${image.repoURL}:${image.tag}`}>
            {image.repoURL.replace(/^https?:\/\//, '').split('/').slice(-1)[0]}:<span className="text-content">{image.tag}</span>
          </div>
        ) : null}
      </div>

      <div className="mt-auto flex items-center gap-2 pt-1.5 text-[10px] text-content-subtle">
        <AutoBadge auto={auto} />
        <span className="truncate" title={s.lastPromoted ? formatAbsolute(s.lastPromoted) : ''}>
          {s.lastPromoted ? `promoted ${formatRelative(s.lastPromoted)}` : 'never promoted'}
        </span>
        {vKind ? (
          <span className="ml-auto inline-flex shrink-0 items-center gap-1" title={`Verification: ${s.verification!.phase}`}>
            <span className="h-1.5 w-1.5 rounded-full" style={{ background: statusHex(vKind) }} />
            verify
          </span>
        ) : null}
        {s.issues?.length ? (
          <span className={cn('shrink-0 font-medium text-rose-600 dark:text-rose-300', !vKind && 'ml-auto')}>
            {s.issues.length} issue{s.issues.length === 1 ? '' : 's'}
          </span>
        ) : null}
      </div>
    </button>
  )
}

/**
 * Stage detail — a side panel rather than a modal, so the canvas stays visible
 * and you can walk the pipeline by clicking through upstream / downstream.
 */
function StageDetailPanel({
  stage: s,
  freightList,
  promotions,
  downstream,
  raw,
  rawLoading,
  rawError,
  onSelectStage,
  onOpenFreight,
  onClose,
  onPromote,
  onPromoteDownstream,
  onReverify,
  onAbortVerification,
  onAbortPromotion,
  onApprove,
  onRefresh,
  onAbort,
  refreshing,
  aborting,
}: {
  stage: kargo.Stage
  freightList: kargo.Freight[]
  promotions: kargo.Promotion[]
  downstream: string[]
  /** The Stage as the cluster holds it — configuration and history come from here. */
  raw?: RawStageFull
  rawLoading: boolean
  rawError: unknown
  onSelectStage(name: string): void
  onOpenFreight(id: string): void
  onClose(): void
  /** Each action is absent when RBAC does not allow it — the button is hidden. */
  onPromote?(): void
  /** Also absent when nothing this stage holds can move on. */
  onPromoteDownstream?(): void
  onReverify?(verificationId: string): void
  onAbortVerification?(verificationId: string): void
  onAbortPromotion?(p: kargo.Promotion): void
  onApprove?(): void
  onRefresh?(): void
  onAbort?(): void
  refreshing: boolean
  aborting: boolean
}) {
  const current = freightList.find((f) => f.id === s.currentFreight)
  const mine = promotions.filter((p) => p.stage === s.name)
  const last = mine[0]
  const busy = isBusy(s)
  const width = useDrawerWidth('deliver.stage', { base: 'max-w-[460px]' })
  const [tab, setTab] = useState<StageTab>('overview')
  // Walking to another stage starts on its overview, not on the tab left open.
  useEffect(() => setTab('overview'), [s.name])
  const config = useMemo(() => stageConfig(raw), [raw])
  const history = useMemo(() => freightHistory(raw), [raw])
  const verify = verificationActions(raw)
  // The Argo CD applications this stage deploys: `<project>-<app>-<stage>`,
  // one per application of the project. Only ones that exist are linked.
  const apps = useApplications()
  const argoApps = useMemo(() => {
    const names = new Set((apps.data ?? []).map((a) => a.metadata.name))
    const origins = [...new Set([...(s.origins ?? []), ...(s.warehouse ? [s.warehouse] : [])])]
    return [`${s.project}-${s.name}`, ...origins.map((o) => `${s.project}-${o}-${s.name}`)].filter((n) => names.has(n))
  }, [apps.data, s.project, s.name, s.origins, s.warehouse])
  return (
    // Portalled to <body> at z-[60]: inside the page the panel sat in the
    // content column's isolated stacking context, so the sticky top bar
    // (z-40) covered its header and close button.
    createPortal(
    <div className="fixed inset-0 z-[60]" role="dialog" aria-modal="false" aria-label={`Stage ${s.name}`}>
      {/* Click-away. The panel is non-modal, so this only closes it. */}
      <button type="button" aria-label="Close stage details" onClick={onClose} className="absolute inset-0 h-full w-full cursor-default bg-scrim/40 backdrop-blur-[2px] dark:bg-scrim/40" />
      <aside className={cn('absolute inset-y-0 right-0 flex w-full flex-col border-l border-edge-default bg-surface-raised', width.className)}>
        <header className="relative shrink-0 border-b border-edge-default px-5 py-3">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="truncate text-sm font-semibold text-content">{s.name}</div>
              <div className="truncate text-[11px] text-content-subtle">{s.project}</div>
            </div>
            <div className="-mr-1 flex shrink-0 items-center gap-0.5">
              <DrawerWidenButton wide={width.wide} onToggle={width.toggle} size="sm" />
              <button type="button" onClick={onClose} aria-label="Close (Esc)" className="flex h-7 w-7 items-center justify-center rounded-md text-content-muted hover:bg-surface-sunken hover:text-content">✕</button>
            </div>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {/* One badge. `stageStatus` already prefers health over the
                deprecated phase, so a second health badge beside it repeated
                the same word — or, worse, sat next to `NotApplicable`. */}
            <StatusBadge kind={stageStatus(s).kind}>
              {busy
                ? <span className="inline-flex items-center gap-1"><Spinner size={9} /> {stageStatus(s).label}</span>
                : stageStatus(s).label}
            </StatusBadge>
            {s.verification ? (
              <StatusBadge kind={verificationKind(s.verification.phase)}>verify · {s.verification.phase}</StatusBadge>
            ) : null}
            <AutoBadge auto={raw ? config.autoPromotion : undefined} />
          </div>
          <div className="mt-2.5"><StageTabs value={tab} onChange={setTab} /></div>
        </header>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 text-[12px]">
          {tab === 'config' ? <StageConfigTab config={config} loading={rawLoading} error={rawError} /> : null}
          {tab === 'history' ? <StageHistoryTab history={history} promotions={mine} freightLabel={(id) => freightName(freightList, id)} onOpenFreight={onOpenFreight} onAbort={onAbortPromotion} /> : null}
          {tab === 'events' ? <StageEventsTab project={s.project} stage={s.name} promotionNames={mine.map((p) => p.name)} /> : null}
          {tab === 'overview' ? <>
          <PanelSection title={multiApp(s) ? 'Current freight, per application' : 'Current freight'}>
            {multiApp(s) ? (
              <AppFreightList stage={s} freightList={freightList} max={50} />
            ) : current ? (
              <div className="space-y-1">
                <div className="flex items-center gap-1.5">
                  <button type="button" onClick={() => onOpenFreight(current.id)} title="Where this freight stands in each stage" className="rounded hover:underline">
                    <code className="rounded bg-surface-sunken px-1.5 py-0.5 font-mono text-[11px] font-semibold text-content">{kargo.freightDisplayName(current)}</code>
                  </button>
                  <span className="text-[10px] text-content-subtle" title={formatAbsolute(current.created)}>{formatRelative(current.created)}</span>
                </div>
                <div className="truncate font-mono text-[10px] text-content-subtle" title={current.id}>{current.id}</div>
                {current.images.map((img, i) => (
                  <div key={`i-${i}`} className="truncate font-mono text-[11px] text-content-muted" title={`${img.repoURL}:${img.tag}`}>
                    {img.repoURL.replace(/^https?:\/\//, '')}:<span className="text-content">{img.tag}</span>
                  </div>
                ))}
                {(current.commits ?? []).map((c, i) => (
                  <div key={`c-${i}`} className="truncate font-mono text-[11px] text-content-muted" title={c.message}>
                    {c.id.slice(0, 8)}{c.branch ? ` (${c.branch})` : ''}{c.message ? ` — ${c.message}` : ''}
                  </div>
                ))}
                {(current.charts ?? []).map((c, i) => (
                  <div key={`h-${i}`} className="truncate font-mono text-[11px] text-content-muted">{c.name ?? 'chart'}@{c.version}</div>
                ))}
                <ChaosReportsLink freight={current} />
              </div>
            ) : (
              <span className="text-content-subtle">{s.currentFreightAlias ?? 'none yet'}</span>
            )}
          </PanelSection>

          <PanelSection title="Lineage">
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="w-20 shrink-0 text-[11px] text-content-subtle">Upstream</span>
                {s.upstream?.length
                  ? s.upstream.map((u) => <StageLink key={u} name={u} onClick={() => onSelectStage(u)} />)
                  : <span className="text-[11px] text-content-muted">{s.warehouse ? `warehouse ${s.warehouse}` : 'none'}</span>}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="w-20 shrink-0 text-[11px] text-content-subtle">Downstream</span>
                {downstream.length
                  ? downstream.map((d) => <StageLink key={d} name={d} onClick={() => onSelectStage(d)} />)
                  : <span className="text-[11px] text-content-muted">none</span>}
              </div>
              {argoApps.length ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="w-20 shrink-0 text-[11px] text-content-subtle">Argo CD</span>
                  {argoApps.map((a) => (
                    <a key={a} {...inAppLink(`/deliver?section=apps&app=${encodeURIComponent(a)}`)} className="rounded border border-edge-default bg-surface-sunken px-1.5 py-0.5 font-mono text-[11px] text-content-muted hover:border-edge-strong hover:text-content">{a}</a>
                  ))}
                </div>
              ) : null}
            </div>
          </PanelSection>

          <PanelSection title="Last promotion">
            {s.lastPromoted || last ? (
              <div className="grid grid-cols-[5rem_1fr] gap-x-3 gap-y-1 text-[11px]">
                <div className="text-content-subtle">When</div>
                <div className="text-content" title={s.lastPromoted ? formatAbsolute(s.lastPromoted) : last ? formatAbsolute(last.created) : ''}>
                  {s.lastPromoted ? formatRelative(s.lastPromoted) : last ? formatRelative(last.created) : '—'}
                </div>
                <div className="text-content-subtle">Result</div>
                <div>
                  {s.lastPromotionPhase ?? last?.phase
                    ? <StatusBadge kind={PROMO_KIND[(s.lastPromotionPhase ?? last!.phase)] ?? 'unknown'}>{s.lastPromotionPhase ?? last!.phase}</StatusBadge>
                    : <span className="text-content-subtle">—</span>}
                </div>
                {last?.message && last.phase === (s.lastPromotionPhase ?? last.phase) ? (
                  <>
                    <div className="text-content-subtle">Message</div>
                    <div className="text-content-muted">{last.message}</div>
                  </>
                ) : null}
              </div>
            ) : (
              <span className="text-content-subtle">never promoted</span>
            )}
          </PanelSection>

          {s.verification ? (
            <PanelSection title="Verification">
              <div className="grid grid-cols-[5rem_1fr] gap-x-3 gap-y-1 text-[11px]">
                <div className="text-content-subtle">Phase</div>
                <div><StatusBadge kind={verificationKind(s.verification.phase)}>{s.verification.phase}</StatusBadge></div>
                {s.verification.startTime ? (
                  <>
                    <div className="text-content-subtle">Started</div>
                    <div className="text-content-muted" title={formatAbsolute(s.verification.startTime)}>{formatRelative(s.verification.startTime)}</div>
                  </>
                ) : null}
                {s.verification.finishTime ? (
                  <>
                    <div className="text-content-subtle">Finished</div>
                    <div className="text-content-muted" title={formatAbsolute(s.verification.finishTime)}>{formatRelative(s.verification.finishTime)}</div>
                  </>
                ) : null}
                {s.verification.message ? (
                  <>
                    <div className="text-content-subtle">Message</div>
                    <div className="text-content-muted">{s.verification.message}</div>
                  </>
                ) : null}
              </div>
              {(verify.reverify && onReverify) || (verify.abort && onAbortVerification) ? (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {verify.abort && onAbortVerification ? <Button size="xs" variant="secondary" onClick={() => onAbortVerification(verify.abort!)}>Abort verification</Button> : null}
                  {verify.reverify && onReverify ? <Button size="xs" variant="secondary" onClick={() => onReverify(verify.reverify!)}>Re-run verification</Button> : null}
                </div>
              ) : null}
            </PanelSection>
          ) : null}

          {mine.length ? (
            <PanelSection title="Recent promotions">
              <ul className="space-y-1">
                {mine.slice(0, 6).map((p) => (
                  <li key={p.name} className="flex items-center gap-2">
                    <StatusBadge kind={PROMO_KIND[p.phase] ?? 'unknown'}>{p.phase}</StatusBadge>
                    <code className="truncate font-mono text-[10px] text-content-muted" title={p.freight}>
                      {freightName(freightList, p.freight)}
                    </code>
                    <span className="ml-auto shrink-0 text-[10px] text-content-subtle" title={formatAbsolute(p.created)}>{formatRelative(p.created)}</span>
                  </li>
                ))}
              </ul>
            </PanelSection>
          ) : null}

          {s.issues?.length || s.message ? (
            <PanelSection title="Issues">
              <ul className="space-y-1 text-[11px] text-rose-700 dark:text-rose-300">
                {(s.issues ?? [s.message!]).map((m, i) => <li key={i}>{m}</li>)}
              </ul>
            </PanelSection>
          ) : null}
          </> : null}
        </div>

        {onPromote || onPromoteDownstream || onApprove || onRefresh || onAbort ? (
          <footer className="flex shrink-0 flex-wrap items-center justify-end gap-1.5 border-t border-edge-default px-5 py-3">
            {onAbort ? (
              <Button size="sm" variant="secondary" onClick={onAbort} loading={aborting} className="mr-auto">Abort promotion</Button>
            ) : null}
            {onRefresh ? <Button size="sm" variant="ghost" onClick={onRefresh} loading={refreshing}>Refresh stage</Button> : null}
            {onApprove ? (
              <Button size="sm" variant="secondary" onClick={onApprove} disabled={!current} title={current ? undefined : 'No current freight to approve'}>
                Approve freight…
              </Button>
            ) : null}
            {onPromoteDownstream ? <Button size="sm" variant="secondary" onClick={onPromoteDownstream} title={`Send what ${s.name} holds on to ${downstream.join(', ')}`}>Promote downstream…</Button> : null}
            {onPromote ? <Button size="sm" variant="primary" onClick={onPromote} disabled={freightList.length === 0}>Promote…</Button> : null}
          </footer>
        ) : null}
      </aside>
    </div>,
    document.body,
    )
  )
}

function PanelSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h3 className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-content-subtle">{title}</h3>
      {children}
    </section>
  )
}

function StageLink({ name, onClick }: { name: string; onClick(): void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="rounded border border-edge-default bg-surface-sunken px-1.5 py-0.5 text-[11px] font-medium text-content-muted hover:border-edge-strong hover:text-content"
    >
      {name}
    </button>
  )
}

function StageCard({
  stage: s,
  dimmed,
  freightList,
  promotions,
  onOpen,
  onPromote,
  onRefresh,
  onAbort,
  promoting,
  auto,
}: {
  stage: kargo.Stage
  dimmed: boolean
  freightList: kargo.Freight[]
  promotions: kargo.Promotion[]
  onOpen(): void
  /** Absent when RBAC does not allow the action — the button is hidden. */
  onPromote?(): void
  onRefresh?(): void
  onAbort?(): void
  /** A promotion is in flight — Promote gives way to Abort (or to nothing). */
  promoting: boolean
  auto?: boolean
}) {
  const tone = stageStatus(s).kind
  const current = freightList.find((f) => f.id === s.currentFreight)
  const lastPromo = promotions.find((p) => p.stage === s.name)
  const busy = isBusy(s)
  return (
    <Card className={cn('relative w-full shrink-0 overflow-hidden transition-opacity sm:w-[300px]', dimmed && 'opacity-35')}>
      <CardHeader>
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <button type="button" onClick={onOpen} className="block max-w-full truncate text-left text-sm font-semibold text-content hover:underline">{s.name}</button>
            <div className="truncate text-[11px] text-content-subtle">
              {s.upstream?.length ? `← ${s.upstream.join(', ')}` : s.warehouse ? `← warehouse ${s.warehouse}` : 'no upstream'}
            </div>
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1">
            <StatusBadge kind={tone}>{busy ? <span className="inline-flex items-center gap-1"><Spinner size={9} /> {stageStatus(s).label}</span> : stageStatus(s).label}</StatusBadge>
            {/* The status badge already prefers health; a second one only when it says something else. */}
            {s.health && s.health !== stageStatus(s).label ? <StatusBadge kind={HEALTH_KIND[s.health] ?? 'unknown'}>{s.health}</StatusBadge> : null}
            <AutoBadge auto={auto} />
          </div>
        </div>
      </CardHeader>
      <CardBody className="space-y-3 pl-4 text-[12px]">
        <div>
          <div className="text-[10px] font-semibold uppercase tracking-wider text-content-subtle">{multiApp(s) ? 'Current freight, per application' : 'Current freight'}</div>
          {multiApp(s) ? (
            <div className="mt-1"><AppFreightList stage={s} freightList={freightList} /></div>
          ) : current ? (
            <div className="mt-1 space-y-1">
              <div className="flex items-center gap-1.5">
                <code className="rounded bg-surface-sunken px-1.5 py-0.5 font-mono text-[11px] font-semibold text-content">{kargo.freightDisplayName(current)}</code>
                <span className="text-[10px] text-content-subtle" title={formatAbsolute(current.created)}>{formatRelative(current.created)}</span>
              </div>
              {current.images.map((img, i) => (
                <div key={i} className="truncate font-mono text-[11px] text-content-muted" title={`${img.repoURL}:${img.tag}`}>
                  {img.repoURL.replace(/^https?:\/\//, '').split('/').slice(-1)[0]}:<span className="text-content">{img.tag}</span>
                </div>
              ))}
              {(current.commits ?? []).slice(0, 1).map((c, i) => (
                <div key={i} className="truncate font-mono text-[11px] text-content-muted" title={c.message}>{c.id.slice(0, 8)}{c.message ? ` ${c.message}` : ''}</div>
              ))}
              {(current.charts ?? []).map((c, i) => (
                <div key={i} className="truncate font-mono text-[11px] text-content-muted">{c.name ?? 'chart'}@{c.version}</div>
              ))}
            </div>
          ) : (
            <span className="text-content-subtle">none yet</span>
          )}
        </div>

        <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px]">
          <div className="text-content-subtle">Last promoted</div>
          <div className="text-content" title={s.lastPromoted ? formatAbsolute(s.lastPromoted) : ''}>{s.lastPromoted ? formatRelative(s.lastPromoted) : '—'}</div>
          <div className="text-content-subtle">Last result</div>
          <div>{s.lastPromotionPhase ?? lastPromo?.phase ? <StatusBadge kind={PROMO_KIND[s.lastPromotionPhase ?? lastPromo!.phase] ?? 'unknown'}>{s.lastPromotionPhase ?? lastPromo!.phase}</StatusBadge> : <span className="text-content-subtle">—</span>}</div>
          <div className="text-content-subtle">Verification</div>
          <div>
            {s.verification ? (
              <span className="inline-flex items-center gap-1" title={s.verification.message}>
                <StatusBadge kind={verificationKind(s.verification.phase)}>{s.verification.phase}</StatusBadge>
                {s.verification.finishTime ?? s.verification.startTime ? <span className="text-content-subtle">{formatRelative(s.verification.finishTime ?? s.verification.startTime!)}</span> : null}
              </span>
            ) : (
              <span className="text-content-subtle">none</span>
            )}
          </div>
        </div>

        {s.issues?.length || s.message ? (
          <p className="line-clamp-3 text-[11px] text-rose-700 dark:text-rose-300" title={(s.issues ?? [s.message!]).join('\n')}>{(s.issues ?? [s.message!]).join(' · ')}</p>
        ) : null}

        <div className="flex items-center gap-1.5">
          {onAbort ? (
            <Button size="sm" variant="secondary" onClick={onAbort}>Abort</Button>
          ) : onPromote && !promoting ? (
            <Button size="sm" variant="primary" onClick={onPromote} disabled={freightList.length === 0}>Promote…</Button>
          ) : null}
          {onRefresh ? <Button size="sm" variant="ghost" onClick={onRefresh}>Refresh</Button> : null}
          <Button size="sm" variant="ghost" onClick={onOpen} className="ml-auto">Details</Button>
        </div>
      </CardBody>
    </Card>
  )
}

function FlowArrow() {
  return (
    <div className="flex shrink-0 rotate-90 items-center self-center sm:rotate-0 sm:pt-6" aria-hidden>
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="var(--color-content-subtle)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <path d="M5 12h14" />
        <path d="m12 5 7 7-7 7" />
      </svg>
    </div>
  )
}

/** "Chaos reports for <sha>" — only for freight that carries a full commit SHA. */
function ChaosReportsLink({ freight }: { freight: kargo.Freight }) {
  const sha = freightCommit(freight)
  if (!sha) return null
  return (
    <a
      {...inAppLink(chaosReportsHref(sha))}
      className="block text-[11px] font-medium text-brand-700 hover:underline dark:text-brand-300"
      title={`Chaos Engineering reports for runs that tested ${sha}`}
    >
      Chaos reports for {sha.slice(0, 7)}
    </a>
  )
}

function FreightRow({ freight: f, stages, onOpen, onApprove }: { freight: kargo.Freight; stages: kargo.Stage[]; onOpen(): void; onApprove?(): void }) {
  const liveIn = stages.filter((s) => heldFreight(s).includes(f.id)).map((s) => s.name)
  const verified = f.verifiedIn ?? []
  const approved = f.approvedFor ?? []
  return (
    <li className="flex flex-wrap items-start gap-x-4 gap-y-2 px-4 py-3 transition-colors hover:bg-surface-sunken/40">
      {/* Inline <code> is sized 0.92em of its parent app-wide, so the size goes on the wrapper. */}
      <div className="w-56 min-w-0 shrink-0 text-[12px]">
        <button type="button" onClick={onOpen} title={`Where ${kargo.freightDisplayName(f)} stands in each stage`} className="block max-w-full rounded text-left hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40">
          <code className="inline-block max-w-full truncate rounded bg-surface-sunken px-1.5 py-0.5 align-top font-mono text-[11px] font-semibold text-content">{kargo.freightDisplayName(f)}</code>
        </button>
        <div className="mt-1 truncate font-mono text-[10px] text-content-subtle" title={f.id}>{f.id.slice(0, 16)}</div>
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-[11px] text-content-subtle" title={formatAbsolute(f.created)}>
          {f.warehouse ? `${f.warehouse} · ` : ''}created {formatRelative(f.created)}
        </div>
        <div className="mt-1 space-y-0.5 font-mono text-[11px]">
          {f.images.map((img, i) => (
            <div key={i} className="truncate text-content-muted" title={`${img.repoURL}:${img.tag}${img.digest ? ` (${img.digest})` : ''}`}>
              {img.repoURL.replace(/^https?:\/\//, '')}:<span className="text-content">{img.tag}</span>
            </div>
          ))}
          {(f.commits ?? []).map((c, i) => (
            <div key={i} className="truncate text-content-muted" title={c.message}>
              {c.repoURL.replace(/^https?:\/\//, '')}@<span className="text-content">{c.id.slice(0, 8)}</span>{c.branch ? ` (${c.branch})` : ''}{c.message ? ` — ${c.message}` : ''}
            </div>
          ))}
          {(f.charts ?? []).map((c, i) => (
            <div key={i} className="truncate text-content-muted">{c.repoURL.replace(/^https?:\/\//, '')} {c.name ?? ''}@<span className="text-content">{c.version}</span></div>
          ))}
        </div>
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1">
        <div className="flex flex-wrap justify-end gap-1">
          {liveIn.map((n) => <StatusBadge key={`l-${n}`} kind="healthy">live · {n}</StatusBadge>)}
          {verified.filter((n) => !liveIn.includes(n)).map((n) => <StatusBadge key={`v-${n}`} kind="info">verified · {n}</StatusBadge>)}
          {approved.filter((n) => !verified.includes(n) && !liveIn.includes(n)).map((n) => <StatusBadge key={`a-${n}`} kind="paused">approved · {n}</StatusBadge>)}
        </div>
        <ChaosReportsLink freight={f} />
        {onApprove ? <button type="button" onClick={onApprove} className="rounded text-[11px] font-medium text-brand-700 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40 dark:text-brand-300">Approve for stage…</button> : null}
      </div>
    </li>
  )
}

function PromoteModal({
  stage,
  freight,
  onClose,
  onPromote,
  loading,
}: {
  stage: kargo.Stage
  freight: kargo.Freight[]
  onClose(): void
  onPromote(freightId: string): void
  loading: boolean
}) {
  // Freight that is already verified in an upstream stage (or approved for
  // this one) is what Kargo would normally allow; show it first, but let the
  // operator pick anything — Kargo enforces its own rules on the Promotion.
  // Only freight the stage requests (its origin warehouses — one per app in a
  // shared stage), and not what it already holds for that app.
  const choices = stageFreightChoices(stage, freight)
  const ordered = choices.map((c) => c.freight)
  const eligibleIds = new Set(choices.filter((c) => c.eligible).map((c) => c.freight.id))
  const eligible = (f: kargo.Freight) => eligibleIds.has(f.id)
  const shared = multiApp(stage)
  const [picked, setPicked] = useState<string>(ordered.find(eligible)?.id ?? ordered[0]?.id ?? '')
  if (typeof document === 'undefined') return null

  return (
    <Modal
      open
      onClose={onClose}
      title={`Promote ${stage.name}`}
      description={`${stage.upstream?.length ? `Freight verified in ${stage.upstream.join(' / ')} (or approved for ${stage.name}) is listed first.` : 'Pick the freight bundle to roll into this stage.'}${shared ? ' This stage is shared by the project: only the chosen freight\'s application changes.' : ''}`}
      branded
      footer={
        <>
          <Button size="sm" variant="ghost" onClick={onClose}>Cancel</Button>
          <Button size="sm" variant="primary" onClick={() => { onPromote(picked); onClose() }} loading={loading} disabled={!picked}>Promote</Button>
        </>
      }
    >
      <div className="max-h-[50vh] space-y-2 overflow-y-auto pr-1">
        {ordered.map((f) => {
          const on = picked === f.id
          const ok = eligible(f)
          return (
            <button
              key={f.id}
              type="button"
              onClick={() => setPicked(f.id)}
              className={cn(
                'flex w-full items-start gap-3 rounded-lg border p-3 text-left',
                on ? 'border-transparent bg-brand-50 dark:bg-brand-500/10' : 'border-edge-default bg-surface-raised hover:border-edge-strong',
                !ok && 'opacity-70',
              )}
            >
              <code className="rounded bg-surface-raised px-1.5 py-0.5 font-mono text-[11px] font-semibold text-content ring-1 ring-edge-subtle">{kargo.freightDisplayName(f)}</code>
              <div className="min-w-0 flex-1">
                <div className="text-[11px] text-content-subtle">
                  {shared && f.warehouse ? <span className="font-medium text-content">{f.warehouse} · </span> : null}
                  created {formatRelative(f.created)}
                  {(f.verifiedIn ?? []).length ? ` · verified in ${f.verifiedIn!.join(', ')}` : ''}
                  {!ok ? ' · not yet verified upstream' : ''}
                </div>
                <div className="mt-1 space-y-0.5 font-mono text-[11px]">
                  {f.images.map((img, i) => (
                    <div key={i} className="truncate text-content-muted">
                      {img.repoURL.replace(/^https?:\/\//, '')}:<span className="text-content">{img.tag}</span>
                    </div>
                  ))}
                </div>
              </div>
            </button>
          )
        })}
      </div>
    </Modal>
  )
}

function ApproveModal({
  freight,
  stages,
  onClose,
  onApprove,
  loading,
}: {
  freight: kargo.Freight
  stages: kargo.Stage[]
  onClose(): void
  onApprove(stage: string): void
  loading: boolean
}) {
  const candidates = stages.filter((s) => !(freight.approvedFor ?? []).includes(s.name) && !(freight.verifiedIn ?? []).includes(s.name))
  const [picked, setPicked] = useState<string>(candidates[0]?.name ?? '')
  if (typeof document === 'undefined') return null
  return (
    <Modal
      open
      onClose={onClose}
      title={`Approve ${kargo.freightDisplayName(freight)}`}
      description="Manual approval lets this freight be promoted into a stage without having been verified upstream — the same as `kargo approve`."
      branded
      footer={
        <>
          <Button size="sm" variant="ghost" onClick={onClose}>Cancel</Button>
          <Button size="sm" variant="primary" onClick={() => { onApprove(picked); onClose() }} loading={loading} disabled={!picked}>Approve</Button>
        </>
      }
    >
      {candidates.length === 0 ? (
        <p className="text-[12px] text-content-muted">This freight is already verified or approved for every stage.</p>
      ) : (
        <div className="space-y-1.5">
          {candidates.map((s) => (
            <button
              key={s.name}
              type="button"
              onClick={() => setPicked(s.name)}
              className={cn('flex w-full items-center justify-between rounded-lg border px-3 py-2 text-left text-[12px]', picked === s.name ? 'border-transparent bg-brand-50 dark:bg-brand-500/10' : 'border-edge-default bg-surface-raised hover:border-edge-strong')}
            >
              <span className="font-semibold text-content">{s.name}</span>
              <StatusBadge kind={stageStatus(s).kind}>{stageStatus(s).label}</StatusBadge>
            </button>
          ))}
        </div>
      )}
    </Modal>
  )
}

export default KargoStages
