import { assert, assertEquals } from 'jsr:@std/assert@1'
import type { k8s } from '@adhar/api-clients'
import type { Entity } from './catalog.ts'
import { applicationEntities } from './catalog-custom-apps.ts'
import { applicationsOfOrg, catalogScope, orgProjects, ownershipOf, projectOfApplication, projectOfRepo, projectOfWorkload, teamCatalog } from './catalog-ownership.ts'

// Every organisation and team showed the same services: the catalog listed
// every Application XR on the cluster and never read the switcher (2026-12-19).

const app = (name: string, project?: string, repo?: string, labels?: Record<string, string>): k8s.Generic =>
  ({ metadata: { name, namespace: 'adhar-system', labels }, spec: { parameters: { ...(project === undefined ? {} : { project }), source: { repoURL: repo } } } }) as unknown as k8s.Generic
const entity = (name: string, extra: Partial<Entity> = {}): Entity =>
  ({ apiVersion: 'backstage.io/v1alpha1', kind: 'Component', metadata: { name }, spec: {}, ...extra }) as Entity
const names = (es: readonly Entity[]) => es.map((e) => e.metadata.name)

const ADHAR = orgProjects([
  { project: 'adhar', teams: ['platform'], namespaces: ['adhar', 'dev', 'test', 'prod'] },
  { project: 'adhar-shop', teams: ['payments', 'web'], namespaces: ['adhar-shop', 'adhar-shop-dev'] },
  { project: 'adhar-lab', teams: [], namespaces: ['adhar-lab'] },
])
const ANVITA = orgProjects([{ project: 'pariksha', teams: ['pariksha'], namespaces: ['pariksha', 'pariksha-dev'] }])
const XRS = [
  app('reactapp', 'adhar', 'https://gitea.example.com/adhar/reactapp.git'),
  app('checkout', 'adhar-shop', 'https://gitea.example.com/adhar/shop-mono.git'),
  app('exam', 'pariksha', 'https://gitea.example.com/anvita/exam.git'),
]
const catalogOf = (team: string, p: typeof ADHAR) => names(teamCatalog(applicationEntities(applicationsOfOrg(XRS, p), []), team, p).entities)

Deno.test('a team sees the services of its projects, and only those', () => {
  assertEquals(catalogOf('platform', ADHAR), ['reactapp'])
  assertEquals(catalogOf('payments', ADHAR), ['checkout'])
  assertEquals(catalogOf('web', ADHAR), ['checkout'])
  assertEquals(catalogOf('pariksha', ANVITA), ['exam'])
})

Deno.test('a team that owns nothing sees nothing, not the organisation', () => {
  const r = teamCatalog(applicationEntities(applicationsOfOrg(XRS, ADHAR), []), 'research', ADHAR)
  assertEquals([r.entities.length, r.otherTeams], [0, 2])
})

Deno.test('another organisation is never listed, also with no team selected', () => {
  assertEquals(catalogOf('', ANVITA), ['exam'])
  assertEquals(catalogOf('', ADHAR), ['reactapp', 'checkout'])
  // A team of the same name in another organisation is another team.
  const other = orgProjects([{ project: 'beta', teams: ['platform'], namespaces: ['beta'] }])
  assertEquals(catalogOf('platform', other), [])
})

Deno.test('an Application without a project is in the platform’s, as the control plane reads it', () => {
  assertEquals(projectOfApplication(app('a')), 'adhar')
  assertEquals(projectOfApplication(app('a', 'default')), 'adhar')
  assertEquals(projectOfApplication(app('a', undefined, undefined, { 'adhar.io/project': 'shop' })), 'shop')
  assertEquals(projectOfApplication(app('a', 'web', undefined, { 'adhar.io/project': 'shop' })), 'web')
})

Deno.test('a workload is the project’s whose namespace it runs in; a foreign one has none', () => {
  const wl = (namespace: string, labels?: Record<string, string>) => ({ metadata: { name: 'x', namespace, labels } })
  assertEquals(projectOfWorkload(wl('dev'), ADHAR), 'adhar')
  assertEquals(projectOfWorkload(wl('adhar-shop-dev'), ADHAR), 'adhar-shop')
  assertEquals(projectOfWorkload(wl('pariksha-dev'), ADHAR), undefined)
  // The namespace is the platform's; a label is anyone's.
  assertEquals(projectOfWorkload(wl('dev', { 'adhar.io/project': 'adhar-shop' }), ADHAR), 'adhar')
  assertEquals(projectOfWorkload(wl('custom', { 'adhar.io/project': 'adhar-shop' }), ADHAR), 'adhar-shop')
  assertEquals(projectOfWorkload(wl('custom', { 'adhar.io/project': 'pariksha' }), ADHAR), undefined)
})

Deno.test('a repository is the project’s whose Application is built from it', () => {
  const apps = applicationsOfOrg(XRS, ADHAR)
  assertEquals(projectOfRepo({ name: 'shop-mono', full_name: 'adhar/shop-mono' }, apps, ADHAR), 'adhar-shop')
  assertEquals(projectOfRepo({ name: 'Reactapp', full_name: 'adhar/Reactapp' }, apps, ADHAR), 'adhar')
  assertEquals(projectOfRepo({ name: 'adhar-shop', full_name: 'adhar/adhar-shop' }, apps, ADHAR), 'adhar-shop')
  assertEquals(projectOfRepo({ name: 'notes', full_name: 'adhar/notes' }, apps, ADHAR), undefined)
  // Same repository name in another organisation: not that application's source.
  const clash = [app('portal', 'adhar-shop', 'https://gitea.example.com/other/notes.git')]
  assertEquals(projectOfRepo({ name: 'notes', full_name: 'adhar/notes' }, clash, ADHAR), undefined)
  for (const url of ['git@gitea.example.com:adhar/notes.git', 'http://gitea-http.adhar-system.svc.cluster.local:3000/adhar/notes', 'ssh://git@h:22/adhar/notes.git']) {
    assertEquals(projectOfRepo({ name: 'notes', full_name: 'adhar/notes' }, [app('portal', 'adhar-shop', url)], ADHAR), 'adhar-shop', url)
  }
})

// Every freshly requested repository was reported as belonging to no team until
// its first push and Application, though its request names the project (2026-12-26).
Deno.test('a repository is the project’s its Repository request names, until an Application says otherwise', () => {
  const request = (name: string, organisation: string, project: string, cloneURL?: string): k8s.Generic =>
    ({ metadata: { name, namespace: 'adhar-system' }, spec: { parameters: { organisation, project } }, status: cloneURL ? { cloneURL } : {} }) as unknown as k8s.Generic
  const requests = [
    request('scoring', 'anvita', 'pariksha', 'http://gitea-http.adhar-system.svc.cluster.local:3000/anvita/scoring.git'),
    request('drafts', 'anvita', 'pariksha'),
    request('notes', 'other', 'pariksha'),
    request('stray', 'anvita', 'not-ours'),
  ]
  const of = (name: string, org = 'anvita', apps: k8s.Generic[] = []) =>
    projectOfRepo({ name, full_name: `${org}/${name}` }, apps, ANVITA, requests)
  assertEquals(of('scoring'), 'pariksha')
  assertEquals(of('Drafts'), 'pariksha', 'no clone URL yet: by organisation and name')
  // Another organisation's request does not claim a repository of the same name.
  assertEquals(of('notes'), undefined)
  // A project that is not the organisation's own is not taken on a request's word.
  assertEquals(of('stray'), undefined)
  // The Application built from it decides.
  assertEquals(of('scoring', 'anvita', [app('scoring', 'elsewhere')]), 'elsewhere')
  // Without requests, as before.
  assertEquals(projectOfRepo({ name: 'scoring', full_name: 'anvita/scoring' }, [], ANVITA), undefined)
})

Deno.test('the project decides ownership; a declared owner speaks only for what no project owns', () => {
  const owned = entity('a', { project: 'adhar', spec: { owner: 'group:payments' } as Entity['spec'] })
  assertEquals(ownershipOf(owned, 'platform', ADHAR), 'mine')
  assertEquals(ownershipOf(owned, 'payments', ADHAR), 'other')
  for (const owner of ['group:payments', 'group:default/payments', 'payments', 'Payments']) {
    assertEquals(ownershipOf(entity('b', { spec: { owner } as Entity['spec'] }), 'payments', ADHAR), 'mine', owner)
    assertEquals(ownershipOf(entity('b', { spec: { owner } as Entity['spec'] }), 'platform', ADHAR), 'other', owner)
  }
  // Part of a name is not the name.
  assertEquals(ownershipOf(entity('b', { spec: { owner: 'group:payments-eu' } as Entity['spec'] }), 'payments', ADHAR), 'other')
  // A project with no team falls back to the declared owner.
  assertEquals(ownershipOf(entity('c', { project: 'adhar-lab', spec: { owner: 'group:web' } as Entity['spec'] }), 'web', ADHAR), 'mine')
})

Deno.test('a service nobody owns is in no team’s list, and is reported', () => {
  const r = teamCatalog([entity('stray'), entity('a', { project: 'adhar' })], 'platform', ADHAR)
  assertEquals([names(r.entities), names(r.unowned)], [['a'], ['stray']])
  assertEquals(teamCatalog([entity('stray')], '', ADHAR).entities.length, 1)
})

Deno.test('nothing is listed until it is known whose services are whose', () => {
  const owners = [{ project: 'adhar', teams: ['platform'], namespaces: ['adhar'] }]
  assertEquals(catalogScope('platform', { isPending: true, error: null }).state, 'pending')
  assertEquals(catalogScope('', { isPending: true, error: null }).state, 'pending')
  assertEquals(catalogScope('platform', { isPending: false, error: new Error('x') }).state, 'failed')
  // No team and no projects (a personal tenant, no database): nothing to narrow by.
  const none = catalogScope('', { isPending: false, error: new Error('x') })
  assert(none.state === 'ready' && none.projects === null)
  // The last answer outlives a failed refresh.
  assertEquals(catalogScope('platform', { data: owners, isPending: false, error: new Error('x') }).state, 'ready')
})
