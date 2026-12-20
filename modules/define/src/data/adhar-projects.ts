import { useQuery } from '@tanstack/react-query'
import { usePlaneWorkspace } from '@adhar/shell-ui'
import { useProjects } from './plane.ts'
import { useProjectMeta } from './planning-store.ts'
import { type AdharProjects, linkedAdharProject } from './project-adhar.ts'

/** The organisation's platform projects. */
export function useAdharProjects(enabled = true) {
  return useQuery({
    queryKey: ['workspace', 'projects', 'owned'],
    queryFn: async (): Promise<AdharProjects> => {
      const res = await fetch('/api/workspace/projects', { credentials: 'same-origin', headers: { accept: 'application/json' } })
      if (!res.ok) throw new Error(`Workspace projects unavailable (${res.status})`)
      const body = (await res.json()) as Partial<AdharProjects>
      return { items: body.items ?? [], owners: body.owners ?? [] }
    },
    enabled,
    staleTime: 60_000,
    retry: false,
  })
}

/** The platform project one Plane project belongs to, with the list it was found in. */
export function useAdharLink(projectId: string) {
  const meta = useProjectMeta(projectId)
  const plane = useProjects().data?.find((p) => p.id === projectId)
  const projects = useAdharProjects()
  // The organisation's Plane workspace, its Gitea organisation and it itself share one slug.
  const organisation = usePlaneWorkspace()
  return { meta, projects, link: linkedAdharProject(meta.data?.adharProject, plane, projects.data, organisation) }
}
