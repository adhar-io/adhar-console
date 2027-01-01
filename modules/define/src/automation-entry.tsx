import { useEffect, useRef, useState } from 'react'
import { Button, EmptyState, PageActions, useIntegration, usePlaneWorkspace } from '@adhar/shell-ui'
import { ConfirmHost } from './components/confirm.tsx'
import { EmptyIcon } from './components/empty-icon.tsx'
import { ProjectPicker } from './components/project-picker.tsx'
import { getStoredProjectId, planeError, setStoredProjectId, useProjects, workspacePending } from './data/plane.ts'
import { Automation } from './views/automation.tsx'
import { PlatformRules } from './automation/platform-rules.tsx'
import { RunHistory } from './automation/run-history.tsx'

/**
 * Automation rules as their own federated entry.
 *
 * It sits in Platform → Batch & Workflows → Automation
 * (`/platform?section=automation`), beside Workflows, Batch and Durable
 * workers: "when work moves or a pull request merges, update it" is automation
 * like the rest of that group. The console's frame draws the title and the tab
 * row; this renders the body, and the project picker goes into the frame's
 * header. The code stays in Define with the Plane data layer the rules are
 * built on, and a project's own Automation tab (project details) is unchanged.
 *
 * The same entry serves the group's other tabs (`section` from the frame):
 * `automation-platform` — platform rules ("when a deploy, promotion, build,
 * scorecard drop or alert happens, do …", fired by the console server as the
 * rule's owner) — and `automation-runs`, their run history. Those need no
 * Plane, so only the work-item rules wait on it.
 */
export default function DefineAutomation({ section }: { section?: string } = {}) {
  if (section === 'automation-platform') return <PlatformRules />
  if (section === 'automation-runs') return <RunHistory />
  return <WorkItemRules />
}

function WorkItemRules() {
  const connected = useIntegration('plane')
  const workspace = usePlaneWorkspace()
  const projects = useProjects()
  const [projectId, setProjectIdState] = useState<string | undefined>(undefined)
  // The `?project=` link is honoured once: the list refetching later must not
  // pull the page back off a project picked here since.
  const linkApplied = useRef(false)

  // The project last used in Define, a `?project=` deep link, or the first one.
  useEffect(() => {
    if (!projects.data?.length) return
    const has = (id: string | null | undefined) => Boolean(id && projects.data!.some((p) => p.id === id))
    const linked = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('project')?.replace(/^"|"$/g, '')
    if (!linkApplied.current && has(linked)) {
      linkApplied.current = true
      setProjectIdState(linked!)
      setStoredProjectId(workspace, linked!)
      return
    }
    linkApplied.current = true
    // One picked before the team changed stands only if this team owns it too.
    if (projectId && has(projectId)) return
    const stored = getStoredProjectId(workspace)
    setProjectIdState(has(stored) ? stored! : projects.data[0].id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projects.data])

  if (connected === false) {
    return (
      <EmptyState
        icon={<EmptyIcon name="plug" />}
        title="Plane is still being set up"
        description="Automation rules act on Plane work items. Plane's setup has not published the console's API key yet. On a new install that takes a few minutes after the platform comes up, and this page connects on its own when it does. If it is still like this after 15 minutes, re-sync the Plane application in Argo CD, or ask an operator to check the plane-instance-setup job's logs."
      />
    )
  }

  if (projects.error && !projects.data) {
    return (
      <EmptyState
        tone={workspacePending(projects.error) ? undefined : 'error'}
        icon={<EmptyIcon name="plug" />}
        title={workspacePending(projects.error) ? "This organization's Plane workspace is being set up" : "Couldn't load Plane projects"}
        description={planeError(projects.error, "The console couldn't read the project list from Plane.")}
        action={
          <Button size="sm" variant="primary" disabled={projects.isFetching} onClick={() => void projects.refetch()}>
            {projects.isFetching ? 'Retrying…' : 'Try again'}
          </Button>
        }
      />
    )
  }

  return (
    <>
      <ConfirmHost />
      <PageActions>
        <ProjectPicker
          value={projectId}
          onChange={(id) => {
            setProjectIdState(id)
            setStoredProjectId(workspace, id)
          }}
          align="right"
        />
      </PageActions>
      <Automation projectId={projectId} />
    </>
  )
}
