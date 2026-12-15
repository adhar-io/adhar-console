import { EmptyState } from '@adhar/shell-ui'
import { EmptyIcon } from '../components/empty-icon.tsx'
import { AutomationEditor } from '../components/automation-editor.tsx'

/**
 * Automation — the active project's console-side rules, the Gitea
 * repositories it watches, and what ran recently.
 */
export function Automation({ projectId }: { projectId?: string }) {
  if (!projectId) return <EmptyState icon={<EmptyIcon name="folder" />} title="Pick a project" description="Automation rules belong to a project." />
  // The page view: its actions go to the page header.
  return <AutomationEditor projectId={projectId} page />
}
