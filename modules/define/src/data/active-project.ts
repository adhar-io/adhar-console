/**
 * Which Plane project the Define pages work on. Pure, so the rule is testable.
 *
 * A project belongs to one organisation's Plane workspace, and its id means
 * nothing in another's: asking for it there is a 404. So the choice is kept per
 * workspace, and one restored from an earlier visit is only trusted until the
 * workspace's project list says otherwise. (It was kept once per browser until
 * 2026-12-19: after switching organisation, Define opened the previous
 * organisation's project and every page of it failed.)
 */

const ACTIVE_PROJECT_KEY = 'adhar.define.activeProject'

export function activeProjectKey(workspace: string): string {
  return `${ACTIVE_PROJECT_KEY}:${workspace}`
}

export interface PickedProject {
  workspace: string
  id: string
  /** From an earlier visit, so it may be gone. One picked just now may not be in the list YET. */
  restored?: boolean
}

/** The project to show in `workspace`: never one picked in another. */
export function activeProjectIn(picked: PickedProject | undefined, workspace: string): string | undefined {
  return picked?.workspace === workspace ? picked.id : undefined
}

/**
 * The selection once the workspace's projects are known (`ids`, undefined while
 * they load): the current one when it stands, else the workspace's first
 * project, else none. `stored` is what the last visit to this workspace left.
 */
export function settleProject(
  picked: PickedProject | undefined,
  workspace: string,
  ids: readonly string[] | undefined,
  stored: string | undefined,
): PickedProject | undefined {
  const current = picked?.workspace === workspace ? picked : undefined
  if (!ids) return current ?? (stored ? { workspace, id: stored, restored: true } : undefined)
  if (current && (!current.restored || ids.includes(current.id))) return current
  const id = stored && ids.includes(stored) ? stored : ids[0]
  return id ? { workspace, id, restored: true } : undefined
}
