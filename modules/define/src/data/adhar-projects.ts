import { usePlaneWorkspace } from '@adhar/shell-ui'
import { useWorkspaceProjects } from './plane.ts'
import { useProjectMeta } from './planning-store.ts'
import { linkedAdharProject } from './project-adhar.ts'
import { useAdharProjects } from './workspace-projects.ts'

export { useAdharProjects }

/** The platform project one Plane project belongs to, with the list it was found in. */
export function useAdharLink(projectId: string) {
  const meta = useProjectMeta(projectId)
  // The whole workspace: a project opened by link may be another team's.
  const plane = useWorkspaceProjects().data?.find((p) => p.id === projectId)
  const projects = useAdharProjects()
  // The organisation's Plane workspace, its Gitea organisation and it itself share one slug.
  const organisation = usePlaneWorkspace()
  return { meta, projects, link: linkedAdharProject(meta.data?.adharProject, plane, projects.data, organisation) }
}
