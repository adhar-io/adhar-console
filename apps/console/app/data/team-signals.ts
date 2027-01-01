import { useMemo } from 'react'
import type { UseQueryResult } from '@tanstack/react-query'
import type { Generic } from '@adhar/api-clients/k8s'
import {
  type GiteaFlow,
  useDeliverApplications,
  useDevelopPRs,
  useDevelopRepos,
  useDiscoverAlerts,
  useGiteaFlow,
  useTrivyReports,
} from './cross-module-signals.ts'
import { useBudget, useDoraApps, useEventListeners, usePipelineRuns } from './platform-signals.ts'
import { useDoraOps } from './dora-ops.ts'
import { type TeamFilter, useTeamFilter } from './team-filter.ts'

/**
 * The Overview's data hooks narrowed to the selected team (the predicates and
 * why are in `team-filter.ts`). Each returns the query it wraps with `data`
 * narrowed, so a widget swaps one hook for the other and keeps its loading and
 * error handling. With no team selected each returns its source unchanged.
 */

type Item<Q extends { data?: readonly unknown[] }> = NonNullable<Q['data']>[number]

function useNarrowed<Q extends { data?: readonly unknown[] }>(q: Q, keep: (item: Item<Q>) => boolean, f: TeamFilter): Q {
  const data = useMemo(() => (f.filtering && q.data ? (q.data as Item<Q>[]).filter(keep) : q.data), [q.data, f])
  return f.filtering ? { ...q, data } : q
}

export function useTeamDeliverApplications() {
  const f = useTeamFilter()
  return useNarrowed(useDeliverApplications(), f.app, f)
}

export function useTeamDoraApps() {
  const f = useTeamFilter()
  return useNarrowed(useDoraApps(), f.app, f)
}

/** DORA's incidents, by the namespace the alert named (a cluster alert is nobody's). */
export function useTeamDoraOps() {
  const f = useTeamFilter()
  const ops = useDoraOps()
  const incidents = useMemo(() => (f.filtering ? ops.incidents.filter((i) => f.namespace(i.namespace)) : ops.incidents), [ops.incidents, f])
  return f.filtering ? { ...ops, incidents } : ops
}

export function useTeamTrivyReports() {
  const f = useTeamFilter()
  return useNarrowed(useTrivyReports(), (r) => f.namespace(r.namespace), f)
}

export function useTeamDiscoverAlerts() {
  const f = useTeamFilter()
  return useNarrowed(useDiscoverAlerts(), (a) => f.labels(a.labels), f)
}

export function useTeamPipelineRuns() {
  const f = useTeamFilter()
  const q = usePipelineRuns()
  return useNarrowed(
    q as { data?: Generic[] } & typeof q,
    (r: Generic) => f.run({ labels: r.metadata.labels ?? null, namespace: r.metadata.namespace ?? null }),
    f,
  )
}

/**
 * EventListeners the team's runs came through, or that live in its namespaces:
 * app-ci's one listener serves every organisation, so a listener alone says
 * nothing about a team.
 */
export function useTeamEventListeners(runs: Generic[] | undefined) {
  const f = useTeamFilter()
  const q = useEventListeners()
  const fired = useMemo(() => new Set((runs ?? []).map((r) => r.metadata.labels?.['triggers.tekton.dev/eventlistener']).filter(Boolean)), [runs])
  return useNarrowed(q as { data?: Generic[] } & typeof q, (el: Generic) => fired.has(el.metadata.name) || f.namespace(el.metadata.namespace), f)
}

/** Spend by namespace, the team's namespaces only (shares stay of the whole cluster, as the budget is). */
export function useTeamBudget() {
  const f = useTeamFilter()
  const q = useBudget()
  const data = useMemo(
    () => (f.filtering && q.data ? { ...q.data, namespaces: q.data.namespaces.filter((n) => f.namespace(n.namespace)) } : q.data),
    [q.data, f],
  )
  return f.filtering ? { ...q, data } : q
}

export function useTeamDevelopRepos() {
  const f = useTeamFilter()
  return useNarrowed(useDevelopRepos(), (r) => f.repo(r.name), f)
}

export function useTeamDevelopPRs() {
  const f = useTeamFilter()
  return useNarrowed(useDevelopPRs(), (p) => f.repo(p.repo), f)
}

/**
 * The Gitea flow over the team's repositories. What the flow counts across
 * every repository and cannot split (PRs closed unmerged, repositories read)
 * is null under a team: an organisation-wide count beside team activity would
 * make a merge rate of two different populations.
 */
export type TeamGiteaFlow = Omit<GiteaFlow, 'closedUnmerged' | 'repos'> & { closedUnmerged: number | null; repos: number | null }

export function teamGiteaFlow(flow: GiteaFlow, keep: (repo: string) => boolean): TeamGiteaFlow {
  return {
    ...flow,
    merged: flow.merged.filter((p) => keep(p.repo)),
    commits: flow.commits.filter((c) => keep(c.repo)),
    closedUnmerged: null,
    repos: null,
  }
}

export function useTeamGiteaFlow(days = 30): UseQueryResult<TeamGiteaFlow> {
  const f = useTeamFilter()
  const q = useGiteaFlow(days)
  const data = useMemo(() => (f.filtering && q.data ? teamGiteaFlow(q.data, f.repo) : q.data), [q.data, f])
  return { ...q, data } as UseQueryResult<TeamGiteaFlow>
}
