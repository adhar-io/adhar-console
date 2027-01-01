import { useEffect, useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Badge, Button, Field, Input, Modal, Select, useToast } from '@adhar/shell-ui'
import { cn } from '@adhar/utils'
import {
  type AppKind,
  appKindOfPods,
  CHAOS_FAULTS,
  type ChaosFault,
  FAMILY_LABEL,
  faultById,
  type FaultFamily,
  modeLabel,
  needsNamedNode,
  type TargetMode,
} from '../data/chaos-kinds.ts'
import { createChaosEngine, PLATFORM_PROMETHEUS, PROM_CRITERIA, type PromCriteria, type SteadyStateProbe, useChaosCluster, useChaosNodes, useTargetNamespaces } from '../data/chaos.ts'
import { useTargetPods } from '../data/chaos-live-hooks.ts'
import { rerunName } from '../data/chaos-live.ts'
import { fieldErrors, type Guard, isProtectedNamespace, LABEL_SELECTOR, launchAllowed, MAX_FAULT_SECONDS, reviewLaunch, splitNames } from '../data/chaos-safety.ts'
import { useSafety } from '../gamedays/data/hooks.ts'
import { activeBlackout } from '../gamedays/data/catalogue.ts'

/**
 * New experiment — a three-step guided flow with the blast radius on screen
 * the whole way:
 *
 *   1. Fault    — what to break, from the faults installed on this cluster,
 *                 each with what it does and how much of an outage it is.
 *   2. Target   — where, how much of it, for how long, and the steady-state
 *                 probe that turns "I broke it" into a verdict.
 *   3. Review   — the run in one sentence, every safety rail that applies
 *                 (blocked / type the name to confirm / said out loud), then
 *                 Launch. The run's live canvas opens as soon as it is created.
 */

const MODES: TargetMode[] = ['one', 'percent', 'all']
const APP_KINDS: AppKind[] = ['deployment', 'statefulset', 'daemonset', 'rollout']
const KIND_TEXT: Record<AppKind, string> = { deployment: 'a Deployment', statefulset: 'a StatefulSet', daemonset: 'a DaemonSet', rollout: 'an Argo Rollout' }
type Step = 'fault' | 'target' | 'review'
const STEPS: Array<[Step, string]> = [['fault', 'Fault'], ['target', 'Target'], ['review', 'Review & launch']]

export const BLAST_TONE: Record<ChaosFault['blast'], 'emerald' | 'amber' | 'rose'> = { low: 'emerald', medium: 'amber', high: 'rose' }

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')

export function LaunchWizard({ installed, unavailable = [], initialFault, taken = [], onClose, onLaunched }: {
  installed: ChaosFault[]
  /** Installed faults this cluster cannot run, with why — listed, never offered. */
  unavailable?: Array<{ fault: ChaosFault; reason: string }>
  initialFault?: string
  /** Engine names that exist already. */
  taken?: string[]
  onClose(): void
  /** The created engine's name — the caller opens its live canvas. */
  onLaunched(name: string): void
}) {
  const toast = useToast()
  const qc = useQueryClient()
  const { cluster } = useChaosCluster()
  const namespaces = useTargetNamespaces()
  const nodes = useChaosNodes()
  const safety = useSafety()
  const startFault = installed.find((f) => f.id === initialFault)?.id ?? installed[0]?.id ?? 'pod-delete'
  const [step, setStep] = useState<Step>(initialFault && installed.some((f) => f.id === initialFault) ? 'target' : 'fault')
  const [family, setFamily] = useState<FaultFamily | 'all'>('all')
  const [faultId, setFaultId] = useState<string>(startFault)
  const fault = faultById(faultId)
  const [name, setName] = useState('')
  const [nameTouched, setNameTouched] = useState(false)
  const [targetNs, setTargetNs] = useState('')
  const [label, setLabel] = useState('')
  const [appKindPicked, setAppKind] = useState<AppKind | undefined>(undefined)
  const [node, setNode] = useState('')
  const [mode, setMode] = useState<TargetMode>('one')
  const [percent, setPercent] = useState('50')
  const [env, setEnv] = useState<Record<string, string>>({})
  const [probeUrl, setProbeUrl] = useState('')
  const [probeCode, setProbeCode] = useState('200')
  const [probeKind, setProbeKind] = useState<'http' | 'prom'>('http')
  const [promEndpoint, setPromEndpoint] = useState(PLATFORM_PROMETHEUS)
  const [promQuery, setPromQuery] = useState('')
  const [promCriteria, setPromCriteria] = useState<PromCriteria>('<=')
  const [promValue, setPromValue] = useState('')
  const [podsText, setPodsText] = useState('')
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)

  const pickFault = (id: string) => {
    setFaultId(id)
    setEnv({})
  }
  // What the label actually selects, read (debounced) while it is typed: the
  // count is the real blast radius, and the pods' owner is the `appkind`
  // Litmus needs — it matches targets by label AND owner kind, so an Argo
  // Rollout's pods are never found under the old default of `deployment`.
  const [probeSel, setProbeSel] = useState({ ns: '', label: '' })
  useEffect(() => {
    const t = setTimeout(() => setProbeSel({ ns: targetNs, label: label.trim() }), 400)
    return () => clearTimeout(t)
  }, [targetNs, label])
  const selectorOk = probeSel.label === '' || LABEL_SELECTOR.test(probeSel.label)
  const matched = useTargetPods({
    namespace: probeSel.ns || undefined,
    selector: probeSel.label || undefined,
    live: false,
    enabled: !fault?.node && !!probeSel.ns && selectorOk && !isProtectedNamespace(probeSel.ns),
  })
  const detectedKind = matched.data ? appKindOfPods(matched.data.raw) : undefined
  const appKind: AppKind = appKindPicked ?? detectedKind ?? 'deployment'
  const knob = (key: string, fallback: string) => env[key] ?? fallback
  const durationDefault = fault?.knobs.find((k) => k.env === 'TOTAL_CHAOS_DURATION')?.value ?? '60'
  const duration = knob('TOTAL_CHAOS_DURATION', durationDefault)
  // Suggested from the target, and never one that is taken: the default
  // opened the review on "A run named … already exists" for any second run.
  const base = slug(`${label.split('=')[1] || targetNs || 'chaos'}-${faultId}`).slice(0, 60).replace(/-+$/, '')
  const suggested = taken.includes(base) ? rerunName(base, taken) : base
  const runName = nameTouched ? name : suggested
  const nsLabels = namespaces.data?.find((n) => n.name === targetNs)?.labels
  const pods = fault?.node ? [] : splitNames(podsText)
  const nodeName = node.trim()
  const nodeInfo = nodes.data?.find((n) => n.name === nodeName)
  const hasProbe = probeKind === 'prom' ? !!promQuery.trim() : !!probeUrl.trim()
  const settings = safety.data
  const blackout = settings ? activeBlackout(settings, Date.now()) : undefined

  const guards = useMemo(() => reviewLaunch({
    name: runName,
    namespace: fault?.node ? undefined : targetNs || undefined,
    namespaceLabels: nsLabels,
    label,
    mode,
    percent,
    blast: fault?.blast ?? 'low',
    seconds: Number(duration),
    hasProbe,
    node: !!fault?.node,
    taken,
    pods,
    nodeName,
    nodeRequired: !!fault && needsNamedNode(fault),
    nodeControlPlane: !!nodeInfo?.controlPlane,
    ...(settings ? { lever: { engaged: settings.lever === 'engaged', reason: settings.reason } } : {}),
    ...(blackout ? { blackout: { to: blackout.to, reason: blackout.reason } } : {}),
    // pods is derived from podsText; listing the text keeps the memo stable.
  }), [runName, fault, targetNs, nsLabels, label, mode, percent, duration, hasProbe, taken, podsText, nodeName, nodeInfo, settings, blackout])
  const blocked = guards.filter((g) => g.level === 'block')
  const needsConfirm = guards.some((g) => g.level === 'confirm')
  const allowed = launchAllowed(guards, confirm, runName)

  const blastSentence = fault?.node
    ? `${fault.label} on ${nodeName ? `node ${nodeName}` : 'a node the runner picks'} for ${duration}s`
    : targetNs && pods.length
    ? `${fault?.label ?? faultId} on pod${pods.length === 1 ? '' : 's'} ${pods.join(', ')} in ${targetNs} for ${duration}s`
    : targetNs
    ? `${fault?.label ?? faultId} on ${modeLabel(mode, percent)} in ${targetNs}${label.trim() ? ` matching ${label.trim()}` : ' (any pod)'}${matched.data && probeSel.ns === targetNs && probeSel.label === label.trim() ? ` — ${matched.data.total} pod${matched.data.total === 1 ? '' : 's'} match now` : ''} for ${duration}s`
    : 'Choose a target namespace.'

  const launch = async () => {
    setBusy(true)
    try {
      const code = Number(probeCode)
      const steadyState: SteadyStateProbe | undefined = probeKind === 'prom'
        ? (promQuery.trim() ? { kind: 'prom', endpoint: promEndpoint.trim(), query: promQuery.trim(), criteria: promCriteria, value: promValue.trim(), intervalSeconds: 5 } : undefined)
        : (probeUrl.trim() ? { url: probeUrl.trim(), statusCode: code, intervalSeconds: 5 } : undefined)
      const created = await createChaosEngine({
        fault: faultId,
        name: runName,
        targetNamespace: targetNs,
        label: label.trim() || undefined,
        appKind,
        mode,
        percent: mode === 'percent' ? percent : undefined,
        node: fault?.node ? nodeName || undefined : undefined,
        ...(pods.length ? { pods } : {}),
        env,
        ...(steadyState ? { steadyState } : {}),
      }, cluster)
      toast.success(`${created.metadata.name} launched — Litmus is selecting targets`)
      void qc.invalidateQueries({ queryKey: ['chaos'] })
      onLaunched(created.metadata.name)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  // Said under each field as it is typed, and Next waits for them: the review
  // step should be where the run is confirmed, not where a typo is found.
  const errors = fieldErrors({
    seconds: duration,
    mode: fault?.node ? undefined : mode,
    percent,
    label: fault?.node ? undefined : label,
    ...(probeKind === 'http' ? { probeUrl, probeCode } : promQuery.trim() || promValue.trim() ? { promEndpoint, promQuery, promValue } : {}),
    ...(fault?.node ? {} : { pods: podsText }),
  })
  const targetValid = Object.keys(errors).length === 0
  const targetReady = !!(fault?.node || (targetNs && !isProtectedNamespace(targetNs))) && targetValid
  // Only a fault this cluster has a definition for can be launched.
  const faultReady = !!fault && installed.some((f) => f.id === faultId)
  const families = [...new Set(installed.map((f) => f.family))]
  const list = installed.filter((f) => family === 'all' || f.family === family)
  const idx = STEPS.findIndex(([s]) => s === step)

  return (
    <Modal
      open
      onClose={onClose}
      branded
      width="xl"
      title="New chaos experiment"
      description="Break something on purpose, with a way back."
      footer={
        <>
          <Button variant="ghost" onClick={idx === 0 ? onClose : () => setStep(STEPS[idx - 1][0])}>{idx === 0 ? 'Cancel' : 'Back'}</Button>
          {step === 'review' ? (
            <Button variant="danger" disabled={!allowed || !faultReady || !targetReady || busy} onClick={() => void launch()}>{busy ? 'Launching…' : 'Launch experiment'}</Button>
          ) : (
            <Button variant="primary" disabled={step === 'fault' ? !faultReady : !targetReady} title={step === 'target' && !targetReady ? (targetValid ? 'Choose a target namespace' : 'Fix the fields marked above') : undefined} onClick={() => setStep(STEPS[idx + 1][0])}>Next</Button>
          )}
        </>
      }
    >
      <ol className="mb-4 flex items-center gap-2 text-[11px]">
        {STEPS.map(([s, l], i) => (
          <li key={s} className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              disabled={i > idx && !(i === 2 && faultReady && targetReady) && !(i === 1 && faultReady)}
              onClick={() => setStep(s)}
              className={cn('flex min-h-8 items-center gap-1.5 rounded-full px-2.5 font-medium disabled:cursor-not-allowed', i === idx ? 'bg-brand-600 text-white' : i < idx ? 'text-brand-700 dark:text-brand-300' : 'text-content-subtle')}
            >
              <span className={cn('flex size-4 items-center justify-center rounded-full text-[10px]', i === idx ? 'bg-white/20' : 'bg-surface-sunken')}>{i < idx ? '✓' : i + 1}</span>
              <span className="truncate">{l}</span>
            </button>
            {i < STEPS.length - 1 ? <span className="h-px w-4 bg-edge-default sm:w-8" /> : null}
          </li>
        ))}
      </ol>

      {step === 'fault' ? (
        <div className="space-y-3">
          {installed.length === 0 ? (
            <div className="rounded-lg bg-amber-50 px-3 py-2 text-[12px] text-amber-800 dark:bg-amber-500/10 dark:text-amber-200">
              No fault definitions (ChaosExperiments) are installed in the chaos namespace, so nothing can run yet. The litmus package installs them.
            </div>
          ) : null}
          <div className="flex flex-wrap gap-1">
            {(['all', ...families] as Array<FaultFamily | 'all'>).map((f) => (
              <button key={f} type="button" aria-pressed={family === f} onClick={() => setFamily(f)} className={cn('min-h-8 rounded-full px-3 text-[11px] font-medium', family === f ? 'bg-brand-600 text-white' : 'bg-surface-sunken text-content-muted hover:text-content')}>
                {f === 'all' ? 'All faults' : FAMILY_LABEL[f]}
              </button>
            ))}
          </div>
          <div className="grid max-h-[46vh] grid-cols-1 gap-2 overflow-y-auto pr-1 sm:grid-cols-2">
            {list.map((f) => (
              <button
                key={f.id}
                type="button"
                aria-pressed={f.id === faultId}
                onClick={() => pickFault(f.id)}
                className={cn('rounded-lg border px-3 py-2 text-left transition-colors', f.id === faultId ? 'border-transparent bg-brand-50/70 dark:bg-brand-500/10' : 'border-edge-default hover:bg-surface-sunken')}
              >
                <div className="flex items-center gap-2">
                  <span className="text-[12.5px] font-semibold text-content">{f.label}</span>
                  <span className="text-[10px] text-content-subtle">{FAMILY_LABEL[f.family]}</span>
                  <Badge tone={BLAST_TONE[f.blast]} className="ml-auto">{f.blast}</Badge>
                </div>
                <div className="mt-0.5 text-[11px] text-content-muted">{f.blurb}</div>
              </button>
            ))}
          </div>
          {unavailable.length ? (
            <details className="rounded-lg border border-edge-default px-3 py-2 text-[11.5px]">
              <summary className="cursor-pointer text-content-muted">{unavailable.length} installed fault{unavailable.length === 1 ? '' : 's'} cannot run on this cluster</summary>
              <ul className="mt-1.5 space-y-1">
                {unavailable.map(({ fault: f, reason }) => <li key={f.id}><span className="font-semibold text-content">{f.label}</span> <span className="text-content-muted">— {reason}</span></li>)}
              </ul>
            </details>
          ) : null}
          {CHAOS_FAULTS.length > installed.length + unavailable.length ? (
            <div className="text-[11px] text-content-subtle">{CHAOS_FAULTS.length - installed.length - unavailable.length} catalogued fault{CHAOS_FAULTS.length - installed.length - unavailable.length === 1 ? ' is' : 's are'} not installed on this cluster and not offered.</div>
          ) : null}
        </div>
      ) : null}

      {step === 'target' && fault ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg bg-surface-sunken px-3 py-2 text-[12px]">
            <span className="font-semibold text-content">{fault.label}</span>
            <Badge tone={BLAST_TONE[fault.blast]}>{fault.blast} blast</Badge>
            <span className="min-w-0 text-content-muted sm:truncate">{fault.blurb}</span>
          </div>
          {fault.node ? (
            <NodePicker
              value={node}
              onChange={setNode}
              nodes={nodes.data}
              required={needsNamedNode(fault)}
            />
          ) : (
            <>
              <Field label="Target namespace" hint="Where the pods being broken live. Platform namespaces cannot be targeted from here.">
                <Select
                  value={targetNs}
                  onChange={(e) => setTargetNs(e.target.value)}
                  options={[
                    { value: '', label: namespaces.isLoading ? 'Loading namespaces…' : 'Choose a namespace…' },
                    ...(namespaces.data ?? []).filter((n) => !isProtectedNamespace(n.name)).map((n) => ({ value: n.name, label: n.name })),
                  ]}
                />
              </Field>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label="App label" hint="One label, e.g. app=checkout. Strongly advised." error={errors.label}>
                  <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="app=checkout" />
                </Field>
                <Field label="App kind" hint={detectedKind && !appKindPicked ? 'Read from the matching pods.' : undefined}>
                  <Select value={appKind} onChange={(e) => setAppKind(e.target.value as AppKind)} options={APP_KINDS.map((k) => ({ value: k, label: k }))} />
                </Field>
              </div>
              <Field label="Specific pods" hint="Optional. Pod names in this namespace, comma separated — they replace the share below." error={errors.pods}>
                <Input value={podsText} onChange={(e) => setPodsText(e.target.value)} placeholder="checkout-7d9f8c-abcde" aria-invalid={!!errors.pods || undefined} />
              </Field>
              {matched.data && matched.data.raw.length && probeSel.ns === targetNs ? (
                <div className="flex flex-wrap gap-1">
                  {matched.data.raw.slice(0, 8).map((p) => p.metadata.name).filter((n) => !pods.includes(n)).map((n) => (
                    <button key={n} type="button" onClick={() => setPodsText([...pods, n].join(', '))} className="min-h-7 rounded-full bg-surface-sunken px-2.5 font-mono text-[10.5px] text-content-muted hover:text-content">+ {n}</button>
                  ))}
                </div>
              ) : null}
              {targetNs ? <TargetMatch namespace={targetNs} label={label.trim()} settled={probeSel.ns === targetNs && probeSel.label === label.trim()} selectorOk={selectorOk} pods={matched.data?.total} loading={matched.isLoading} error={matched.error as Error | null} detected={detectedKind} kind={appKind} /> : null}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label="How much of it" hint={pods.length ? 'The named pods are targeted instead.' : undefined}>
                  <Select value={mode} onChange={(e) => setMode(e.target.value as TargetMode)} options={MODES.map((m) => ({ value: m, label: modeLabel(m, percent) }))} />
                </Field>
                {mode === 'percent' ? (
                  <Field label="Percent of pods" error={errors.percent}><Input type="number" min={1} max={100} value={percent} onChange={(e) => setPercent(e.target.value)} aria-invalid={!!errors.percent || undefined} /></Field>
                ) : <div className="hidden sm:block" />}
              </div>
            </>
          )}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {fault.knobs.map((k) => (
              <Field key={k.env} label={k.label} hint={k.env === 'TOTAL_CHAOS_DURATION' ? `At most ${MAX_FAULT_SECONDS}s.` : k.hint} error={k.env === 'TOTAL_CHAOS_DURATION' ? errors.seconds : undefined}>
                <Input value={knob(k.env, k.value)} onChange={(e) => setEnv((prev) => ({ ...prev, [k.env]: e.target.value }))} aria-invalid={(k.env === 'TOTAL_CHAOS_DURATION' && !!errors.seconds) || undefined} />
              </Field>
            ))}
          </div>
          <div className="flex items-center gap-1 text-[11px]" role="group" aria-label="Steady-state probe kind">
            <span className="mr-1 font-medium text-content-muted">Steady state from</span>
            {(['http', 'prom'] as const).map((k) => (
              <button key={k} type="button" aria-pressed={probeKind === k} onClick={() => setProbeKind(k)} className={cn('min-h-7 rounded-full px-2.5 font-medium', probeKind === k ? 'bg-brand-600 text-white' : 'bg-surface-sunken text-content-muted hover:text-content')}>
                {k === 'http' ? 'HTTP check' : 'Prometheus query'}
              </button>
            ))}
          </div>
          {probeKind === 'http' ? (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_120px]">
              <Field label="Steady-state probe" hint="Polled every 5s through the fault. One failed poll fails the run — that is the hypothesis being tested." error={errors.probeUrl}>
                <Input value={probeUrl} onChange={(e) => setProbeUrl(e.target.value)} placeholder="http://checkout.payments.svc.cluster.local/health" aria-invalid={!!errors.probeUrl || undefined} />
              </Field>
              <Field label="Expect status" error={errors.probeCode}><Input inputMode="numeric" value={probeCode} onChange={(e) => setProbeCode(e.target.value)} aria-invalid={!!errors.probeCode || undefined} /></Field>
            </div>
          ) : (
            <div className="space-y-3">
              <Field label="PromQL" hint="Evaluated every 5s through the fault; it must return one number. One breach fails the run." error={errors.promQuery}>
                <Input value={promQuery} onChange={(e) => setPromQuery(e.target.value)} className="font-mono" placeholder={`sum(rate(http_requests_total{namespace="${targetNs || 'shop-test'}",code=~"5.."}[1m])) / sum(rate(http_requests_total{namespace="${targetNs || 'shop-test'}"}[1m]))`} aria-invalid={!!errors.promQuery || undefined} />
              </Field>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_90px_120px]">
                <Field label="Prometheus" error={errors.promEndpoint}><Input value={promEndpoint} onChange={(e) => setPromEndpoint(e.target.value)} aria-invalid={!!errors.promEndpoint || undefined} /></Field>
                <Field label="Must stay"><Select value={promCriteria} onChange={(e) => setPromCriteria(e.target.value as PromCriteria)} options={PROM_CRITERIA.map((c) => ({ value: c, label: c }))} /></Field>
                <Field label="Value" error={errors.promValue}><Input inputMode="decimal" value={promValue} onChange={(e) => setPromValue(e.target.value)} placeholder="0.01" aria-invalid={!!errors.promValue || undefined} /></Field>
              </div>
            </div>
          )}
        </div>
      ) : null}

      {step === 'review' && fault ? (
        <div className="space-y-3">
          <Field label="Run name" hint="Names the ChaosEngine. Lowercase letters, digits and dashes.">
            <Input value={runName} onChange={(e) => { setNameTouched(true); setName(e.target.value) }} />
          </Field>
          <div className={cn('rounded-lg border px-3 py-2.5 text-[12.5px]', needsConfirm || blocked.length ? 'border-transparent bg-rose-50 text-rose-900 dark:bg-rose-500/10 dark:text-rose-100' : 'border-edge-default bg-surface-sunken text-content')}>
            <div className="text-[10px] font-semibold uppercase tracking-wide opacity-70">Blast radius</div>
            <div className="mt-0.5 font-medium">This will: {blastSentence}.</div>
          </div>
          {safety.isError ? <p className="text-[12px] text-amber-700 dark:text-amber-400">The platform's chaos safety lever could not be read, so the console cannot tell whether chaos is paused. Check Game days before launching.</p> : null}
          {guards.length ? <ul className="space-y-1.5">{guards.map((g, i) => <GuardRow key={i} g={g} />)}</ul> : (
            <div className="text-[12px] text-emerald-700 dark:text-emerald-400">Bounded, probed and labelled — nothing to confirm.</div>
          )}
          {needsConfirm && !blocked.length ? (
            <Field label="Confirm" hint={`Type ${runName} to confirm.`}>
              <Input value={confirm} onChange={(e) => setConfirm(e.target.value)} placeholder={runName} aria-label="Type the run name to confirm" />
            </Field>
          ) : null}
        </div>
      ) : null}
    </Modal>
  )
}

/**
 * The node a node fault hits, picked from the cluster's nodes. The control
 * plane is listed but cannot be chosen (the review blocks it too); a fault
 * that must not pick its own node has no "let Litmus pick" option. Falls back
 * to typing the name when nodes cannot be listed (cluster-scoped read).
 */
function NodePicker({ value, onChange, nodes, required }: {
  value: string
  onChange(v: string): void
  nodes?: Array<{ name: string; controlPlane: boolean; ready: boolean; unschedulable: boolean }>
  required: boolean
}) {
  const hint = required
    ? 'Required: with none, Litmus picks a node itself — possibly the control plane.'
    : 'Empty lets the runner pick a node. Name one to be precise.'
  if (!nodes?.length) {
    return (
      <Field label="Node" hint={hint}>
        <Input value={value} onChange={(e) => onChange(e.target.value)} placeholder="adhar-workers-2" />
      </Field>
    )
  }
  return (
    <Field label="Node" hint={hint}>
      <Select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        options={[
          { value: '', label: required ? 'Choose a node…' : 'Let the runner pick' },
          ...nodes.map((n) => ({
            value: n.name,
            disabled: n.controlPlane,
            label: `${n.name}${n.controlPlane ? ' — control plane, not allowed' : ''}${!n.ready ? ' — NotReady' : ''}${n.unschedulable ? ' — cordoned' : ''}`,
          })),
        ]}
      />
    </Field>
  )
}

/** What the target selector matches right now — a count, the owner, or why nothing would be hit. */
function TargetMatch({ namespace, label, settled, selectorOk, pods, loading, error, detected, kind }: {
  namespace: string
  label: string
  settled: boolean
  selectorOk: boolean
  pods?: number
  loading: boolean
  error: Error | null
  detected?: AppKind
  kind: AppKind
}) {
  const where = `${namespace}${label ? ` matching ${label}` : ''}`
  // The label field says what is wrong with it.
  if (!selectorOk) return null
  if (!settled || loading) return <p className="text-[12px] text-content-subtle">Looking for pods in {where}…</p>
  if (error) return <p className="text-[12px] text-content-subtle">The pods in {namespace} could not be listed ({error.message}); the run will select its own targets.</p>
  if (pods === 0) {
    return <p className="text-[12px] text-amber-700 dark:text-amber-400">No pod in {where} right now — the experiment would find no target and end without a verdict.</p>
  }
  return (
    <p className="text-[12px] text-content-muted">
      Matches <span className="font-semibold text-content">{pods} pod{pods === 1 ? '' : 's'}</span> in {where}
      {detected ? `, owned by ${KIND_TEXT[detected]}` : ''}.
      {detected && detected !== kind ? <span className="text-amber-700 dark:text-amber-400"> Litmus looks for {KIND_TEXT[kind]}&apos;s pods, so it will not find these.</span> : null}
    </p>
  )
}

const GUARD_STYLE: Record<Guard['level'], { tone: string; label: string }> = {
  block: { tone: 'border-transparent bg-rose-50 text-rose-800 dark:bg-rose-500/10 dark:text-rose-200', label: 'Blocked' },
  confirm: { tone: 'border-transparent bg-amber-50 text-amber-900 dark:bg-amber-500/10 dark:text-amber-200', label: 'Confirm' },
  warn: { tone: 'border-edge-default bg-surface-raised text-content-muted', label: 'Note' },
}

export function GuardRow({ g }: { g: Guard }) {
  const s = GUARD_STYLE[g.level]
  return (
    <li className={cn('flex gap-2 rounded-md border px-2.5 py-1.5 text-[12px]', s.tone)}>
      <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wide opacity-80">{s.label}</span>
      <span>{g.message}</span>
    </li>
  )
}
