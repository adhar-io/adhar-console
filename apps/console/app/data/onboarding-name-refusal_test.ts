import { assert, assertEquals, assertMatch } from 'jsr:@std/assert@1'
import { createFailureAction, createFailureDetail, NAME_REFUSALS } from './provisioning.ts'

/**
 * A create refused for its NAME (taken, retired, reserved, invalid, too long)
 * cannot succeed on a retry with the same name. The provisioning step offers
 * "Choose another name" instead, which goes back to the naming step with the
 * rest of the wizard — the pasted invitation included — as it was; the
 * refused create never spent the invitation.
 */
Deno.test('a refused name is answered with "choose another name", not a retry of the same one', () => {
  for (const error of ['name_taken', 'name_retired', 'name_reserved', 'invalid_name', 'name_too_long']) {
    assertEquals(createFailureAction({ status: error === 'invalid_name' || error === 'name_too_long' ? 400 : 409, error }), 'choose_name', error)
  }
  assertEquals(createFailureAction({ status: 401, error: 'unauthenticated' }), 'sign_in')
  assertEquals(createFailureAction({ status: 409, error: 'invitation_used' }), 'new_invitation')
  assertEquals(createFailureAction({ status: 403, error: 'org_limit_reached' }), 'new_invitation')
  assertEquals(createFailureAction({ status: 503, error: 'keycloak_unavailable' }), 'retry')
  assertEquals(createFailureAction({ status: 503, error: 'authorization_unavailable' }), 'retry')
  assertEquals(createFailureAction({ status: 500, error: 'constructor' }), 'retry', 'only the codes themselves')
})

Deno.test('a refusal that came with only its code is shown as a sentence', () => {
  assertEquals(createFailureDetail({ error: 'name_too_long', detail: 'name_too_long' }), NAME_REFUSALS.name_too_long)
  assertEquals(createFailureDetail({ error: 'invalid_name', detail: 'The server said why.' }), 'The server said why.')
  assertEquals(createFailureDetail({ error: 'http_502', detail: 'HTTP 502' }), 'HTTP 502')
})

Deno.test('the provisioning step\'s "Choose another name" returns to naming and keeps the wizard\'s state', () => {
  const src = Deno.readTextFileSync(new URL('../routes/onboarding.tsx', import.meta.url))
  // The button, for the name refusals, before any organisation exists.
  assertMatch(src, /failureAction === 'choose_name' && !org \? \(\s*<Button[^>]*onClick=\{onChooseAnotherName\}[^>]*>Choose another name<\/Button>/)
  // The wizard moves to the naming step and does nothing else: `state` (name,
  // description, contact, the invitation) is the wizard's own and stays.
  assertMatch(src, /onChooseAnotherName=\{\(\) => setStep\(2\)\}/)
  assert(!/onChooseAnotherName=\{\(\) => \{[^}]*setState/.test(src), 'choosing another name never resets the wizard')
})
