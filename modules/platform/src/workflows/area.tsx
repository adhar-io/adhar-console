import { lazy, Suspense, useCallback } from 'react'
import { Button, Can, CONSOLE_PERMISSIONS, consoleCheck, EmptyState, useCan } from '@adhar/shell-ui'
import { ConnectionGate } from '../components/connection-banner.tsx'
import { LATER_SECTIONS, SECTIONS, UNTABBED_SECTIONS, type WorkflowSection } from './data/gvr.ts'
import { anyEngine } from './data/api.ts'
import { engineChoice, goToSection, useCapabilities, useIsPlatformStaff, useScope, useWfParams } from './data/hooks.ts'
import type { Workflow } from './data/nodes.ts'
import { formatTemporalRef, type TemporalRun } from './data/temporal.ts'
import { Loading, parseRunRef } from './views/common.tsx'
import { ApprovalsView } from './views/approvals.tsx'
import { CatalogView } from './views/catalog.tsx'
import { EngineView } from './views/engine.tsx'
import { HistoryView } from './views/history.tsx'
import { OverviewView } from './views/overview.tsx'
import { RunView } from './views/run-view.tsx'
import { RunsView, type RunsTab } from './views/runs.tsx'

// The designer brings the YAML model (`yaml`) and, once a document is open,
// the edit canvas (@xyflow): neither belongs in the chunk every Workflows page loads.
const DesignerView = lazy(() => import('./views/designer.tsx').then((m) => ({ default: m.DesignerView })))
// The Temporal run drawer (T2-C3): history, queries and request-object actions.
// Schedules write CronWorkflow YAML and publish it: the `yaml` package stays out of the area's chunk (chunks_test.ts).
const SchedulesPage = lazy(() => import('./views/schedules.tsx').then((m) => ({ default: m.SchedulesPage })))
const TriggersPage = lazy(() => import('./views/triggers.tsx').then((m) => ({ default: m.TriggersPage })))
const TemporalRunView = lazy(() => import('./views/temporal-run.tsx').then((m) => ({ default: m.TemporalRunView })))

/**
 * Platform → Batch & Workflows, the workflow tabs (design 0026 §6.1): the
 * section router, the capability gate and the run drawer every page can open.
 *
 * The page's title and its one tab row are the console's frame (they also
 * carry the batch tabs, which are another module's), so this renders only the
 * active tab's body.
 *
 * Loaded on demand by `home.tsx` for every `workflows` / `workflow-*` section.
 * The canvases (@xyflow) are NOT among its static imports: the run view loads
 * the run canvas when its Graph tab renders and the designer loads the edit
 * canvas when it opens a document (W1 acceptance 5, `chunks_test.ts`).
 *
 * The gate asks one thing — the capability probe — and when NEITHER engine is
 * installed (Argo's CRDs absent and Temporal not configured, design 0029 §8.1)
 * every page says so in one honest state, with the way to enable it for the
 * people who can (the pattern game days use). Each engine keeps its own empty
 * state inside the pages.
 */

export function WorkflowsArea({ section }: { section: string }) {
  const later = LATER_SECTIONS[section]
  const active = ([...SECTIONS, ...UNTABBED_SECTIONS] as readonly string[]).includes(section) ? section as WorkflowSection : 'workflows'
  const [params, setParams] = useWfParams()
  const caps = useCapabilities()
  const scope = useScope()
  const platform = useIsPlatformStaff()
  const admin = useCan(consoleCheck(CONSOLE_PERMISSIONS.workflowsAdmin))
  const runRef = parseRunRef(params.run)
  const engine = engineChoice(params.engine, caps.caps)
  const onEngine = useCallback((e: string) => setParams({ engine: e }), [setParams])
  const openRun = useCallback((w: Workflow) => {
    if (w.metadata.namespace && w.metadata.name) setParams({ run: `${w.metadata.namespace}/${w.metadata.name}`, node: undefined, tab: undefined }, true)
  }, [setParams])
  const openTemporalRun = useCallback((r: TemporalRun) => {
    setParams({ run: formatTemporalRef(r), node: undefined, tab: undefined }, true)
  }, [setParams])
  const installed = anyEngine(caps.caps)

  return (
    <div className="space-y-6">
      <ConnectionGate>
        {caps.isLoading ? <Loading label="Checking for workflow engines…" /> : !installed ? (
          <NotInstalled />
        ) : (
          <div className="space-y-4">
            {caps.caps.installed && caps.bff && !caps.caps.argoServer.reachable ? (
              <p role="status" className="rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
                The console cannot reach argo-server. Runs, submit, stop and resubmit still work; retry, approvals, logs after clean-up and History need it.
              </p>
            ) : caps.caps.installed && !caps.bff ? (
              <p role="status" className="rounded-lg border border-edge-default bg-surface-sunken px-3 py-2 text-xs text-content-muted">
                This console server has no Workflows API yet: runs are read from the cluster directly, and retry, approvals and History are unavailable.
              </p>
            ) : null}
            {later ? (
              <EmptyState title="Not in this release yet" description={later} action={<Button size="sm" onClick={() => goToSection('workflows')}>Go to the overview</Button>} />
            ) : active === 'workflows' ? (
              <OverviewView scope={scope} caps={caps.caps} platform={platform} engine={engine} onEngine={onEngine} onOpenRun={openRun} onOpenTemporalRun={openTemporalRun} onSection={(s, extra) => goToSection(s, extra)} />
            ) : active === 'workflow-catalog' ? (
              <CatalogView scope={scope} q={params.q} onQuery={(q) => setParams({ q: q || undefined })} onOpenRun={openRun} onHistory={(e) => goToSection('workflow-history', { ...(e.namespace ? { ns: e.namespace } : {}), q: e.name })} onDesign={(e) => goToSection('workflow-designer', { ...(e.namespace ? { ns: e.namespace } : {}), q: e.name, view: e.kind })} caps={caps.caps} onOpenTemporalRun={openTemporalRun} />
            ) : active === 'workflow-designer' ? (
              <Suspense fallback={<Loading label="Loading the designer…" />}>
                <DesignerView
                  scope={scope}
                  caps={caps.caps}
                  ns={params.ns}
                  name={params.q}
                  kind={params.view}
                  onParams={(p) => setParams(p)}
                  onOpenRun={(r) => setParams({ run: `${r.namespace}/${r.name}`, node: undefined, tab: 'graph' }, true)}
                  onOpenTemporalRun={(r) => setParams({ run: formatTemporalRef(r), node: undefined, tab: undefined }, true)}
                />
              </Suspense>
            ) : active === 'workflow-runs' ? (
              <RunsView scope={scope} caps={caps.caps} engine={engine} onEngine={onEngine} tab={params.view} onTab={(t: RunsTab) => setParams({ view: t })} onOpen={openRun} onOpenTemporal={openTemporalRun} />
            ) : active === 'workflow-approvals' ? (
              <ApprovalsView caps={caps.caps} onOpen={(r, node) => setParams({ run: formatTemporalRef(r), tab: 'graph', node }, true)} />
            ) : active === 'workflow-schedules' ? (
              <Suspense fallback={<Loading label="Loading schedules…" />}>
                <SchedulesPage scope={scope} caps={caps.caps} onOpenRun={openRun} onOpenTemporalRun={(r) => setParams({ run: formatTemporalRef(r), node: undefined, tab: undefined }, true)} />
              </Suspense>
            ) : active === 'workflow-triggers' ? (
              <Suspense fallback={<Loading label="Loading triggers…" />}>
                <TriggersPage scope={scope} caps={caps.caps} onOpenRun={openRun} onOpenSchedules={() => goToSection('workflow-schedules')} />
              </Suspense>
            ) : active === 'workflow-history' ? (
              <HistoryView scope={scope} caps={caps.caps} engine={engine} onEngine={onEngine} onOpenTemporal={openTemporalRun} ns={params.ns} uid={params.uid} template={params.q} onParams={(p, push) => setParams(p, push)} />
            ) : (
              admin || platform ? <EngineView caps={caps.caps} /> : <EmptyState title="The engine page is for platform staff" />
            )}
          </div>
        )}
      </ConnectionGate>
      {runRef?.engine === 'temporal' && caps.caps.temporal?.installed ? (
        <Suspense fallback={null}>
          <TemporalRunView
            runRef={runRef}
            tab={params.tab}
            node={params.node}
            caps={caps.caps}
            onClose={() => setParams({ run: undefined, node: undefined, tab: undefined })}
            onParams={(p) => setParams(p)}
          />
        </Suspense>
      ) : runRef?.engine === 'argo' && caps.caps.installed ? (
        <RunView
          namespace={runRef.namespace}
          name={runRef.name}
          tab={params.tab}
          node={params.node}
          caps={caps.caps}
          onClose={() => setParams({ run: undefined, node: undefined, tab: undefined })}
          onParams={(p) => setParams(p)}
        />
      ) : null}
    </div>
  )
}

function NotInstalled() {
  return (
    <EmptyState
      title="No workflow engine is enabled on this cluster"
      description="Workflows run on the platform's Argo Workflows package, durable workflows on its Temporal package. Once either is enabled, templates, runs, approvals and history appear here."
      action={
        <Can check={consoleCheck(CONSOLE_PERMISSIONS.packagesToggle)}>
          <Button size="sm" onClick={() => goToSection('marketplace')}>Enable it in Marketplace</Button>
        </Can>
      }
    />
  )
}
