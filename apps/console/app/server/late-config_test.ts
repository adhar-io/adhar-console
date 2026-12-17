import { assertEquals } from 'jsr:@std/assert@1'
import { LATE_SECRETS, lateComplete, lateUpdates } from './late-config.ts'

const b64 = (s: string) => btoa(s)
const plane = LATE_SECRETS.find((d) => d.secret === 'plane-api-token')!
const ai = LATE_SECRETS.find((d) => d.secret === 'adhar-ai-llm')!

Deno.test('a Secret that appears after start fills the env vars it feeds', () => {
  const cur: Record<string, string> = {}
  assertEquals(lateUpdates(plane, { PLANE_URL: b64('http://plane-api:8000\n'), PLANE_TOKEN: b64('t'), PLANE_WORKSPACE: b64('adhar') }, (n) => cur[n]), { PLANE_URL: 'http://plane-api:8000', PLANE_TOKEN: 't', PLANE_WORKSPACE: 'adhar' })
  assertEquals(lateUpdates(ai, { PRIMARY_MODEL: b64('m1'), OTHER: b64('x') }, (n) => cur[n]), { AI_MODEL: 'm1' })
})

Deno.test('unchanged values are not re-applied, rotated ones are, and a missing or empty key never clears one', () => {
  const cur: Record<string, string> = { PLANE_URL: 'u', PLANE_TOKEN: 'old', PLANE_WORKSPACE: 'adhar' }
  assertEquals(lateUpdates(plane, { PLANE_URL: b64('u'), PLANE_TOKEN: b64('new'), PLANE_WORKSPACE: '' }, (n) => cur[n]), { PLANE_TOKEN: 'new' })
  assertEquals(lateUpdates(plane, undefined, (n) => cur[n]), {})
  assertEquals(lateUpdates(plane, { PLANE_TOKEN: '%%%not-base64' }, (n) => cur[n]), {})
})

Deno.test('polling slows only once every required value is present', () => {
  const full: Record<string, string> = { PLANE_URL: 'u', PLANE_TOKEN: 't', PLANE_WORKSPACE: 'w', AI_MODEL: 'm', STRAPI_URL: 's', STRAPI_TOKEN: 't' }
  assertEquals(lateComplete((n) => full[n]), true)
  assertEquals(lateComplete((n) => (n === 'AI_MODEL' ? undefined : full[n])), false)
})
