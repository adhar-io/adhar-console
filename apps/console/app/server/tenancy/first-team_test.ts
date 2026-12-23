/**
 * Moving an organisation from its old first team ("Core Team", slug `core`) to
 * today's ("Platform Team", slug `platform`). A slug carries access and project
 * ownership, so what is pinned is the order (nobody is ever in neither team,
 * no Project ever names a team that is gone), that an interrupted move
 * finishes, and everything that must be left alone.
 */
import { assertEquals } from 'jsr:@std/assert@1'
import type { DeclaredXr, XrManifest } from '../control-plane.ts'
import { FakeKeycloak } from '../workspace/testing/fake-keycloak.ts'
import { MemoryDb } from '../workspace/testing/memory-store.ts'
import { KIND, type ProjectDoc, type TeamDoc } from '../workspace/store.ts'
import { type FirstTeamDeps, moveFormerFirstTeam, resetFirstTeamMemo } from './first-team.ts'
import { deleteGiteaTeam, type GiteaApi } from './gitea-membership.ts'

const T = 'gamma-a1b2c'
const CORE = {
  slug: 'core',
  name: 'Core Team',
  description: 'The first team of Gamma Corp. Rename it, or add more in Settings → Teams.',
  createdAt: '2026-12-20T07:18:45Z',
}
const project = (slug: string, extra: Record<string, unknown> = {}) => ({
  slug,
  name: slug === 'gamma' ? 'Gamma Corp' : 'Web Shop',
  description: `About ${slug}.`,
  tenantId: T,
  teams: ['core'],
  giteaOrg: 'gamma',
  argoProject: slug,
  harborProject: 'gamma',
  xrName: slug === 'gamma' ? 'gamma' : `gamma-${slug}`,
  environments: slug === 'gamma' ? ['dev', 'test', 'prod'] : ['dev', 'prod'],
  createdAt: '2026-12-20T07:18:45Z',
  ...extra,
})

function setup(opts: { team?: Partial<typeof CORE>; projects?: ReturnType<typeof project>[] } = {}) {
  resetFirstTeamMemo()
  const kc = new FakeKeycloak()
  const db = new MemoryDb()
  const ann = kc.addUser({ username: 'ann@gamma.test' })
  const ben = kc.addUser({ username: 'ben@gamma.test' })
  for (const u of [ann, ben]) kc.join(u, 'ws-team-gamma.core')
  db.put(T, KIND.team, 't-first', { ...CORE, ...opts.team })
  const projects = opts.projects ?? [project('gamma'), project('web')]
  projects.forEach((p, i) => db.put(T, KIND.project, `p-${i}`, p))
  const xrs = projects.map((p): DeclaredXr => ({
    name: p.xrName,
    uid: p.xrName,
    createdAt: p.createdAt,
    byConsole: true,
    deleting: false,
    synced: true,
    parameters: { name: p.xrName, organisation: 'gamma', team: p.teams[0] },
  }))
  const log: string[] = []
  const applied: XrManifest[] = []
  let failing = ''
  const step = (what: string) => {
    if (what === failing) return { ok: false, status: 500, detail: 'no' }
    log.push(what)
    return { ok: true, status: 200, detail: 'ok' }
  }
  const client = kc.client()
  const deps: FirstTeamDeps = {
    kc: client,
    projectXrs: () => Promise.resolve(xrs),
    applyXr: (m) => {
      // A Project may only change hands once everybody is in the new team.
      if (m.kind === 'Project') assertEquals(kc.membersOf('ws-team-gamma.platform').sort(), [ann, ben].sort())
      const out = step(`apply ${m.kind}/${m.metadata.name}`)
      if (out.ok) {
        applied.push(m)
        const x = xrs.find((x) => m.kind === 'Project' && x.name === m.metadata.name)
        if (x) x.parameters = { ...x.parameters, team: m.spec.parameters.team }
      }
      return Promise.resolve(out)
    },
    deleteConsoleXr: (m) => {
      assertEquals(xrs.filter((x) => x.parameters.team === 'core' && x.parameters.organisation === 'gamma'), [], 'no Project still names the old team')
      return Promise.resolve(step(`delete ${m.kind}/${m.metadata.name}`))
    },
    deleteGiteaTeam: (org, team) => {
      const out = step(`gitea ${org}/${team}`)
      return out.ok ? Promise.resolve() : Promise.reject(new Error('gitea is down'))
    },
    invalidate: (u) => void log.push(`forget ${u === ann ? 'ann' : 'ben'}`),
  }
  const teams = () => db.all<TeamDoc>(T, KIND.team).map((d) => [d.id, d.data.slug, d.data.name])
  const owners = () => db.all<ProjectDoc>(T, KIND.project).map((d) => d.data.teams)
  const run = (now = 0) => moveFormerFirstTeam('gamma', db.store(T), deps, now)
  return { kc, db, deps, xrs, log, applied, ann, ben, teams, owners, run, fail: (w: string) => (failing = w) }
}

/**
 * The log with each run of "forget" lines sorted: who is forgotten, and that it
 * happens last, is the contract; the order Keycloak lists a group's members in
 * (random ids here) is not.
 */
function settled(log: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < log.length;) {
    let j = i
    while (j < log.length && log[j].startsWith('forget ')) j++
    if (j > i) {
      out.push(...log.slice(i, j).sort())
      i = j
    } else out.push(log[i++])
  }
  return out
}

const DONE = [
  'apply Team/gamma-platform',
  'apply Project/gamma',
  'apply Project/gamma-web',
  'delete Team/gamma-core',
  'gitea gamma/core',
  'forget ann',
  'forget ben',
]

Deno.test('the old first team becomes platform: people, projects, then the old one goes', async () => {
  const h = setup()
  await h.run()
  assertEquals(settled(h.log), DONE)
  // The same record, so whoever has the team selected keeps it.
  assertEquals(h.teams(), [['t-first', 'platform', 'Platform Team']])
  assertEquals(h.owners(), [['platform'], ['platform']])
  assertEquals(h.kc.membersOf('ws-team-gamma.platform').sort(), [h.ann, h.ben].sort())
  assertEquals(await h.deps.kc!.findGroup('ws-team-gamma.core'), null)
  const [team, home, web] = h.applied
  assertEquals([team.spec.parameters.name, team.spec.parameters.organisation, team.spec.parameters.displayName], ['platform', 'gamma', 'Platform Team'])
  // Each Project says what its creator said, or server-side apply would drop it.
  assertEquals(home.spec.parameters, { name: 'gamma', organisation: 'gamma', team: 'platform', description: 'About gamma.' })
  assertEquals(home.metadata.annotations, undefined)
  assertEquals([web.spec.parameters.team, (web.spec.parameters.environments as Array<{ name: string }>).map((e) => e.name)], ['platform', ['dev', 'prod']])
  assertEquals(web.metadata.annotations, { 'adhar.io/display-name': 'Web Shop' })
  await h.run(10 * 60_000)
  assertEquals(settled(h.log), DONE, 'once')
})

Deno.test('a move that fails anywhere keeps the old team findable and finishes later', async () => {
  for (const at of ['apply Team/gamma-platform', 'apply Project/gamma', 'apply Project/gamma-web', 'delete Team/gamma-core', 'gitea gamma/core']) {
    const h = setup()
    h.fail(at)
    await h.run()
    assertEquals(h.teams(), [['t-first', 'core', 'Core Team']], at)
    assertEquals(h.kc.membersOf('ws-team-gamma.core').length, 2, `${at}: nobody lost the old group`)
    h.fail('')
    const before = h.log.length
    await h.run(30_000)
    assertEquals(h.log.length, before, `${at}: not hammered within the minute`)
    // Meanwhile the sweep that records declared teams recorded the new one.
    if (at === 'apply Project/gamma') h.db.put(T, KIND.team, 't-swept', { slug: 'platform', name: 'Platform Team', createdAt: '2026-12-20T08:00:00Z' })
    await h.run(61_000)
    assertEquals(h.teams(), [[at === 'apply Project/gamma' ? 't-swept' : 't-first', 'platform', 'Platform Team']], at)
    assertEquals(h.owners(), [['platform'], ['platform']], at)
    assertEquals(h.kc.membersOf('ws-team-gamma.platform').sort(), [h.ann, h.ben].sort(), at)
    assertEquals(await h.deps.kc!.findGroup('ws-team-gamma.core'), null, at)
  }
})

Deno.test('a team somebody made theirs, or one the console cannot move, is left whole', async () => {
  const untouched = async (h: ReturnType<typeof setup>, why: string) => {
    const before = [h.teams(), h.owners()]
    await h.run()
    assertEquals([h.teams(), h.owners()], before, why)
    assertEquals(h.log, [], why)
    assertEquals(h.kc.writes().length, 0, why)
  }
  await untouched(setup({ team: { name: 'Engine Room' } }), 'renamed')
  await untouched(setup({ team: { description: 'Builds the core.' } }), 'described')
  await untouched(setup({ team: { slug: 'kernel' } }), 'another slug')

  const own = setup()
  own.db.put(T, KIND.team, 't-own', { slug: 'platform', name: 'Our Platform', createdAt: '2026-01-01T00:00:00Z' })
  await untouched(own, 'it already has a platform team of its own')

  const foreign = setup()
  foreign.xrs[1].byConsole = false
  await untouched(foreign, 'a Project declared by somebody else')
  const unrecorded = setup()
  unrecorded.xrs.push({ ...unrecorded.xrs[0], name: 'gamma-x', parameters: { name: 'gamma-x', organisation: 'gamma', team: 'core' } })
  await untouched(unrecorded, 'a Project the console has no record of')
  const going = setup()
  going.xrs[0].deleting = true
  await untouched(going, 'a Project being deleted')

  const blind = setup()
  blind.deps.projectXrs = () => Promise.resolve(null)
  await untouched(blind, 'the cluster cannot say')
  const noKc = setup()
  noKc.deps.kc = null
  await untouched(noKc, 'no Keycloak')

  const platform = setup()
  await moveFormerFirstTeam('adhar', platform.db.store(T), platform.deps)
  assertEquals(platform.log, [], 'the stack declares the platform organisation\'s team')
})

Deno.test('another organisation\'s core team is not this one\'s business', async () => {
  const h = setup()
  h.xrs.push({ ...h.xrs[0], name: 'delta', byConsole: false, parameters: { name: 'delta', organisation: 'delta', team: 'core' } })
  await h.run()
  assertEquals(settled(h.log), DONE)
})

Deno.test('renamed by hand to today\'s default name, it still moves', async () => {
  const h = setup({ team: { name: 'Platform Team' } })
  await h.run()
  assertEquals(h.teams(), [['t-first', 'platform', 'Platform Team']])
})

Deno.test('two page loads at once share one move', async () => {
  const h = setup()
  await Promise.all([h.run(), h.run()])
  assertEquals(settled(h.log), DONE)
})

Deno.test('deleting a Gitea team: that team only, absent is fine, a failure is said', async () => {
  const calls: string[] = []
  const gitea = (status: number): GiteaApi => (path, init) => {
    const method = init?.method ?? 'GET'
    calls.push(`${method} ${path}`)
    if (method === 'DELETE') return Promise.resolve(new Response(null, { status }))
    return Promise.resolve(path.startsWith('/orgs/gamma/') ? Response.json([{ id: 7, name: 'Owners' }, { id: 8, name: 'core' }]) : new Response('', { status: 404 }))
  }
  await deleteGiteaTeam('gamma', 'core', gitea(204))
  assertEquals(calls.filter((c) => c.startsWith('DELETE')), ['DELETE /teams/8'])
  await deleteGiteaTeam('gamma', 'cor', gitea(204))
  await deleteGiteaTeam('nowhere', 'core', gitea(204))
  await deleteGiteaTeam('gamma', 'core', null)
  assertEquals(calls.filter((c) => c.startsWith('DELETE')).length, 1)
  await deleteGiteaTeam('gamma', 'core', gitea(404))
  assertEquals(await deleteGiteaTeam('gamma', 'core', gitea(500)).then(() => 'ok', (e) => e.message), 'deleting the Gitea team gamma/core answered HTTP 500')
})
