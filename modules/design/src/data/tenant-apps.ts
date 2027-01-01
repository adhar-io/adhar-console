import { orgOwns, type TeamLensState, teamOwns } from '@adhar/shell-ui'
import type { AppXR } from './platform-model.ts'

/**
 * The Application XRs Design shows (pure; tested in `tenant-apps_test.ts`).
 *
 * They are read from `adhar-system`, where the control plane keeps every
 * organisation's, so the Catalog APIs tab and the diagram/ADR entity context
 * listed other organisations' services (2027-01-01). Only the selected
 * organisation's; with a team selected, only its projects' (none when it owns
 * none).
 */
export function applicationsInScope<A extends AppXR>(apps: readonly A[], lens: TeamLensState & { orgProjectNames: ReadonlySet<string> | null }): A[] {
  return apps.filter((a) => {
    const p = a.spec?.parameters?.project
    const project = typeof p === 'string' && p ? p : undefined
    return orgOwns(lens.orgProjectNames, project) && teamOwns(lens, { project })
  })
}
