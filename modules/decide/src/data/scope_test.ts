import { assertEquals } from 'jsr:@std/assert@1'
import { decideMatcher, namespaceInScope } from './scope.ts'

// The live platform organisation (2027-01-02): projects `adhar` (Platform Team)
// and `pariksha`; platform packages name no project (''); `acme-web` is another
// organisation's.
const projects = [
  { slug: 'adhar', xrName: 'adhar', argoProject: 'adhar' },
  { slug: 'pariksha', xrName: 'pariksha', argoProject: 'pariksha' },
]
const base = { project: '', ready: true, org: 'adhar', orgProjectNames: new Set(['adhar', 'pariksha']) }
const seen = (m: { matches(p: string): boolean }) => ['adhar', 'pariksha', '', 'acme-web'].filter((p) => m.matches(p))

Deno.test('no team: the organisation and the platform\'s own, never another organisation', () => {
  const m = decideMatcher({ ...base, filtering: false, projects })
  assertEquals([m.inScope, seen(m)], [null, ['adhar', 'pariksha', '']])
  // A tenant organisation: its projects by any of their names; not the platform's.
  const acme = decideMatcher({ ...base, filtering: false, org: 'acme', orgProjectNames: new Set(['acme-web']), projects: [{ slug: 'web', xrName: 'acme-web', argoProject: 'acme-web' }] })
  assertEquals([acme.matches('web'), acme.matches('acme-web'), acme.matches(''), acme.matches('adhar')], [true, true, false, false])
  // Not known yet: everything, so nothing blanks.
  assertEquals(seen(decideMatcher({ ...base, filtering: false, ready: false, projects: [] })).length, 4)
})

Deno.test('a team: its projects; the Platform Team also the platform\'s own', () => {
  const platform = decideMatcher({ ...base, filtering: true, projects: [projects[0]], platformTeam: true })
  assertEquals(seen(platform), ['adhar', ''])
  const pariksha = decideMatcher({ ...base, filtering: true, projects: [projects[1]], platformTeam: false })
  assertEquals(seen(pariksha), ['pariksha'])
  assertEquals([...pariksha.inScope!], ['pariksha'])
  // A tenant team's project named by its control-plane name still counts.
  const web = decideMatcher({ ...base, filtering: true, org: 'acme', projects: [{ slug: 'web', xrName: 'acme-web', argoProject: 'acme-web' }] })
  assertEquals([web.matches('acme-web'), web.matches('web'), web.matches('')], [true, true, false])
})

Deno.test('?project= is that one project only', () => {
  assertEquals(seen(decideMatcher({ ...base, project: 'pariksha', filtering: false, projects })), ['pariksha'])
})

Deno.test('the scope hook and DORA runs use the matcher', async () => {
  const scope = await Deno.readTextFile(new URL('./scope.ts', import.meta.url))
  assertEquals(/const \{ inScope, matches \} = decideMatcher\(\{/.test(scope) && /^\s+matches,$/m.test(scope), true)
  const dora = await Deno.readTextFile(new URL('./dora.ts', import.meta.url))
  assertEquals(/if \(!scope\.inScope\) return !p \|\| scope\.matches\(p\)/.test(dora), true)
})

Deno.test('cost: no team keeps every namespace but other organisations\'; a team keeps its projects\' only', () => {
  const foreign = new Set(['acme', 'acme-shop-dev'])
  const all = { inScope: null, matches: () => true, foreign }
  assertEquals(['adhar-system', 'pariksha-dev', 'acme-shop-dev', 'acme'].map((n) => namespaceInScope(all, n)), [true, true, false, false])
  const team = { inScope: new Set(['pariksha']), matches: (p: string) => p === 'pariksha', foreign }
  assertEquals(['pariksha-dev', 'adhar-system', 'adhar-dev'].map((n) => namespaceInScope(team, n)), [true, false, false])
  // A selection never counts the platform's namespaces, whatever the matcher accepts.
  assertEquals(namespaceInScope({ inScope: new Set(['adhar']), matches: () => true, foreign }, 'adhar-system'), false)
})

Deno.test('Cost and Spend count through keepNamespace', async () => {
  const read = (f: string) => Deno.readTextFile(new URL(f, import.meta.url))
  const [overview, spend, scope] = await Promise.all([read('../views/overview.tsx'), read('../views/spend.tsx'), read('./scope.ts')])
  if (!overview.includes('const keep = scope.keepNamespace') || !overview.includes('.filter((r) => keep(r.key))')) throw new Error('Cost no longer scoped')
  if (!spend.includes("const kept = dim === 'label' ? rows : rows.filter((r) => scope.keepNamespace(nsOf(r)))") || !spend.includes('return all.filter((r) => keep(r.namespace))')) throw new Error('Spend no longer scoped')
  if (!scope.includes('keepNamespace: (ns: string) => namespaceInScope({ inScope, matches, foreign }, ns)')) throw new Error('scope no longer passes the foreign namespaces')
})
