import { assertEquals } from 'jsr:@std/assert@1'
import { type PlaneApi, PlaneError } from '../support/plane.ts'
import { createPlaneProject } from './plane-project.ts'

const api = (createProject: (body: Record<string, unknown>) => Promise<unknown>) => ({ createProject } as unknown as PlaneApi)

Deno.test('a Plane project is tied to the Project object and has what Define uses switched on', async () => {
  const sent: Array<Record<string, unknown>> = []
  const done = await createPlaneProject(api((b) => Promise.resolve(sent.push(b))), { xrName: 'acme-pay', name: 'Pay-ments (v2) & co' })
  assertEquals(done, 'created')
  // Plane answers 400 to a name with any of `-(&)`.
  assertEquals(sent, [{
    name: 'Pay ments v2 co', identifier: 'PAYME', description: '', external_source: 'adhar', external_id: 'acme-pay',
    cycle_view: true, module_view: true, issue_views_view: true, page_view: true, intake_view: true,
  }])
})

Deno.test('a name with no Latin letters still has a Plane identifier', async () => {
  const sent: Array<Record<string, unknown>> = []
  await createPlaneProject(api((b) => Promise.resolve(sent.push(b))), { xrName: 'acme-dukaan', name: '\u0926\u0941\u0915\u093e\u0928' })
  assertEquals([sent[0].name, sent[0].identifier], ['\u0926\u0941\u0915\u093e\u0928', 'ACMED'])
})

Deno.test('a name of punctuation alone falls back to the Project object\'s', async () => {
  const sent: Array<Record<string, unknown>> = []
  await createPlaneProject(api((b) => Promise.resolve(sent.push(b))), { xrName: 'acme-x', name: '---' })
  assertEquals([sent[0].name, sent[0].identifier], ['acme x', 'ACMEX'])
})

Deno.test('what Plane refuses, or Plane not being there, is left to the platform and never fails the project', async () => {
  const p = { xrName: 'acme-web', name: 'Web' }
  const warned: string[] = []
  const was = console.warn
  console.warn = (m: string) => void warned.push(m)
  try {
    assertEquals(await createPlaneProject(null, p), 'left to the platform')
    for (const status of [403, 404, 409]) {
      assertEquals(await createPlaneProject(api(() => Promise.reject(new PlaneError(status, '/', ''))), p), 'left to the platform')
    }
    // All expected: no workspace yet, or the name is taken.
    assertEquals(warned, [])
    assertEquals(await createPlaneProject(api(() => Promise.reject(new PlaneError(500, '/', ''))), p), 'left to the platform')
    assertEquals(warned.length, 1)
  } finally {
    console.warn = was
  }
})
