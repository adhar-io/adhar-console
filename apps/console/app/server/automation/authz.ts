import { type AccessCheck, CONSOLE_PERMISSIONS, consoleCheck } from '@adhar/auth/server'
import { orgAccess, teamGroup } from '../tenancy/org-access.ts'
import type { RuleAction, RuleScope } from './model.ts'

/**
 * Who may do what with a platform automation rule — the decisions, as pure
 * functions of a person's Keycloak groups.
 *
 * THE MODEL
 *
 *   view          any member of the rule's organisation (rules and their run
 *                 history are the organisation's, like its notifications).
 *   create / edit / delete / enable / run now
 *                 organisation scope: an admin of the organisation (platform
 *                   admins are admins of every organisation, org-access.ts);
 *                 team scope: an organisation admin, or a member of that
 *                   team (`ws-team-<org>.<team>`).
 *
 * A rule fires with nobody present, so it acts AS A PERSON: whoever last saved
 * it (`owner`). Saving binds the rule to the saver, and is refused unless the
 * saver may manage the scope AND passes, as themselves, every authorization
 * question the actions can be asked in advance (`saveChecks` — e.g. `create
 * workflows` in the namespace a template runs in). When the rule fires the
 * owner is looked up again (enabled account, CURRENT groups), the scope is
 * re-decided from those groups, and every action asks its questions again as
 * the owner before it acts — through Kubernetes impersonation of the owner, so
 * the API server applies the owner's RBAC to the write itself. Nothing a rule
 * does runs with the console ServiceAccount's own rights.
 */

export type Decision = { ok: true } | { ok: false; detail: string }

export function mayView(groups: readonly string[], org: string): boolean {
  return orgAccess(groups, org).role !== null
}

export function mayManage(groups: readonly string[], org: string, scope: RuleScope): Decision {
  const access = orgAccess(groups, org)
  if (!access.role) return { ok: false, detail: `You are not a member of the organisation "${org}".` }
  if (access.role === 'admin') return { ok: true }
  if (scope.kind === 'team') {
    let group: string
    try {
      group = teamGroup(org, scope.team)
    } catch {
      return { ok: false, detail: `"${scope.team}" is not a team name.` }
    }
    if (groups.includes(group)) return { ok: true }
    return { ok: false, detail: `Only admins of "${org}" and members of the team "${scope.team}" can manage this team's rules.` }
  }
  return { ok: false, detail: `Only admins of "${org}" can manage organisation-wide rules; scope the rule to one of your teams instead.` }
}

const ARGO = 'argoproj.io'
const KARGO = 'kargo.akuity.io'

/** `create workflows` where a template runs; a namespaced template must also be readable there. */
export function workflowChecks(a: Extract<RuleAction, { kind: 'start-workflow' }>): AccessCheck[] {
  return [
    { verb: 'create', group: ARGO, resource: 'workflows', namespace: a.namespace },
    ...(a.clusterTemplate ? [] : [{ verb: 'get', group: ARGO, resource: 'workflowtemplates', namespace: a.namespace, name: a.template }]),
  ]
}

/** What the Deliver drawer asks before it shows Abort (`modules/deliver/src/data/access.ts`). */
export function abortChecks(namespace: string, name: string): AccessCheck[] {
  return [
    { verb: 'patch', group: ARGO, resource: 'rollouts', namespace, name },
    { verb: 'patch', group: ARGO, resource: 'rollouts', subresource: 'status', namespace, name },
  ]
}

/** Kargo promote: `create promotions` in the project and the `promote` verb on the stage. */
export function promoteChecks(project: string, stage: string): AccessCheck[] {
  return [
    { verb: 'create', group: KARGO, resource: 'promotions', namespace: project },
    { verb: 'promote', group: KARGO, resource: 'stages', namespace: project, name: stage },
  ]
}

export const broadcastCheck = (): AccessCheck => consoleCheck(CONSOLE_PERMISSIONS.notificationsBroadcast)

/**
 * The questions an action can be asked before any event exists. Targets that
 * come from the event (a rollback of "the event's rollout") are asked only
 * when the rule fires, against the actual target.
 */
export function saveChecks(a: RuleAction): AccessCheck[] {
  switch (a.kind) {
    case 'start-workflow':
      return workflowChecks(a)
    case 'notify':
      return a.audience === 'organisation' ? [broadcastCheck()] : []
    case 'open-issue':
      // Plane is reached with the console's key, in the organisation's own
      // workspace only; membership of the organisation (the scope) is the gate.
      return []
    case 'rollback': {
      if (!a.target) return []
      const [ns, name] = a.target.split('/')
      return a.mode === 'abort-rollout' ? abortChecks(ns, name) : promoteChecks(ns, name)
    }
  }
}

export function describeCheck(c: AccessCheck): string {
  const res = `${c.resource}${c.subresource ? `/${c.subresource}` : ''}${c.group ? `.${c.group}` : ''}`
  return `${c.verb} ${res}${c.name ? ` "${c.name}"` : ''}${c.namespace ? ` in ${c.namespace}` : ''}`
}
