import { assert, assertEquals } from 'jsr:@std/assert@1'
import { checkFor, type GameDaysDeps, handleGameDays, holdsRole, matchRoute, type StoreLike } from './handler.ts'
import { buildReport, type GameDayReport, REPORT_KIND } from './report-model.ts'
import { parseSafety, permissionFor, settingsPatch, startRefusal, readSettings } from './safety.ts'
import { FINISHED } from './testdata.ts'

interface Call {
  who: 'user' | 'service' | 'argo'
  method: string
  path: string
  body?: unknown
}

const plan = {
  metadata: { name: 'checkout', namespace: 'shop', generation: 3 },
  spec: { parameters: { environment: 'test', participants: [{ role: 'owner', user: 'ana' }, { role: 'approver', group: 'sre' }] } },
  status: { template: 'gameday-checkout', ready: true, validation: [] },
}
const running = {
  metadata: { name: 'gd-1', namespace: 'shop', labels: { 'adhar.io/gameday-plan': 'checkout' } },
  spec: { arguments: { parameters: [{ name: 'plan', value: JSON.stringify({ participants: plan.spec.parameters.participants, stages: [] }) }] } },
  status: { phase: 'Running', nodes: { n1: { id: 'n1', displayName: 'cp2', type: 'Suspend', phase: 'Running' }, n2: { id: 'n2', displayName: 's1-f0', phase: 'Running' } } },
}

function memStore(): StoreLike & { docs: Map<string, unknown> } {
  const docs = new Map<string, unknown>()
  return {
    docs,
    get: <T>(kind: string, id: string) => Promise.resolve(docs.has(`${kind}/${id}`) ? { data: structuredClone(docs.get(`${kind}/${id}`)) as T } : null),
    put: (kind, id, data) => {
      docs.set(`${kind}/${id}`, structuredClone(data))
      return Promise.resolve(data)
    },
    query: <T>(kind: string) => {
      const items = [...docs.entries()].filter(([k]) => k.startsWith(`${kind}/`)).map(([, v]) => ({ data: v as T }))
      return Promise.resolve({ items, total: items.length })
    },
  }
}

function deps(o: { user?: string; groups?: string[]; allow?: boolean; lever?: string; perms?: boolean; store?: ReturnType<typeof memStore>; plan?: unknown; settings?: Record<string, string> } = {}) {
  const calls: Call[] = []
  const store = o.store ?? memStore()
  const d: GameDaysDeps = {
    identity: () => Promise.resolve({ token: 't', user: { id: o.user ?? 'ana', name: o.user ?? 'ana', email: `${o.user ?? 'ana'}@x`, username: o.user ?? 'ana', groups: o.groups ?? [] } }),
    authorize: () => Promise.resolve({ allowed: o.allow ?? true, degraded: false }),
    permission: () => Promise.resolve(o.perms === false ? Response.json({ error: 'forbidden' }, { status: 403 }) : null),
    k8s: (_id, path, init) => {
      calls.push({ who: 'user', method: init?.method ?? 'GET', path, body: init?.body ? JSON.parse(init.body) : undefined })
      if (path.includes('/gamedays/')) return Promise.resolve(Response.json(o.plan ?? plan))
      if (path.endsWith('/workflows') && init?.method === 'POST') return Promise.resolve(Response.json({ metadata: { name: 'gameday-checkout-abc12', namespace: 'shop' } }, { status: 201 }))
      if (path.includes('/workflows/')) return Promise.resolve(Response.json(running))
      return Promise.resolve(new Response('{}', { status: 404 }))
    },
    service: (path, init) => {
      calls.push({ who: 'service', method: init?.method ?? 'GET', path, body: init?.body ? JSON.parse(init.body) : undefined })
      return Promise.resolve(Response.json({ data: { safetyLever: o.lever ?? 'released', ...(o.settings ?? {}) } }))
    },
    argo: (_id, path, init) => {
      calls.push({ who: 'argo', method: init.method, path, body: init.body })
      return Promise.resolve({ res: new Response('{}'), mode: 'user' as const })
    },
    store: () => Promise.resolve(store),
    record: () => Promise.resolve(),
    log: () => {},
    now: () => Date.parse('2026-12-01T12:00:00Z'),
    newId: () => 'id-1',
  }
  return { d, calls, store }
}

const req = (method: string, path: string, body?: unknown) => new Request(`http://c/api/gamedays${path}`, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })

Deno.test('every route asks exactly the SSAR the table says', () => {
  const cases: Array<[string, string, string | null]> = [
    ['POST', '/plans/shop/checkout/start', 'create'],
    ['POST', '/runs/shop/gd-1/abort', 'patch'],
    ['POST', '/runs/shop/gd-1/checkpoint', 'update'],
    ['GET', '/runs/shop/gd-1/notes', 'get'],
    ['GET', '/reports/shop.gd-1', 'get'],
    ['POST', '/reports/shop.gd-1/finalize', 'patch'],
    ['GET', '/safety', null],
    ['PUT', '/safety', null],
  ]
  for (const [m, p, verb] of cases) {
    const r = matchRoute(m, p)
    assert('route' in r, p)
    const c = checkFor(r.route)
    assertEquals(c?.verb ?? null, verb, p)
    if (c) assertEquals(c.namespace, 'shop', p)
  }
  assertEquals((matchRoute('DELETE', '/runs/shop/gd-1/abort') as { status: number }).status, 405)
  assertEquals((matchRoute('POST', '/runs/Shop!/gd/abort') as { status: number }).status, 400)
  assertEquals((matchRoute('GET', '/reports/../etc') as { status: number }).status, 400)
})

Deno.test('a denied SSAR stops the request before anything upstream', async () => {
  const { d, calls } = deps({ allow: false })
  const res = await handleGameDays(req('POST', '/runs/shop/gd-1/abort', { reason: 'x' }), '/runs/shop/gd-1/abort', d)
  assertEquals(res.status, 403)
  assertEquals(calls.length, 0)
})

Deno.test('start creates a run from the rendered template as the user', async () => {
  const { d, calls } = deps()
  const res = await handleGameDays(req('POST', '/plans/shop/checkout/start', {}), '/plans/shop/checkout/start', d)
  assertEquals(res.status, 201)
  const create = calls.find((c) => c.method === 'POST')!
  assertEquals(create.who, 'user')
  assertEquals((create.body as { spec: { workflowTemplateRef: { name: string } } }).spec.workflowTemplateRef.name, 'gameday-checkout')
})

Deno.test('start is refused while the safety lever is engaged, and for a non-owner', async () => {
  const engaged = deps({ lever: 'engaged' })
  const res = await handleGameDays(req('POST', '/plans/shop/checkout/start', {}), '/plans/shop/checkout/start', engaged.d)
  assertEquals(res.status, 409)
  assert(!engaged.calls.some((c) => c.method === 'POST'))
  const bob = deps({ user: 'bob' })
  assertEquals((await handleGameDays(req('POST', '/plans/shop/checkout/start', {}), '/plans/shop/checkout/start', bob.d)).status, 403)
})

Deno.test('a production plan starts only when opted in, permitted and approved for this generation', async () => {
  const prod = (approved?: { at: string; generation?: number }) => ({
    ...plan,
    spec: { parameters: { ...plan.spec.parameters, environment: 'prod' } },
    status: { ...plan.status, ...(approved ? { productionApproved: { by: 'lead', ...approved } } : {}) },
  })
  const start = async (o: Parameters<typeof deps>[0]) => {
    const t = deps(o)
    const res = await handleGameDays(req('POST', '/plans/shop/checkout/start', {}), '/plans/shop/checkout/start', t.d)
    return { status: res.status, code: ((await res.json()) as { error?: string; code?: string }), created: t.calls.some((c) => c.method === 'POST') }
  }
  const on = { allowProductionGameDays: 'true' }
  assertEquals((await start({ plan: prod({ at: 'x', generation: 3 }) })).status, 409) // platform has not opted in
  assertEquals((await start({ plan: prod({ at: 'x', generation: 3 }), settings: on, perms: false })).status, 403)
  assertEquals((await start({ plan: prod(), settings: on })).status, 409) // never approved
  const stale = await start({ plan: prod({ at: 'x', generation: 2 }), settings: on })
  assertEquals(stale.status, 409)
  assert(!stale.created)
  const ok = await start({ plan: prod({ at: 'x', generation: 3 }), settings: on })
  assertEquals(ok.status, 201)
  assert(ok.created)
})

Deno.test('abort is Stop with a reason, never Terminate', async () => {
  const { d, calls } = deps({ user: 'anyone' })
  assertEquals((await handleGameDays(req('POST', '/runs/shop/gd-1/abort', {}), '/runs/shop/gd-1/abort', d)).status, 400)
  const res = await handleGameDays(req('POST', '/runs/shop/gd-1/abort', { reason: 'payments paging' }), '/runs/shop/gd-1/abort', d)
  assertEquals(res.status, 200)
  const patch = calls.find((c) => c.method === 'PATCH')!.body as { spec: { shutdown: string }; metadata: { annotations: Record<string, string> } }
  assertEquals(patch.spec.shutdown, 'Stop')
  assert(patch.metadata.annotations['adhar.io/abort-reason'].startsWith('payments paging'))
})

Deno.test('checkpoints: only approvers/owner decide, and the decision is set then resumed', async () => {
  const bob = deps({ user: 'bob' })
  assertEquals((await handleGameDays(req('POST', '/runs/shop/gd-1/checkpoint', { nodeId: 'n1', decision: 'proceed' }), '/runs/shop/gd-1/checkpoint', bob.d)).status, 403)
  const sre = deps({ user: 'sam', groups: ['/sre'] })
  const res = await handleGameDays(req('POST', '/runs/shop/gd-1/checkpoint', { nodeId: 'n1', decision: 'proceed' }), '/runs/shop/gd-1/checkpoint', sre.d)
  assertEquals(res.status, 200)
  const argo = sre.calls.filter((c) => c.who === 'argo')
  assertEquals(argo.map((c) => c.path.split('/').pop()), ['set', 'resume'])
  assertEquals(JSON.parse((argo[0].body as { outputParameters: string }).outputParameters), { decision: 'proceed', note: '', approver: 'sam' })
  // A node that is not a waiting checkpoint is refused.
  assertEquals((await handleGameDays(req('POST', '/runs/shop/gd-1/checkpoint', { nodeId: 'n2', decision: 'proceed' }), '/runs/shop/gd-1/checkpoint', sre.d)).status, 409)
  assertEquals((await handleGameDays(req('POST', '/runs/shop/gd-1/checkpoint', { nodeId: 'n1', decision: 'abort' }), '/runs/shop/gd-1/checkpoint', sre.d)).status, 400)
})

Deno.test('the report is finalized by its owner only, and then refuses edits', async () => {
  const store = memStore()
  const r: GameDayReport = buildReport({ wf: FINISHED, now: '2026-12-01T10:41:00Z' })
  await store.put(REPORT_KIND, r.id, r as unknown as Record<string, unknown>, 'x')
  const path = `/reports/${r.id}`
  const bob = deps({ user: 'bob', store })
  assertEquals((await handleGameDays(req('POST', `${path}/finalize`, {}), `${path}/finalize`, bob.d)).status, 403)
  const ana = deps({ user: 'ana', store })
  assertEquals((await handleGameDays(req('PUT', path, { summary: 'Blameless.' }), path, ana.d)).status, 200)
  assertEquals((await handleGameDays(req('POST', `${path}/finalize`, {}), `${path}/finalize`, ana.d)).status, 200)
  assertEquals((await handleGameDays(req('PUT', path, { summary: 'changed' }), path, ana.d)).status, 409)
  const got = await (await handleGameDays(req('GET', path), path, ana.d)).json()
  assertEquals(got.report.summary, 'Blameless.')
  assertEquals(got.verified, true)
  assertEquals((await handleGameDays(req('POST', `${path}/addenda`, { text: 'later fix' }), `${path}/addenda`, ana.d)).status, 200)
})

Deno.test('safety: engaging needs a reason; the lever and the settings are separate permissions', async () => {
  assertEquals(parseSafety({ safetyLever: 'engaged' }).ok, false)
  assertEquals(parseSafety({ safetyLever: 'engaged', reason: 'incident', by: 'me' }).ok, false)
  const p = parseSafety({ safetyLever: 'engaged', reason: 'incident' })
  assert(p.ok)
  assertEquals(permissionFor(p.value).map((x) => x.resource), ['chaos-safety'])
  const s = parseSafety({ allowProductionGameDays: true })
  assert(s.ok)
  assertEquals(permissionFor(s.value).map((x) => x.resource), ['chaos-settings'])
  assertEquals(settingsPatch(p.value, 'ana', 'T').data, { safetyLever: 'engaged', reason: 'incident', by: 'ana', at: 'T' })
  assertEquals(parseSafety({ blackouts: [{ from: '2026-12-02T00:00:00Z', to: '2026-12-01T00:00:00Z' }] }).ok, false)

  const denied = deps({ perms: false })
  assertEquals((await handleGameDays(req('PUT', '/safety', { safetyLever: 'engaged', reason: 'x' }), '/safety', denied.d)).status, 403)
  assert(!denied.calls.some((c) => c.method === 'PATCH'))
  const ok = deps()
  assertEquals((await handleGameDays(req('PUT', '/safety', { safetyLever: 'engaged', reason: 'incident' }), '/safety', ok.d)).status, 200)
  const patch = ok.calls.find((c) => c.method === 'PATCH')!
  assertEquals(patch.who, 'service')
  assertEquals((patch.body as { data: { by: string } }).data.by, 'ana')
})

Deno.test('start refusal: lever, then blackout', () => {
  assert(startRefusal(readSettings({ safetyLever: 'engaged', reason: 'x' }), 0)?.includes('lever'))
  const b = readSettings({ blackouts: JSON.stringify([{ from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z', reason: 'freeze' }]) })
  assert(startRefusal(b, Date.parse('2026-12-01T12:00:00Z'))?.includes('freeze'))
  assertEquals(startRefusal(b, Date.parse('2026-12-03T00:00:00Z')), null)
})

Deno.test('roles match users and groups case-insensitively, with the oidc: prefix stripped', () => {
  const ps = [{ role: 'owner', user: 'oidc:Ana' }]
  assert(holdsRole(ps, ['owner'], { username: 'ana' }))
  assert(!holdsRole(ps, ['owner'], { username: 'anaa' }))
})
