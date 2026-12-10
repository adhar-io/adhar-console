import { useQuery } from '@tanstack/react-query'
import { kube } from '@adhar/api-clients/k8s'
import { Select } from '@adhar/shell-ui'
import { useWorkflowCluster } from '../data/hooks.ts'
import { GAMEDAY_GVR, type GameDayXR, pickablePlans, planHref } from '../../gamedays/data/plan.ts'

/**
 * The `gameday-picker` control (design 0026 §8.8): a "Chaos experiment" step
 * runs a GameDay PLAN, never a raw fault, so the step's `plan` argument is
 * chosen from the plans in the workflow's own namespace that the composition
 * has rendered and nothing blocks (`pickablePlans`). A value already in the
 * document that is not among them is kept and shown as such — the canvas
 * never rewrites what it cannot offer. Read as the user.
 */
export function GameDayPicker({ namespace, value, label, disabled, onCommit }: {
  namespace: string
  value: string
  label: string
  disabled?: boolean
  onCommit(raw: string): void
}) {
  const { cluster, key } = useWorkflowCluster()
  const q = useQuery({
    queryKey: ['gamedays', 'pickable', key, namespace],
    queryFn: async () => pickablePlans((await kube.list<GameDayXR>(GAMEDAY_GVR, { namespace, cluster })).items ?? []),
    staleTime: 30_000,
    retry: 1,
  })
  const names = (q.data ?? []).map((p) => p.metadata.name)
  const options = [
    { value: '', label: q.isLoading ? 'Loading plans…' : names.length ? 'Choose a plan' : `No ready plan in ${namespace}` },
    ...names.map((n) => ({ value: n, label: n })),
    ...(value && !names.includes(value) ? [{ value, label: `${value} (not ready here)` }] : []),
  ]
  return (
    <div className="space-y-1">
      <Select aria-label={label} disabled={disabled} value={value} onChange={(e) => onCommit(e.currentTarget.value)} options={options} />
      {q.isError ? <p className="text-[11px] text-content-subtle">Could not list game-day plans in {namespace}.</p> : null}
      {value ? (
        <a className="text-[11px] text-brand-600 hover:underline" href={planHref(namespace, value)} target="_blank" rel="noreferrer">Open plan</a>
      ) : null}
    </div>
  )
}
