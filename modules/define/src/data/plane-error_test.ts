import { assertEquals } from 'jsr:@std/assert@1'
import { planeError, workspacePending } from './plane-error.ts'

Deno.test('429 names the wait DRF reports, else falls back to a minute', () => {
  assertEquals(
    planeError({ status: 429, body: { detail: 'Request was throttled. Expected available in 42 seconds.' } }),
    'Plane is rate-limiting the console right now. Try again in 42 seconds.',
  )
  assertEquals(planeError({ status: 429, body: {} }), 'Plane is rate-limiting the console right now. Try again in a minute.')
})

Deno.test('auth failures, BFF codes and DRF field errors read as sentences', () => {
  assertEquals(planeError({ status: 401 }).startsWith('Plane rejected the console'), true)
  assertEquals(planeError({ status: 502, body: { error: 'upstream_unreachable' } }), 'The console could not reach Plane. It may be restarting.')
  assertEquals(planeError({ status: 400, body: { name: ['This field is required.'] } }), 'name: This field is required.')
  assertEquals(planeError(undefined, 'fallback'), 'fallback')
})

Deno.test('the console\'s own Plane refusals say why, not "the API key was rejected"', () => {
  const detail = 'Only admins of the organisation "adhar" (or platform admins) can change who is in its Plane workspace and projects.'
  assertEquals(planeError({ status: 403, body: { error: 'plane_membership_requires_admin', detail } }), detail)
  const staff = "Only platform staff can use Plane through the console: only your organisation's workspace is open to it."
  assertEquals(planeError({ status: 403, body: { error: 'requires_platform_staff', detail: staff } }), staff)
  assertEquals(workspacePending({ status: 403, body: { error: 'requires_platform_staff', detail: staff } }), false)
})

// The two bodies Plane 1.4.2-4 answers with, both 403.
Deno.test('a workspace that does not exist yet is not reported as a bad API key', () => {
  const pending = { status: 403, body: { detail: 'You do not have permission to perform this action.' } }
  assertEquals(workspacePending(pending), true)
  assertEquals(planeError(pending).includes('API key'), false)
  assertEquals(planeError(pending).includes('within five minutes'), true)

  const badKey = { status: 403, body: { detail: 'Given API token is not valid' } }
  assertEquals(workspacePending(badKey), false)
  assertEquals(planeError(badKey).startsWith('Plane rejected the console'), true)
  assertEquals(workspacePending({ status: 404 }), false)
  assertEquals(workspacePending(undefined), false)
})
