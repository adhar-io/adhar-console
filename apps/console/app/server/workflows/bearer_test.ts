import { assert, assertEquals, assertFalse, assertStringIncludes } from 'jsr:@std/assert@1'
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose'
import { bearerOf, type BearerVerifier, verifyCliBearer } from './bearer.ts'

/**
 * Design 0029 §15.2 `bearer_test.ts` (D-11, V-31): a CLI bearer is accepted for
 * the Temporal reads only when its signature, issuer, audience (`adhar-console`)
 * and issuing client (`azp` = `adhar-cli`) all hold.
 */

const ISSUER = 'https://keycloak.example/realms/adhar'
const { publicKey, privateKey } = await generateKeyPair('RS256')
const other = await generateKeyPair('RS256')
const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' }
const verifier: BearerVerifier = { issuer: ISSUER, keys: createLocalJWKSet({ keys: [jwk] }) }

async function token(claims: Record<string, unknown>, o: { key?: typeof privateKey; iss?: string; exp?: string } = {}) {
  return await new SignJWT({ sub: 'u-ana', preferred_username: 'ana', email: 'ana@x.io', groups: ['ws-team-acme.shop'], ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(o.iss ?? ISSUER)
    .setIssuedAt()
    .setExpirationTime(o.exp ?? '5m')
    .sign(o.key ?? privateKey)
}

Deno.test('a CLI token with the console audience is accepted and becomes that user', async () => {
  const t = await token({ aud: ['adhar-cli', 'adhar-console'], azp: 'adhar-cli' })
  const r = await verifyCliBearer(t, verifier)
  assert(r.ok)
  assertEquals(r.id.token, t)
  assertEquals(r.id.user.id, 'u-ana')
  assertEquals(r.id.user.username, 'ana')
  assertEquals(r.id.user.groups, ['ws-team-acme.shop'])
})

Deno.test('a token without adhar-console in aud is refused (the plain CLI token of today)', async () => {
  const r = await verifyCliBearer(await token({ aud: 'adhar-cli', azp: 'adhar-cli' }), verifier)
  assertFalse(r.ok)
})

Deno.test('a token issued to another client is refused even with the audience', async () => {
  for (const azp of ['adhar-console', 'temporal-ui', 'grafana', undefined]) {
    const r = await verifyCliBearer(await token({ aud: 'adhar-console', ...(azp ? { azp } : {}) }), verifier)
    assertFalse(r.ok, String(azp))
    if (!r.ok) assertStringIncludes(r.detail, 'adhar-cli')
  }
})

Deno.test('signature, issuer and expiry are enforced', async () => {
  const claims = { aud: 'adhar-console', azp: 'adhar-cli' }
  assertFalse((await verifyCliBearer(await token(claims, { key: other.privateKey }), verifier)).ok)
  assertFalse((await verifyCliBearer(await token(claims, { iss: 'https://evil.example/realms/adhar' }), verifier)).ok)
  assertFalse((await verifyCliBearer(await token(claims, { exp: '-5m' }), verifier)).ok)
  assertFalse((await verifyCliBearer('not.a.jwt', verifier)).ok)
})

Deno.test('bearerOf reads only a well-formed Authorization: Bearer header', () => {
  assertEquals(bearerOf(new Request('http://x', { headers: { authorization: 'Bearer abc.def.ghi' } })), 'abc.def.ghi')
  assertEquals(bearerOf(new Request('http://x', { headers: { authorization: 'Basic abc' } })), null)
  assertEquals(bearerOf(new Request('http://x')), null)
})
