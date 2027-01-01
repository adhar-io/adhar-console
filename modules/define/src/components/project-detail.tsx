import { type ReactNode, useMemo, useState } from 'react'
import { Button, EmptyState, segmentClass, segmentedTrackClass, StatusBadge, Tabs } from '@adhar/shell-ui'
import { cn, formatRelative } from '@adhar/utils'
import { useCycles, useLabels, useModules, useProject, useProjectSummary } from '../data/plane.ts'
import { usePlanIssues } from '../data/planning-plane.ts'
import { useProjectMeta } from '../data/planning-store.ts'
import { daysLeft, deriveHealth, effectiveHealth, isBugLabel, isOpen, isOverdue, toMs } from '../data/planning-model.ts'
import { usePlanningParams, useSetPlanningParams } from '../data/planning-nav.ts'
import { useOpenDefine } from '../data/insights-nav.ts'
import { ProjectCoverSection } from './cover-picker.tsx'
import { SettingsCard, SettingsIcon } from './settings-kit.tsx'
import { ProjectAdharPanel } from './project-adhar.tsx'
import { LabelsTab, ProjectDangerZone, ProjectFeatures, ProjectHousekeeping, ProjectMembersTab, WorkflowTab } from './project-admin.tsx'
import { EstimatesTab, HealthOverrideForm, NotificationsTab, ProjectDetailsForm, TenancyLink } from './project-settings.tsx'
import { AutomationEditor } from './automation-editor.tsx'
import { ProjectMark } from './project-picker.tsx'
import { IconBell, IconBoard, IconBolt, IconFlow, IconGear, IconList, IconOverview, IconPeople, IconRuler, IconSprint, IconTag, IconTrash } from './work-ui.tsx'
import { IssueDrawer } from './issue-drawer.tsx'
import { AvatarStack, HealthBadge, Loading, Meter, ProblemState, SectionTitle, SidePanel, Stat, usePeople } from './planning-ui.tsx'

/**
 * Project drawer — overview (health, progress, state mix, sprint, epics,
 * recent activity, shortcuts into the project's pages) and every project
 * setting, grouped so the drawer has five tabs instead of eight:
 *
 *   Workflow   states + transition rules · labels · estimates   (pills)
 *   Settings   general · cover · health · notifications · features · danger zone
 *
 * `ptab` in the URL names the leaf (`labels`, `notifications`, …), so older
 * deep links keep working.
 */

type Top = 'overview' | 'members' | 'workflow' | 'automation' | 'settings'
type Leaf = Top | 'states' | 'labels' | 'estimates' | 'general' | 'appearance' | 'health' | 'notifications' | 'features' | 'danger'
const PARENT: Record<Leaf, Top> = {
  overview: 'overview',
  members: 'members',
  automation: 'automation',
  workflow: 'workflow',
  states: 'workflow',
  labels: 'workflow',
  estimates: 'workflow',
  settings: 'settings',
  general: 'settings',
  appearance: 'settings',
  health: 'settings',
  notifications: 'settings',
  features: 'settings',
  danger: 'settings',
}
const DEFAULT_LEAF: Partial<Record<Top, Leaf>> = { workflow: 'states', settings: 'general' }
const isLeaf = (x: unknown): x is Leaf => typeof x === 'string' && x in PARENT

export function ProjectDetail({
  projectId,
  onClose,
  onSetActive,
}: {
  projectId: string
  onClose(): void
  onSetActive(id: string): void
}) {
  const project = useProject(projectId)
  const summary = useProjectSummary(projectId)
  const params = usePlanningParams()
  const setParams = useSetPlanningParams()
  const [localLeaf, setLocalLeaf] = useState<Leaf>(() => (isLeaf(params.ptab) ? params.ptab : 'overview'))
  const linked = params.pd === projectId
  const rawLeaf: Leaf = linked && isLeaf(params.ptab) ? params.ptab : localLeaf
  const top = PARENT[rawLeaf]
  const leaf: Leaf = rawLeaf === top ? DEFAULT_LEAF[top] ?? top : rawLeaf
  const setLeaf = (t: Leaf) => {
    setLocalLeaf(t)
    if (linked) setParams({ ptab: t === 'overview' ? undefined : t })
  }
  const p = project.data
  const openDefine = useOpenDefine()

  return (
    <SidePanel
      widthId="define.project"
      onClose={onClose}
      eyebrow={
        <>
          Project
          {p ? <span className="rounded-md bg-surface-sunken px-1.5 py-0.5 font-mono text-[10px] text-content-muted">{p.identifier}</span> : null}
          {p?.archived_at ? <StatusBadge kind="paused">archived</StatusBadge> : null}
        </>
      }
      title={<span className="inline-flex items-center gap-2">{p ? <ProjectMark project={p} /> : null}{p?.name ?? 'Project'}</span>}
      meta={p?.description || undefined}
      actions={<Button size="sm" onClick={() => onSetActive(projectId)}>Set as active</Button>}
    >
      {project.isLoading ? <Loading variant="detail" label="Loading project…" /> : project.isError ? <ProblemState error={project.error} onRetry={() => project.refetch()} /> : !p ? null : (
        <Tabs
          ariaLabel="Project"
          value={top}
          onChange={(t) => setLeaf(t as Top)}
          tabs={[
            { id: 'overview', label: 'Overview', icon: <IconOverview /> },
            { id: 'members', label: 'Members', icon: <IconPeople />, badge: summary.data?.counts?.members ? { kind: 'unknown', value: summary.data.counts.members } : undefined },
            { id: 'workflow', label: 'Workflow', icon: <IconFlow /> },
            { id: 'automation', label: 'Automation', icon: <IconBolt /> },
            { id: 'settings', label: 'Settings', icon: <IconGear /> },
          ]}
        >
          {(active) => (
            <div className="pt-4">
              {active === 'members'
                ? <ProjectMembersTab projectId={projectId} />
                : active === 'workflow'
                ? (
                  <SubTabs
                    label="Workflow"
                    value={leaf}
                    onChange={setLeaf}
                    tabs={[
                      { id: 'states', label: 'States & rules', icon: <IconFlow /> },
                      { id: 'labels', label: 'Labels', icon: <IconTag /> },
                      { id: 'estimates', label: 'Estimates', icon: <IconRuler /> },
                    ]}
                  >
                    {leaf === 'labels' ? <LabelsTab projectId={projectId} /> : leaf === 'estimates' ? <EstimatesTab projectId={projectId} /> : <WorkflowTab projectId={projectId} />}
                  </SubTabs>
                )
                : active === 'automation'
                ? <AutomationEditor projectId={projectId} />
                : active === 'settings'
                ? (
                  <SubTabs
                    label="Settings"
                    value={leaf}
                    onChange={setLeaf}
                    tabs={[
                      { id: 'general', label: 'General', icon: <IconGear /> },
                      { id: 'appearance', label: 'Cover', icon: <IconImage /> },
                      { id: 'health', label: 'Health', icon: <IconPulse /> },
                      { id: 'notifications', label: 'Notifications', icon: <IconBell /> },
                      { id: 'features', label: 'Features', icon: <IconToggle /> },
                      { id: 'danger', label: 'Danger zone', icon: <IconTrash /> },
                    ]}
                  >
                    {leaf === 'appearance'
                      ? <ProjectCoverSection project={p} />
                      : leaf === 'health'
                      ? <HealthOverrideForm projectId={projectId} />
                      : leaf === 'notifications'
                      ? <NotificationsTab projectId={projectId} />
                      : leaf === 'features'
                      ? (
                        <div className="space-y-4">
                          <ProjectFeatures project={p} />
                          <SettingsCard
                            icon={<SettingsIcon.template />}
                            title="Work item types and templates"
                            description="Templates for new work items (bug, story, task) are managed from the Issues page's new-item dialog."
                          />
                        </div>
                      )
                      : leaf === 'danger'
                      ? (
                        <div className="space-y-4">
                          <ProjectHousekeeping project={p} />
                          <ProjectDangerZone project={p} onGone={onClose} />
                        </div>
                      )
                      : (
                        <div className="space-y-4">
                          <ProjectDetailsForm project={p} />
                          <TenancyLink project={p} />
                        </div>
                      )}
                  </SubTabs>
                )
                : (
                  <Overview
                    projectId={projectId}
                    onLink={() => setLeaf('general')}
                    onGo={(section) => {
                      onSetActive(projectId)
                      openDefine(section, { project: projectId })
                    }}
                  />
                )}
            </div>
          )}
        </Tabs>
      )}
    </SidePanel>
  )
}

/**
 * Second-level tabs inside a drawer tab: the console's segmented control — a
 * soft track with the active one as the raised surface — so they read on the
 * drawer's canvas (a sunken pill with a ring all but vanished there). One row;
 * scrolls sideways on narrow drawers.
 */
function SubTabs({ label, value, onChange, tabs, children }: { label: string; value: Leaf; onChange(l: Leaf): void; tabs: Array<{ id: Leaf; label: string; icon: ReactNode }>; children: ReactNode }) {
  return (
    <div className="space-y-4">
      <div role="tablist" aria-label={label} className={cn(segmentedTrackClass, 'overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden')}>
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={value === t.id}
            onClick={() => onChange(t.id)}
            className={segmentClass(value === t.id, { size: 'md', className: 'gap-1.5 px-3.5' })}
          >
            <span className={value === t.id ? 'text-brand-600 dark:text-brand-300' : 'text-content-subtle'}>{t.icon}</span>
            {t.label}
          </button>
        ))}
      </div>
      <div role="tabpanel">{children}</div>
    </div>
  )
}

const IconImage = ({ size = 13 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><rect x="3" y="4" width="18" height="16" rx="2" /><circle cx="9" cy="10" r="1.75" /><path d="m21 16-5-5-9 9" /></svg>
)
const IconPulse = ({ size = 13 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M3 12h4l3-8 4 16 3-8h4" /></svg>
)
const IconToggle = ({ size = 13 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><rect x="2" y="7" width="20" height="10" rx="5" /><circle cx="16" cy="12" r="2.5" /></svg>
)

const STATE_GROUPS: Array<{ id: string; label: string; color: string }> = [
  { id: 'backlog', label: 'Backlog', color: '#cbd5e1' },
  { id: 'unstarted', label: 'Todo', color: '#64748b' },
  { id: 'started', label: 'In progress', color: '#f59e0b' },
  { id: 'completed', label: 'Done', color: '#10b981' },
]

function Overview({ projectId, onLink, onGo }: { projectId: string; onLink(): void; onGo(section: string): void }) {
  const issues = usePlanIssues(projectId)
  const cycles = useCycles(projectId)
  const modules = useModules(projectId)
  const labels = useLabels(projectId)
  const meta = useProjectMeta(projectId)
  const { people } = usePeople()
  const [openIssue, setOpenIssue] = useState<string | null>(null)

  const data = useMemo(() => {
    const list = (issues.data ?? []).filter((i) => i.state_group !== 'cancelled')
    const done = list.filter((i) => i.state_group === 'completed').length
    const open = list.filter(isOpen)
    const bugIds = new Set((labels.data ?? []).filter((l) => isBugLabel(l.name)).map((l) => l.id))
    const active = (cycles.data ?? []).find((c) => c.status === 'current')
    const derived = deriveHealth({
      items: list,
      activeSprint: active ? { start_date: active.start_date, end_date: active.end_date, total: (active.total_issues ?? 0) - (active.cancelled_issues ?? 0), done: active.completed_issues ?? 0 } : undefined,
    })
    const recent = [...(issues.data ?? [])].sort((a, b) => (toMs(b.updated_at ?? b.created_at) ?? 0) - (toMs(a.updated_at ?? a.created_at) ?? 0)).slice(0, 8)
    return {
      total: list.length,
      done,
      open: open.length,
      overdue: open.filter((i) => isOverdue(i)).length,
      bugs: open.filter((i) => i.labels.some((l) => bugIds.has(l))).length,
      inProgress: open.filter((i) => i.state_group === 'started').length,
      active,
      derived,
      recent,
      groups: STATE_GROUPS.map((g) => ({ ...g, n: list.filter((i) => (i.state_group ?? 'backlog') === g.id).length })),
    }
  }, [issues.data, cycles.data, labels.data])

  if (issues.isLoading) return <Loading variant="detail" label="Loading work items…" />
  if (issues.isError) return <ProblemState error={issues.error} onRetry={() => issues.refetch()} />
  const eff = effectiveHealth(data.derived, meta.data?.healthOverride)
  const epics = (modules.data ?? []).filter((m) => m.status === 'in-progress' || m.status === 'planned')

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-3">
        <HealthBadge health={eff.health} overridden={eff.overridden} />
        <span className="min-w-0 flex-1 text-[12px] text-content-muted">{eff.reasons.join(' · ')}</span>
        <div className="flex flex-wrap gap-1.5">
          <QuickLink icon={<IconList />} label="Issues" onClick={() => onGo('issues')} />
          <QuickLink icon={<IconBoard />} label="Board" onClick={() => onGo('board')} />
          <QuickLink icon={<IconSprint />} label="Sprints" onClick={() => onGo('cycles')} />
        </div>
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
        <Stat label="Work items" value={data.total} />
        <Stat label="Done" value={data.done} hint={data.total ? `${Math.round((data.done / data.total) * 100)}%` : undefined} />
        <Stat label="In progress" value={data.inProgress} />
        <Stat label="Open" value={data.open} />
        <Stat label="Overdue" value={data.overdue} tone={data.overdue ? 'warn' : undefined} />
        <Stat label="Open bugs" value={data.bugs} tone={data.bugs ? 'warn' : undefined} />
      </div>

      {data.total
        ? (
          <section>
            <SectionTitle>Where the work is</SectionTitle>
            <div className="flex h-2.5 w-full gap-0.5 overflow-hidden rounded-full" role="img" aria-label={data.groups.map((g) => `${g.label} ${g.n}`).join(', ')}>
              {data.groups.filter((g) => g.n).map((g) => <span key={g.id} style={{ flexGrow: g.n, background: g.color }} className="first:rounded-l-full last:rounded-r-full" title={`${g.label}: ${g.n}`} />)}
            </div>
            <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-content-muted">
              {data.groups.map((g) => (
                <li key={g.id} className="inline-flex items-center gap-1.5">
                  <span aria-hidden className="size-2 rounded-full" style={{ background: g.color }} />
                  {g.label} <span className="tabular-nums text-content">{g.n}</span>
                </li>
              ))}
            </ul>
          </section>
        )
        : null}

      <ProjectAdharPanel projectId={projectId} onLink={onLink} />

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <section>
          <SectionTitle>Active sprint</SectionTitle>
          {cycles.isLoading ? <Loading variant="list" rows={1} label="Loading the active sprint…" /> : data.active
            ? (
              <div className="space-y-2 rounded-xl border border-edge-default bg-surface-raised p-4">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-[13px] font-semibold text-content">{data.active.name}</span>
                  <span className="text-[12px] tabular-nums text-content-muted">{daysLeft(data.active.end_date) === undefined ? 'No end date' : `${daysLeft(data.active.end_date)}d left`}</span>
                </div>
                <Meter value={data.active.progress ?? 0} label="Sprint progress" />
                <div className="text-[12px] text-content-muted">{data.active.completed_issues ?? 0} of {(data.active.total_issues ?? 0) - (data.active.cancelled_issues ?? 0)} done</div>
              </div>
            )
            : <EmptyState compact title="No sprint is running" action={<Button size="sm" onClick={() => onGo('cycles')}>Open sprints</Button>} />}
        </section>
        <section>
          <SectionTitle>Epics in flight · {epics.length}</SectionTitle>
          {modules.isLoading ? <Loading variant="widget" rows={3} label="Loading epics…" /> : epics.length
            ? (
              <ul className="space-y-2">
                {epics.slice(0, 5).map((m) => {
                  const total = (m.total_issues ?? 0) - (m.cancelled_issues ?? 0)
                  const pct = total ? Math.round(((m.completed_issues ?? 0) / total) * 100) : 0
                  return (
                    <li key={m.id} className="rounded-lg border border-edge-subtle bg-surface-raised px-3 py-2.5">
                      <div className="flex items-center justify-between gap-2 text-[12px]">
                        <span className="truncate font-medium text-content">{m.name}</span>
                        <span className="tabular-nums text-content-muted">{pct}%</span>
                      </div>
                      <Meter value={pct} className="mt-1" label={`${m.name} progress`} />
                    </li>
                  )
                })}
              </ul>
            )
            : <EmptyState compact title="No epics planned or in progress" action={<Button size="sm" onClick={() => onGo('modules')}>Open epics</Button>} />}
        </section>
      </div>

      <section>
        <SectionTitle>Recently updated</SectionTitle>
        {data.recent.length
          ? (
            <ul className="divide-y divide-edge-subtle overflow-hidden rounded-xl border border-edge-default bg-surface-raised">
              {data.recent.map((i) => (
                <li key={i.id}>
                  <button type="button" onClick={() => setOpenIssue(i.id)} className="flex w-full items-center gap-3 px-4 py-2 text-left hover:bg-surface-sunken/60">
                    <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: i.state_color ?? 'var(--color-edge-strong)' }} title={i.state_name} />
                    <span className="min-w-0 flex-1 truncate text-[13px] text-content">{i.name}</span>
                    <AvatarStack ids={i.assignees} people={people} max={2} size={18} />
                    <span className="hidden shrink-0 text-[11px] text-content-subtle sm:inline">{formatRelative(i.updated_at ?? i.created_at)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )
          : <EmptyState compact title="No work items yet" />}
      </section>
      {openIssue ? <IssueDrawer projectId={projectId} issueId={openIssue} onClose={() => setOpenIssue(null)} onPick={setOpenIssue} /> : null}
    </div>
  )
}

function QuickLink({ icon, label, onClick }: { icon: ReactNode; label: string; onClick(): void }) {
  return (
    <button type="button" onClick={onClick} className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-edge-default bg-surface-raised px-2.5 text-[12px] font-medium text-content-muted hover:bg-surface-sunken hover:text-content">
      <span className="text-content-subtle">{icon}</span>
      {label}
    </button>
  )
}
