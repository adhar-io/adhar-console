import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { type KubeObject } from '@adhar/api-clients/k8s'
import { Badge, Button, EmptyState, Field, Input, Select, Sparkline, Tabs, Textarea, useAi } from '@adhar/shell-ui'
import { cn } from '@adhar/utils'
import { listAcross } from '../../workflows/data/api.ts'
import { type Scope, useWorkflowCluster } from '../../workflows/data/hooks.ts'
import type { ChaosSettings } from '../data/catalogue.ts'
import { useCatalogue } from '../data/hooks.ts'
import { ENVIRONMENTS, type GameDayEnvironment, type GameDayParameters, type GameDayXR } from '../data/plan.ts'
import {
  type CalendarEntry,
  type CoverageApp,
  coverage,
  coverageTrend,
  type DraftReview,
  planFromTemplate,
  programs,
  reviewDraft,
  type TemplateContext,
  templatesFor,
  upcoming,
} from '../data/program.ts'
import type { RunModel } from '../data/runs.ts'
import { Kpi, Section } from './ui.tsx'

const APPLICATIONS = { group: 'platform.adhar.io', version: 'v1alpha1', resource: 'applications', namespaced: true } as const
type AppXR = KubeObject & { metadata: { name: string; namespace?: string; labels?: Record<string, string> }; spec?: { parameters?: { project?: string } } }

/** The apps of the scope, with their team: `adhar.io/team`, else the project. */
export function useCoverageApps(scope: Scope) {
  const { cluster, key } = useWorkflowCluster()
  return useQuery({
    queryKey: ['gamedays', 'apps', key, scope.key],
    queryFn: async (): Promise<CoverageApp[]> => {
      const items = await listAcross<AppXR>(APPLICATIONS, { namespaces: [...new Set(scope.namespaces.map((n) => n.namespace))], cluster, only: scope.only }).catch(() => [] as AppXR[])
      return (Array.isArray(items) ? items : (items as { items?: AppXR[] }).items ?? []).map((a) => ({
        name: a.metadata.labels?.['adhar.io/application'] ?? a.metadata.name,
        ...(a.metadata.namespace ? { namespace: a.metadata.namespace } : {}),
        team: a.metadata.labels?.['adhar.io/team'] ?? a.spec?.parameters?.project ?? a.metadata.namespace,
      }))
    },
    enabled: scope.ready,
    staleTime: 60_000,
  })
}

type Tab = 'calendar' | 'coverage' | 'templates' | 'draft'

/** The game-day program (G3): calendar, coverage, templates and AI-drafted plans. */
export function ProgramView({ scope, plans, runs, settings, namespaces, onOpenPlan, onNewPlan }: {
  scope: Scope
  plans: readonly GameDayXR[]
  runs: readonly RunModel[]
  settings?: ChaosSettings
  namespaces: readonly string[]
  onOpenPlan(ns: string, name: string): void
  onNewPlan(initial: { name?: string; parameters: GameDayParameters; labels?: Record<string, string>; annotations?: Record<string, string> }): void
}) {
  const [tab, setTab] = useState<Tab>('calendar')
  return (
    <div className="space-y-3">
      <Tabs<Tab>
        variant="pills"
        value={tab}
        onChange={setTab}
        ariaLabel="Program"
        tabs={[{ id: 'calendar', label: 'Calendar' }, { id: 'coverage', label: 'Coverage' }, { id: 'templates', label: 'Templates' }, { id: 'draft', label: 'Draft from an incident' }]}
      />
      {tab === 'calendar' ? <Calendar plans={plans} settings={settings} onOpenPlan={onOpenPlan} /> : null}
      {tab === 'coverage' ? <Coverage scope={scope} runs={runs} /> : null}
      {tab === 'templates' ? <Templates onNewPlan={onNewPlan} /> : null}
      {tab === 'draft' ? <Draft namespaces={namespaces} taken={plans.map((p) => p.metadata.name)} onNewPlan={onNewPlan} /> : null}
    </div>
  )
}

const DAY = 86_400_000

function Calendar({ plans, settings, onOpenPlan }: { plans: readonly GameDayXR[]; settings?: ChaosSettings; onOpenPlan(ns: string, name: string): void }) {
  const start = useMemo(() => {
    const d = new Date()
    d.setHours(0, 0, 0, 0)
    d.setDate(d.getDate() - d.getDay())
    return d.getTime()
  }, [])
  const end = start + 35 * DAY
  const entries = useMemo(() => upcoming(plans, settings ?? { blackouts: [] }, Date.now(), end), [plans, settings, end])
  const byDay = useMemo(() => {
    const m = new Map<number, CalendarEntry[]>()
    for (const e of entries) {
      const d = new Date(e.at)
      d.setHours(0, 0, 0, 0)
      m.set(d.getTime(), [...(m.get(d.getTime()) ?? []), e])
    }
    return m
  }, [entries])
  const blackoutOn = (day: number) => (settings?.blackouts ?? []).find((b) => Date.parse(b.from) < day + DAY && Date.parse(b.to) > day)
  const groups = programs(plans).filter((g) => g.program)
  return (
    <div className="space-y-3">
      <Section title="Next five weeks" sub={settings?.lever === 'engaged' ? 'the safety lever is ENGAGED: nothing starts' : `${entries.length} scheduled starts`}>
        <div className="grid grid-cols-7 gap-px overflow-hidden rounded-lg border border-edge-default bg-edge-subtle text-[11px]">
          {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => <div key={d} className="bg-surface-raised px-1.5 py-1 font-semibold text-content-subtle">{d}</div>)}
          {Array.from({ length: 35 }, (_, i) => start + i * DAY).map((day) => {
            const b = blackoutOn(day)
            const today = Date.now() >= day && Date.now() < day + DAY
            return (
              <div key={day} title={b ? `Blackout: ${b.reason ?? ''}` : undefined} className={cn('min-h-20 bg-surface-raised p-1', b && 'bg-[repeating-linear-gradient(45deg,transparent,transparent_6px,rgba(245,158,11,0.12)_6px,rgba(245,158,11,0.12)_12px)]', day + DAY < Date.now() && 'opacity-50')}>
                <div className={cn('mb-0.5 text-[10.5px]', today ? 'font-bold text-brand-600' : 'text-content-subtle')}>{new Date(day).getDate()}</div>
                {(byDay.get(day) ?? []).map((e, i) => (
                  <button key={i} type="button" onClick={() => onOpenPlan(e.namespace, e.plan)} className={cn('mb-0.5 block w-full truncate rounded px-1 text-left', e.blackout ? 'bg-amber-100 text-amber-900 line-through' : e.environment === 'prod' ? 'bg-violet-100 text-violet-900' : 'bg-sky-100 text-sky-900')}>
                    {new Date(e.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} {e.title}
                  </button>
                ))}
              </div>
            )
          })}
        </div>
      </Section>
      <Section title="Programs" sub="plans grouped by spec.parameters.program">
        {groups.length === 0 ? <p className="text-[12px] text-content-subtle">No recurring program yet. Give unattended plans a program name and a cron schedule to run them monthly.</p> : (
          <ul className="space-y-1 text-[12px]">
            {groups.map((g) => (
              <li key={g.program}>
                <b className="text-content">{g.program}</b>: {g.plans.map((p) => p.spec.parameters.displayName || p.metadata.name).join(', ')}
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  )
}

function Coverage({ scope, runs }: { scope: Scope; runs: readonly RunModel[] }) {
  const apps = useCoverageApps(scope)
  const now = useMemo(() => Date.now(), [])
  const c = useMemo(() => coverage(apps.data ?? [], runs, now), [apps.data, runs, now])
  const trend = useMemo(() => coverageTrend(apps.data ?? [], runs, now, 12), [apps.data, runs, now])
  if (apps.isLoading) return <p className="text-[12px] text-content-subtle">Loading applications…</p>
  if (!apps.data?.length) return <EmptyState title="No applications in scope" description="Coverage counts Application objects (platform.adhar.io) in the projects you can see." />
  return (
    <div className="space-y-3">
      <div className="grid gap-2 sm:grid-cols-3">
        <Kpi label="Coverage" value={`${Math.round(c.overall.ratio * 100)}%`} sub={`${c.overall.covered} of ${c.overall.apps} apps passed a game day in 90 days`} tone={c.overall.ratio >= 0.8 ? 'good' : c.overall.ratio >= 0.5 ? 'warn' : 'bad'} />
        <Kpi label="Runs (12 weeks)" value={trend.reduce((n, p) => n + p.runs, 0)} sub={`${trend.reduce((n, p) => n + p.passed, 0)} passed`} />
        <div className="rounded-xl border border-edge-default bg-surface-raised p-3">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-content-subtle">Trend</div>
          <Sparkline points={trend.map((p) => ({ v: Math.round(p.coverage * 100), t: p.at }))} height={36} />
        </div>
      </div>
      <Section title="Per team" sub="weakest first">
        <table className="w-full text-[12px]">
          <thead className="text-left text-content-subtle"><tr><th>Team</th><th>Coverage</th><th>Not covered</th></tr></thead>
          <tbody>
            {c.teams.map((t) => (
              <tr key={t.team} className="border-t border-edge-subtle">
                <td className="py-1 font-medium text-content">{t.team}</td>
                <td>
                  <div className="flex items-center gap-2">
                    <div className="h-1.5 w-24 overflow-hidden rounded bg-surface-sunken"><div className={cn('h-full', t.ratio >= 0.8 ? 'bg-emerald-500' : t.ratio >= 0.5 ? 'bg-amber-500' : 'bg-rose-500')} style={{ width: `${Math.round(t.ratio * 100)}%` }} /></div>
                    {t.covered}/{t.apps}
                  </div>
                </td>
                <td className="text-content-subtle">{t.uncovered.join(', ') || '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>
    </div>
  )
}

function Templates({ onNewPlan }: { onNewPlan(i: { name?: string; parameters: GameDayParameters }): void }) {
  const catalogue = useCatalogue()
  const list = useMemo(() => templatesFor(catalogue.data?.entries ?? []), [catalogue.data])
  const [picked, setPicked] = useState<string | null>(null)
  const [ctx, setCtx] = useState<TemplateContext>({ environment: 'test', app: '' })
  const [error, setError] = useState<string | null>(null)
  const t = list.find((x) => x.template.id === picked)
  const create = () => {
    try {
      const parameters = planFromTemplate(picked!, ctx, catalogue.data?.entries ?? [])
      onNewPlan({ name: `${picked}-${ctx.app}`, parameters })
      setError(null)
    } catch (e) {
      setError((e as Error).message)
    }
  }
  return (
    <div className="grid gap-3 lg:grid-cols-[1fr_20rem]">
      <ul className="grid gap-2 sm:grid-cols-2">
        {list.map(({ template, available, reason }) => (
          <li key={template.id}>
            <button type="button" disabled={!available} onClick={() => setPicked(template.id)} className={cn('h-full w-full rounded-xl border p-3 text-left', picked === template.id ? 'border-edge-strong ring-2 ring-brand-500/40' : 'border-edge-default', available ? 'bg-surface-raised hover:border-edge-strong' : 'cursor-not-allowed bg-surface-sunken opacity-70')}>
              <div className="text-[13px] font-semibold text-content">{template.title}</div>
              <p className="mt-0.5 text-[12px] text-content-muted">{template.description}</p>
              {!available ? <p className="mt-1 text-[11px] text-amber-700">{reason}</p> : null}
            </button>
          </li>
        ))}
      </ul>
      <Section title={t ? t.template.title : 'Pick a template'}>
        {t
          ? (
            <div className="space-y-2">
              <Field label="Application" required><Input value={ctx.app} onChange={(e) => setCtx({ ...ctx, app: e.target.value.toLowerCase() })} /></Field>
              <Field label="Environment"><Select value={ctx.environment} onChange={(e) => setCtx({ ...ctx, environment: e.target.value as GameDayEnvironment })} options={ENVIRONMENTS.map((e) => ({ value: e, label: e }))} /></Field>
              {t.template.needs.includes('database') ? <Field label="Database" required><Input value={ctx.database ?? ''} onChange={(e) => setCtx({ ...ctx, database: e.target.value || undefined })} /></Field> : null}
              {t.template.needs.includes('batchJob') ? <Field label="Batch job" required><Input value={ctx.batchJob ?? ''} onChange={(e) => setCtx({ ...ctx, batchJob: e.target.value || undefined })} /></Field> : null}
              {t.template.needs.includes('incident') ? <Field label="The incident"><Input value={ctx.incident ?? ''} onChange={(e) => setCtx({ ...ctx, incident: e.target.value || undefined })} /></Field> : null}
              {error ? <p className="text-[12px] text-rose-600">{error}</p> : null}
              <Button variant="primary" disabled={!ctx.app} onClick={create}>Open in the designer</Button>
            </div>
          )
          : <p className="text-[12px] text-content-subtle">A template fills a plan; nothing is saved until you save it in the designer.</p>}
      </Section>
    </div>
  )
}

const DRAFT_PROMPT = (incident: string) =>
  `Draft a GameDay (apiVersion platform.adhar.io/v1alpha1, kind GameDay) that re-creates this incident to prove its fix holds. ` +
  `Use spec.parameters with: objective, type validate-past-outage, environment (dev|test|prod), mode attended, steadyState.slis, abortWhen, and stages with faults {scenario, app, mode, duration}. ` +
  `Reply with the YAML only. Do not schedule it.\n\nIncident:\n${incident}`

/**
 * An assistant drafts, a person reviews. The assistant is asked through the
 * console's AI overlay; its answer is pasted here, reviewed by `reviewDraft`
 * (attended, unscheduled, labelled) and opened in the designer — saving is the
 * person's act, and running is a separate one.
 */
function Draft({ namespaces, taken, onNewPlan }: { namespaces: readonly string[]; taken: readonly string[]; onNewPlan(i: { name?: string; parameters: GameDayParameters; labels?: Record<string, string>; annotations?: Record<string, string> }): void }) {
  const ai = useAi()
  const catalogue = useCatalogue()
  const [incident, setIncident] = useState('')
  const [text, setText] = useState('')
  const [namespace, setNamespace] = useState(namespaces[0] ?? '')
  const review: DraftReview | null = useMemo(
    () => (text.trim() ? reviewDraft(text, { namespace, taken, validation: { scenarios: new Set((catalogue.data?.entries ?? []).map((e) => e.id)) } }) : null),
    [text, namespace, taken, catalogue.data],
  )
  return (
    <div className="grid gap-3 lg:grid-cols-2">
      <Section title="1. Ask Adhar AI">
        <Textarea rows={6} value={incident} onChange={(e) => setIncident(e.target.value)} placeholder="Paste the incident or postmortem summary" />
        <Button className="mt-2" size="sm" disabled={!incident.trim() || !ai.configured} onClick={() => ai.ask({ prompt: DRAFT_PROMPT(incident), title: 'Draft a game day' })}>Ask Adhar AI to draft</Button>
        {!ai.configured ? <p className="mt-1 text-[11px] text-content-subtle">The assistant is not configured; write or paste a draft instead.</p> : null}
      </Section>
      <Section title="2. Paste the draft and review it">
        <Field label="Save in"><Select value={namespace} onChange={(e) => setNamespace(e.target.value)} options={namespaces.map((n) => ({ value: n, label: n }))} /></Field>
        <Textarea className="mt-2 font-mono text-[11.5px]" rows={10} value={text} onChange={(e) => setText(e.target.value)} placeholder="GameDay YAML or JSON" />
        {review && !review.ok ? <p className="mt-2 text-[12px] text-rose-600">{review.error}</p> : null}
        {review?.ok
          ? (
            <div className="mt-2 space-y-1 text-[12px]">
              {review.changes.map((c, i) => <p key={i} className="text-amber-700">• {c}</p>)}
              {review.issues.map((i, n) => <Badge key={n} tone={i.level === 'block' ? 'rose' : 'amber'} className="mr-1">{i.message}</Badge>)}
              <div>
                <Button size="sm" variant="primary" onClick={() => onNewPlan({ name: review.xr!.metadata.name, parameters: review.xr!.spec.parameters, labels: review.xr!.metadata.labels, annotations: review.xr!.metadata.annotations })}>
                  Review in the designer
                </Button>
              </div>
              <p className="text-[11px] text-content-subtle">The draft is attended and unscheduled whatever it said; it runs only when a person presses Run.</p>
            </div>
          )
          : null}
      </Section>
    </div>
  )
}
