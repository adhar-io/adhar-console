import { useEffect, useMemo, useRef, useState } from 'react'
import { kube } from '@adhar/api-clients/k8s'
import { Button, Checkbox, Field, Input, Modal, Select, useOptionalUser, useToast } from '@adhar/shell-ui'
import { type CatalogueEntry, familyLabel, titleOf } from '../data/catalogue.ts'
import { applyPlan, startPlan, useCatalogue, useInvalidateGameDays } from '../data/hooks.ts'
import { blocks, ENVIRONMENTS, FAULT_MODES, type FaultMode, GAMEDAY_GVR, type GameDayEnvironment, type GameDayXR, NAME_RE, quickPlan, uniqueName, validatePlan } from '../data/plan.ts'
import { useWorkflowCluster } from '../../workflows/data/hooks.ts'

/**
 * "Quick game day": one app, a few scenarios, one stage — saved as a GameDay
 * XR like any plan, so it runs through the same composition, guard, safety
 * lever and report as a staged one. buildGameDay (the MVP Workflow builder)
 * is no longer used for runs.
 */
export function QuickGameDayDialog({ namespaces, initialScenarios = [], taken = [], onClose, onStarted }: {
  /** Project namespaces the person may save plans in. */
  namespaces: readonly string[]
  initialScenarios?: string[]
  /** Plan names already used (in any namespace shown). */
  taken?: readonly string[]
  onClose(): void
  onStarted(o: { namespace: string; run: string; plan: string }): void
}) {
  const catalogue = useCatalogue()
  const entries = catalogue.data?.entries ?? []
  const user = useOptionalUser()
  const toast = useToast()
  const invalidate = useInvalidateGameDays()
  const { cluster } = useWorkflowCluster()
  const [namespace, setNamespace] = useState(namespaces[0] ?? '')
  const [environment, setEnvironment] = useState<GameDayEnvironment>('test')
  const [app, setApp] = useState('')
  const [scenarios, setScenarios] = useState<string[]>(initialScenarios)
  const [mode, setMode] = useState<FaultMode>('one')
  const [percent, setPercent] = useState('50')
  const [duration, setDuration] = useState('60s')
  const [dryRun, setDryRun] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  // Closing the dialog while it waits is a cancel: the wait below must not go on to START the run.
  const gone = useRef(false)
  useEffect(() => {
    gone.current = false
    return () => {
      gone.current = true
    }
  }, [])

  const name = useMemo(() => uniqueName(`quick-${app || 'gameday'}`, taken), [app, taken])
  const hypotheses = useMemo(() => Object.fromEntries(entries.map((e) => [e.id, e.hypothesis])), [entries])
  const xr = useMemo(
    () =>
      quickPlan({
        name,
        namespace,
        environment,
        app: app.trim(),
        scenarios,
        mode,
        ...(mode === 'percent' ? { percent: Number(percent) } : {}),
        duration,
        dryRun,
        ...(user?.email || user?.name ? { owner: user.email || user.name } : {}),
      }, hypotheses),
    [name, namespace, environment, app, scenarios, mode, percent, duration, dryRun, user, hypotheses],
  )
  const issues = useMemo(() => validatePlan(xr.spec.parameters, { scenarios: new Set(entries.map((e) => e.id)) }), [xr, entries])
  const families = useMemo(() => {
    const m = new Map<string, CatalogueEntry[]>()
    for (const e of entries) if (!e.nodeLevel) m.set(e.family, [...(m.get(e.family) ?? []), e])
    return [...m.entries()]
  }, [entries])
  const toggle = (id: string) => setScenarios((s) => (s.includes(id) ? s.filter((x) => x !== id) : s.length >= 5 ? s : [...s, id]))
  const ready = namespace && NAME_RE.test(app.trim()) && scenarios.length > 0 && !blocks(issues)

  const go = async () => {
    setBusy('Saving the plan…')
    try {
      await applyPlan(xr as GameDayXR, cluster)
      setBusy('Waiting for the control plane to render it…')
      const deadline = Date.now() + 90_000
      let rendered: GameDayXR | undefined
      while (Date.now() < deadline) {
        if (gone.current) return
        const got = await kube.get<GameDayXR & { metadata: { name: string } }>(GAMEDAY_GVR, namespace, name, { cluster }).catch(() => undefined)
        const blocked = (got?.status?.validation ?? []).filter((v) => v.level === 'block')
        if (blocked.length) throw new Error(`The platform refused the plan: ${blocked.map((b) => b.message).join(' ')}`)
        if (got?.status?.template) {
          rendered = got
          break
        }
        await new Promise((r) => setTimeout(r, 2_000))
      }
      if (!rendered) throw new Error('The plan is saved but the control plane has not rendered it yet. Open it from Plans and press Run when it is ready.')
      if (gone.current) return
      setBusy('Starting…')
      const started = await startPlan(namespace, name, dryRun)
      invalidate()
      toast.success(`${name} started`)
      onStarted({ namespace, run: started.run.name, plan: name })
    } catch (e) {
      toast.error((e as Error).message)
      invalidate()
    } finally {
      setBusy(null)
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      width="lg"
      branded
      title="Quick game day"
      description="One app, up to five faults injected together, one hypothesis each. Saved as a plan, so the guard, the safety lever and the report all apply."
      footer={
        <>
          <span className="mr-auto text-[11.5px] text-content-subtle">{busy ?? (issues.find((i) => i.level === 'block')?.message ?? '')}</span>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!ready || !!busy} onClick={() => void go()}>{dryRun ? 'Rehearse' : 'Run'}</Button>
        </>
      }
    >
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Project namespace" required>
          <Select value={namespace} onChange={(e) => setNamespace(e.target.value)} options={namespaces.map((n) => ({ value: n, label: n }))} />
        </Field>
        <Field label="Environment" required>
          <Select value={environment} onChange={(e) => setEnvironment(e.target.value as GameDayEnvironment)} options={ENVIRONMENTS.map((e) => ({ value: e, label: e }))} />
        </Field>
        <Field label="Application" required hint="adhar.io/application">
          <Input value={app} onChange={(e) => setApp(e.target.value.toLowerCase())} placeholder="checkout" />
        </Field>
        <Field label="Target">
          <Select value={mode} onChange={(e) => setMode(e.target.value as FaultMode)} options={FAULT_MODES.map((m) => ({ value: m, label: m === 'one' ? 'one pod' : m === 'all' ? 'every pod' : 'a percentage' }))} />
        </Field>
        {mode === 'percent'
          ? (
            <Field label="Percent">
              <Input type="number" min={1} max={100} value={percent} onChange={(e) => setPercent(e.target.value)} />
            </Field>
          )
          : <div />}
        <Field label="Each fault runs" hint="at most 10m">
          <Input value={duration} onChange={(e) => setDuration(e.target.value)} />
        </Field>
      </div>
      <div className="mt-4 space-y-3">
        {catalogue.isLoading ? <p className="text-[12px] text-content-subtle">Loading the scenario catalogue…</p> : null}
        {families.map(([family, list]) => (
          <div key={family}>
            <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-content-subtle">{familyLabel(family)}</div>
            <div className="flex flex-wrap gap-1.5">
              {list.map((e) => (
                <button
                  key={e.id}
                  type="button"
                  title={e.hypothesis}
                  aria-pressed={scenarios.includes(e.id)}
                  onClick={() => toggle(e.id)}
                  className={scenarios.includes(e.id)
                    ? 'rounded-full border border-transparent bg-brand-500/10 px-2.5 py-1 text-[12px] font-medium text-brand-700 dark:text-brand-200'
                    : 'rounded-full border border-edge-default px-2.5 py-1 text-[12px] text-content-muted hover:border-edge-strong'}
                >
                  {titleOf(e, e.id)}
                </button>
              ))}
            </div>
          </div>
        ))}
        <Checkbox label="Rehearsal (dry run)" description="Every step runs except the injection: checks the plan, the probes and the people." checked={dryRun} onChange={(e) => setDryRun(e.target.checked)} />
        {issues.filter((i) => i.level !== 'block').map((i, n) => <p key={n} className="text-[11.5px] text-amber-700 dark:text-amber-300">{i.message}</p>)}
        <p className="text-[11px] text-content-subtle">Saved as GameDay <code>{namespace}/{name}</code>. Production needs a staged plan with a checkpoint before every stage and an approval.</p>
      </div>
    </Modal>
  )
}

