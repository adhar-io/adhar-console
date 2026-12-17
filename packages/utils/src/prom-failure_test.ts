import { assertEquals, assertStringIncludes } from 'jsr:@std/assert@^1'
import { isPromNotConfigured, promFailureMessage } from './prom-failure.ts'

Deno.test('only the console’s own tool_not_configured answer says “not configured”', () => {
  const own = { error: 'tool_not_configured', tool: 'prometheus' }
  assertEquals(promFailureMessage(503, own), 'Prometheus is not configured for this install.')
  assertEquals(promFailureMessage(503, JSON.stringify(own)), 'Prometheus is not configured for this install.')
  assertEquals(isPromNotConfigured(503, own), true)
})

Deno.test('a 503 from the gateway while the console restarts reads as transient', () => {
  for (const body of ['no healthy upstream', undefined, { error: 'auth_not_configured' }, '<html>503</html>']) {
    const m = promFailureMessage(503, body)
    assertEquals(m.includes('not configured'), false, String(body))
    assertStringIncludes(m, 'may be restarting')
    assertEquals(isPromNotConfigured(503, body), false)
  }
  assertStringIncludes(promFailureMessage(502, undefined), 'HTTP 502')
  assertStringIncludes(promFailureMessage(504, undefined), 'HTTP 504')
})

Deno.test('other statuses say what came back', () => {
  assertStringIncludes(promFailureMessage(401, undefined), 'sign in again')
  assertEquals(promFailureMessage(400, 'bad'), 'Prometheus returned HTTP 400.')
  assertEquals(isPromNotConfigured(404, { error: 'tool_not_configured' }), false)
})
