import { assertEquals } from 'jsr:@std/assert@1'
import { tenantImage, tenantRegistry } from './scaffold-image.ts'

const H = 'harbor-core.adhar-system.svc.cluster.local'

Deno.test('a tenant organisation\'s app names the image app-ci publishes for it', () => {
  const src = `image: ${H}/library/billing:latest\nname: ${H}/library/billing\ninit: ${H}/library/billing-tools:1\nb: ${H}/library/adhar-builder`
  assertEquals(
    tenantImage(src, 'acme', 'billing'),
    `image: ${H}/acme/billing:latest\nname: ${H}/acme/billing\ninit: ${H}/library/billing-tools:1\nb: ${H}/library/adhar-builder`,
  )
})

Deno.test('the platform organisation keeps library', () => {
  const src = `image: ${H}/library/billing:latest`
  assertEquals(tenantImage(src, 'adhar', 'billing'), src)
  assertEquals(tenantRegistry('adhar'), undefined)
  assertEquals(tenantRegistry('acme'), `${H}/acme`)
})
