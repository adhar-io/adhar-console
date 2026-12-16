import { assert, assertEquals, assertStringIncludes } from 'jsr:@std/assert@1'
import { abortChecks, describeCheck, mayManage, mayView, promoteChecks, saveChecks, workflowChecks } from './authz.ts'

const team = { kind: 'team', team: 'web' } as const
const org = { kind: 'organisation' } as const

Deno.test('mayView: members of the organisation, and nobody else', () => {
  assert(mayView(['org-acme'], 'acme'))
  assert(mayView(['org-acme-admin'], 'acme'))
  assert(mayView(['platform-admin'], 'acme'))
  assert(!mayView(['org-other'], 'acme'))
  assert(!mayView(['ws-team-acme.web'], 'acme'))
})

Deno.test('mayManage: organisation rules are for organisation admins', () => {
  assert(mayManage(['org-acme', 'org-acme-admin'], 'acme', org).ok)
  assert(mayManage(['platform-engineer'], 'acme', org).ok)
  const d = mayManage(['org-acme', 'ws-team-acme.web'], 'acme', org)
  assert(!d.ok)
  assertStringIncludes((d as { detail: string }).detail, 'scope the rule to one of your teams')
})

Deno.test('mayManage: team rules are for that team and the organisation admins', () => {
  assert(mayManage(['org-acme', 'ws-team-acme.web'], 'acme', team).ok)
  assert(mayManage(['org-acme-admin'], 'acme', team).ok)
  assert(!mayManage(['org-acme', 'ws-team-acme.search'], 'acme', team).ok)
  // another organisation's team of the same name is not this one
  assert(!mayManage(['org-acme', 'ws-team-other.web'], 'acme', team).ok)
  // a team group without organisation membership is not enough
  assert(!mayManage(['ws-team-acme.web'], 'acme', team).ok)
  assert(!mayManage(['org-acme'], 'acme', { kind: 'team', team: 'Not A Team' }).ok)
})

Deno.test('saveChecks: what can be asked before an event exists', () => {
  assertEquals(saveChecks({ kind: 'start-workflow', namespace: 'dev', template: 'triage' }).map(describeCheck), [
    'create workflows.argoproj.io in dev',
    'get workflowtemplates.argoproj.io "triage" in dev',
  ])
  // a cluster template is not read in the namespace
  assertEquals(workflowChecks({ kind: 'start-workflow', namespace: 'dev', template: 't', clusterTemplate: true }).length, 1)
  assertEquals(saveChecks({ kind: 'notify', audience: 'owner' }), [])
  assertEquals(saveChecks({ kind: 'notify', audience: 'organisation' }).length, 1)
  assertEquals(saveChecks({ kind: 'open-issue', project: 'p' }), [])
  assertEquals(saveChecks({ kind: 'rollback', mode: 'abort-rollout', target: 'prod/checkout' }), abortChecks('prod', 'checkout'))
  assertEquals(saveChecks({ kind: 'rollback', mode: 'repromote-previous', target: 'adhar/prod' }), promoteChecks('adhar', 'prod'))
  // an event-derived target is asked when the rule fires
  assertEquals(saveChecks({ kind: 'rollback', mode: 'abort-rollout' }), [])
})

Deno.test('abort and promote ask what the Deliver views ask', () => {
  assertEquals(abortChecks('prod', 'c').map(describeCheck), ['patch rollouts.argoproj.io "c" in prod', 'patch rollouts/status.argoproj.io "c" in prod'])
  assertEquals(promoteChecks('adhar', 'prod').map(describeCheck), [
    'create promotions.kargo.akuity.io in adhar',
    'promote stages.kargo.akuity.io "prod" in adhar',
  ])
})
