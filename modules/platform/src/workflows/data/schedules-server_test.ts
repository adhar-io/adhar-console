import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import { loadServerSchedules } from './schedules.ts'
import { listTemporalSchedules, MAX_SCHEDULE_PAGES } from './temporal.ts'

/**
 * T5-C1 (design 0029 §8.8): the Schedules page reads Temporal's OWN schedules
 * through the BFF (`GET /api/workflows/temporal/:ns/schedules`, as the user),
 * every page, and a namespace it cannot read is reported rather than judged.
 */

type Reply = { status: number; body: unknown }

async function withFetch<T>(reply: (url: URL) => Reply, fn: () => Promise<T>): Promise<{ result: T; urls: URL[] }> {
  const real = globalThis.fetch
  const urls: URL[] = []
  globalThis.fetch = ((input: string | URL | Request) => {
    const url = new URL(String(input instanceof Request ? input.url : input), 'http://console.local')
    urls.push(url)
    const r = reply(url)
    return Promise.resolve(new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } }))
  }) as typeof fetch
  try {
    return { result: await fn(), urls }
  } finally {
    globalThis.fetch = real
  }
}

const entry = (id: string) => ({ scheduleId: id, info: { paused: false } })

Deno.test('every page of the server’s schedules is read, each with the page token Temporal returned', async () => {
  const { result, urls } = await withFetch((u) => {
    const t = u.searchParams.get('pageToken')
    return { status: 200, body: t === 'p2' ? { schedules: [entry('adhar-b-y')] } : { schedules: [entry('adhar-a-x')], nextPageToken: 'p2' } }
  }, () => listTemporalSchedules('shop-dev'))
  assertEquals(urls.map((u) => `${u.pathname}?${u.searchParams}`), ['/api/workflows/temporal/shop-dev/schedules?', '/api/workflows/temporal/shop-dev/schedules?pageToken=p2'])
  assertEquals(result.map((s) => s.scheduleId), ['adhar-a-x', 'adhar-b-y'])
  assertEquals(result.truncated, undefined)
})

Deno.test('an endless list stops at the page cap and says it is partial', async () => {
  const { result, urls } = await withFetch(() => ({ status: 200, body: { schedules: [entry('adhar-a-x')], nextPageToken: 'more' } }), () => listTemporalSchedules('shop-dev'))
  assertEquals(urls.length, MAX_SCHEDULE_PAGES)
  assertEquals(result.truncated, true)
})

Deno.test('a namespace the person cannot read is reported, the others are judged', async () => {
  const { result } = await withFetch((u) => u.pathname.includes('/shop-prod/') ? { status: 403, body: { error: 'forbidden', detail: 'no' } } : { status: 200, body: { schedules: [entry('adhar-a-x')] } }, () => loadServerSchedules(['shop-dev', 'shop-prod']))
  assertEquals(result.failed, ['shop-prod'])
  assertEquals(result.read.map((r) => [r.namespace, r.schedules.length, r.truncated ?? false]), [['shop-dev', 1, false]])
  assert(!result.truncated.length)
})

Deno.test('the Schedules page merges the server’s state into its rows and shows the drift', async () => {
  const view = await Deno.readTextFile(new URL('../views/schedules.tsx', import.meta.url))
  assert(/queryFn: \(\) => loadServerSchedules\(temporalNs\)/.test(view), 'reads the server schedules of the Temporal namespaces in scope')
  assert(/withServerSchedules\(scheduleRows\([\s\S]*?now\), server\.data\?\.read \?\? \[\]\)/.test(view), 'merges them into the rows')
  assert(/DRIFT_TEXT\[r\.drift\]\.badge/.test(view), 'flags drift in the table')
  assert(/<ServerState row=\{row\}/.test(view), 'the drawer shows the server state')
})
