import { useQuery } from '@tanstack/react-query'
import { plane } from '@adhar/api-clients'
import { docStore, usePlaneWorkspace } from '@adhar/shell-ui'
import { type PlaneProjectMeta, useTeamFilter } from './team-filter.ts'

/**
 * The Overview's Define widgets for the selected team: the organisation's
 * Plane workspace holds every team's projects, and the widgets used to read
 * its first project, whoever owns it. This picks the first project the team
 * owns (by Define's rule, `ownsPlaneProject`), and with no team selected the
 * workspace's first, as before. Query keys match `useDefineSignals`, so the
 * two share Plane's answers.
 */

const planeClient = plane.PlaneClient.auto({ tool: 'plane' })
const REFRESH_MS = 60_000

export function useTeamDefineSignals() {
  const WORKSPACE = usePlaneWorkspace()
  const lens = useTeamFilter()
  const all = useQuery({
    queryKey: ['ov', 'plane', 'projects', WORKSPACE],
    queryFn: () => planeClient.listProjects(WORKSPACE),
    staleTime: REFRESH_MS,
  })
  // The console's per-project settings: a link chosen there, or teams named directly.
  const metas = useQuery({
    queryKey: ['define-store', 'define.project'],
    queryFn: () => docStore.list<PlaneProjectMeta>('define.project'),
    enabled: lens.filtering,
    staleTime: REFRESH_MS,
    retry: false,
  })
  const metaById = new Map((metas.data ?? []).map((d) => [d.id, d.data] as const))
  const pending = lens.filtering && metas.isLoading
  const data = all.data && !pending ? all.data.filter((p) => !lens.filtering || (!p.archived_at && lens.plane(p, metaById.get(p.id)))) : undefined
  const projects = { ...all, data, isLoading: all.isLoading || pending, isPending: all.isPending || pending }
  const first = data?.[0]?.id
  const issues = useQuery({
    queryKey: ['ov', 'plane', 'issues', first],
    queryFn: () => planeClient.listIssues(WORKSPACE, first!),
    enabled: !!first,
    staleTime: REFRESH_MS,
  })
  const cycles = useQuery({
    queryKey: ['ov', 'plane', 'cycles', first],
    queryFn: () => planeClient.listCycles(WORKSPACE, first!),
    enabled: !!first,
    staleTime: REFRESH_MS,
  })
  return { projects, issues, cycles }
}
