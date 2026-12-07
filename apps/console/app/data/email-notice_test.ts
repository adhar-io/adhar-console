import { assert, assertEquals } from 'jsr:@std/assert@1'
import { unverifiedEmailNotice } from './provisioning.ts'

/**
 * The onboarding page tells someone whose email is unverified why the
 * platform's apps will refuse them — once, after sign-in — and what to do
 * about it on a platform that cannot send the verification email.
 */
Deno.test('an unverified person is told, with what works on this platform', () => {
  assertEquals(unverifiedEmailNotice(null), null)
  assertEquals(unverifiedEmailNotice({ email: 'a@x.test', emailVerified: true, mailConfigured: false }), null)
  assertEquals(unverifiedEmailNotice({ email: 'a@x.test', emailVerified: null, mailConfigured: false }), null, 'unknown says nothing')
  const noMail = unverifiedEmailNotice({ email: 'a@x.test', emailVerified: false, mailConfigured: false })!
  assertEquals(noMail.title, 'Your email address is not verified yet; ask a platform admin, or check your inbox.')
  assert(noMail.body.includes('cannot send email'))
  assert(noMail.body.includes('platform admin'))
  const mail = unverifiedEmailNotice({ email: 'a@x.test', emailVerified: false, mailConfigured: true })!
  assert(mail.body.includes('verification email'))
  assert(mail.body.includes('a@x.test'))
})
