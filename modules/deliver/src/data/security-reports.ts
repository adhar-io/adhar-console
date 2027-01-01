import { useCallback, useMemo } from 'react'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import type { k8s } from '@adhar/api-clients'
import { useTeamProjects } from '@adhar/shell-ui'
import { useWatchSignal } from './live.ts'
import { k8sClient, useProjectXRs } from './delivery.ts'
import type { TrivyReportObj } from './security-findings.ts'
import { projectNamesInScope, reportOfTeam } from './team-deliver.ts'

/**
 * trivy-operator's runtime reports, cluster-wide, through the console's
 * Kubernetes gateway with the user's own RBAC. "Not installed" (the CRD is not
 * served) and "not allowed" are states the pages explain — never an empty
 * list that reads as "no vulnerabilities".
 */

const GROUP = 'aquasecurity.github.io'
const gvr = (resource: string): k8s.GVR => ({ group: GROUP, version: 'v1alpha1', resource, namespaced: true })

export type ReportState = 'ok' | 'absent' | 'forbidden' | 'error'

export interface ReportList {
  state: ReportState
  items: TrivyReportObj[]
  detail?: string
}

const statusOf = (e: unknown) => (e as { status?: number } | null)?.status

/**
 * Reports of the selected team's namespaces only; every one with no team
 * (team-deliver.ts). A `select`, so the cluster-wide cache is shared.
 */
function useTeamReportSelect() {
  const team = useTeamProjects()
  return useCallback(
    (r: ReportList): ReportList => (team.filtering ? { ...r, items: r.items.filter((x) => reportOfTeam(team, x)) } : r),
    // Keyed on content: useTeamProjects returns fresh sets every render.
    [team.key],
  )
}

async function listReports(resource: 'vulnerabilityreports' | 'sbomreports'): Promise<ReportList> {
  try {
    const items = await k8sClient.listGeneric(undefined, gvr(resource))
    return { state: 'ok', items: items as unknown as TrivyReportObj[] }
  } catch (e) {
    const s = statusOf(e)
    if (s === 404) return { state: 'absent', items: [] }
    if (s === 403) return { state: 'forbidden', items: [] }
    return { state: 'error', items: [], detail: e instanceof Error ? e.message : String(e) }
  }
}

export function useVulnerabilityReports() {
  return useQuery({
    queryKey: ['security', 'trivy', 'vulnerabilityreports'],
    queryFn: () => listReports('vulnerabilityreports'),
    select: useTeamReportSelect(),
    // Same cluster-wide watch as `useScans` (one upstream watch); a scan wave
    // is throttled to one re-list per 30s.
    refetchInterval: useWatchSignal(
      { group: GROUP, version: 'v1alpha1', resource: 'vulnerabilityreports' },
      [['security', 'trivy', 'vulnerabilityreports']],
      { throttleMs: 30_000 },
    ),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  })
}

export function useSbomReports(enabled = true) {
  return useQuery({
    queryKey: ['security', 'trivy', 'sbomreports'],
    queryFn: () => listReports('sbomreports'),
    select: useTeamReportSelect(),
    // SBOMs change only when an image is rescanned; read once per visit.
    placeholderData: keepPreviousData,
    staleTime: 10 * 60_000,
    enabled,
  })
}

/**
 * Project names (Project XRs): the organisation's, and only the team's while a
 * team is selected (team-deliver.ts) — the policy editor's picker and where
 * findings are attributed.
 */
export function useProjectNames(): { names: string[]; loading: boolean } {
  const xrs = useProjectXRs()
  const team = useTeamProjects()
  const names = useMemo(
    () => projectNamesInScope(team, team.orgProjectNames, (xrs.data ?? []).map((p) => p.metadata.name)).sort(),
    // Keyed on content: useTeamProjects returns fresh sets every render.
    [xrs.data, team.key, team.orgProjectNames ? [...team.orgProjectNames].sort().join(',') : null],
  )
  return { names, loading: xrs.isLoading }
}
