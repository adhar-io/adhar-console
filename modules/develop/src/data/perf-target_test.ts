import { assertEquals, assertStringIncludes } from 'jsr:@std/assert@^1'
import { inClusterTarget, perfTargetProblem } from './perf-target.ts'

Deno.test('a BASE_URL naming a cluster Service is read as that Service', () => {
  assertEquals(inClusterTarget('http://qua-service.test.svc.cluster.local'), { service: 'qua-service', namespace: 'test' })
  assertEquals(inClusterTarget('http://reactapp.dev.svc.cluster.local:8080/healthz'), { service: 'reactapp', namespace: 'dev' })
  assertEquals(inClusterTarget('http://reactapp.dev.svc'), { service: 'reactapp', namespace: 'dev' })
  assertEquals(inClusterTarget('https://reactapp-dev.platform.adhar.io'), null)
  assertEquals(inClusterTarget('http://reactapp'), null)
  assertEquals(inClusterTarget('not a url'), null)
  assertEquals(inClusterTarget(undefined), null)
})

Deno.test('a test whose target is not deployed is refused with the reason (DigitalOcean, 2026-12-17)', async () => {
  const asked: string[] = []
  const problem = await perfTargetProblem('http://qua-service.test.svc.cluster.local', async (ns, name) => {
    asked.push(`${ns}/${name}`)
    return false
  })
  assertEquals(asked, ['test/qua-service'])
  assertStringIncludes(problem ?? '', 'qua-service is not deployed in test')
})

Deno.test('a deployed target, an external URL, or a Service the console cannot read never blocks a run', async () => {
  assertEquals(await perfTargetProblem('http://qua-service.dev.svc.cluster.local', async () => true), null)
  assertEquals(await perfTargetProblem('http://qua-service.dev.svc.cluster.local', async () => undefined), null)
  assertEquals(await perfTargetProblem('http://qua-service.dev.svc.cluster.local', () => Promise.reject(new Error('down'))), null)
  let asked = false
  assertEquals(await perfTargetProblem('https://shop.example.com', async () => (asked = true, false)), null)
  assertEquals(asked, false)
})
