import { assert, assertEquals } from 'jsr:@std/assert@1'
import {
  KYVERNO_POLICY_GVRS,
  kyvernoModeSpec,
  kyvernoPolicyBackground,
  kyvernoPolicyGVR,
  kyvernoPolicyMode,
  kyvernoPolicyReady,
  kyvernoPolicyRules,
  LEGACY_KYVERNO_POLICY_GVRS,
} from './cel.ts'
import { toPolicy } from './index.ts'

// Kyverno 1.20 deleted the legacy engine: a kyverno.io ClusterPolicy enforces
// nothing, and what Kyverno enforces are the CEL types of policies.kyverno.io.
// The console's policy views list these; a view still reading clusterpolicies
// shows an empty (or a stale, inert) library on a guarded cluster.

Deno.test('the console lists the CEL policy types Kyverno enforces, not the legacy ones', () => {
  const resources = KYVERNO_POLICY_GVRS.map((g) => `${g.resource}.${g.group}/${g.version}`)
  assertEquals(resources.length, 10)
  for (const r of resources) assert(r.endsWith('.policies.kyverno.io/v1'), r)
  for (const kind of ['ValidatingPolicy', 'ImageValidatingPolicy', 'MutatingPolicy', 'GeneratingPolicy', 'DeletingPolicy']) {
    assertEquals(kyvernoPolicyGVR(kind)?.namespaced, false, kind)
    assertEquals(kyvernoPolicyGVR(`Namespaced${kind}`)?.namespaced, true, `Namespaced${kind}`)
  }
  assert(!KYVERNO_POLICY_GVRS.some((g) => g.group === 'kyverno.io'), 'a legacy kind is listed as enforced')
  assertEquals(LEGACY_KYVERNO_POLICY_GVRS.map((g) => g.resource), ['clusterpolicies', 'policies'])
})

const validating = {
  apiVersion: 'policies.kyverno.io/v1',
  kind: 'ValidatingPolicy',
  metadata: { name: 'baseline-require-limits', annotations: { 'policies.kyverno.io/severity': 'medium', 'policies.kyverno.io/category': 'Best Practices' } },
  spec: {
    validationActions: ['Deny'],
    evaluation: { background: { enabled: false } },
    matchConstraints: { resourceRules: [{ apiGroups: [''], apiVersions: ['v1'], operations: ['CREATE', 'UPDATE'], resources: ['pods'] }] },
    validations: [
      { expression: "object.spec.containers.all(c, has(c.resources))", message: 'CPU limits are required' },
      { expression: 'true', messageExpression: "'memory'" },
    ],
  },
  status: { conditionStatus: { ready: true } },
}

Deno.test('a CEL ValidatingPolicy reads as Enforce, with its validations as its rules', () => {
  assertEquals(kyvernoPolicyMode(validating), 'Enforce')
  assertEquals(kyvernoPolicyMode({ spec: { validationActions: ['Audit', 'Warn'] } }), 'Audit')
  assertEquals(kyvernoPolicyBackground(validating), false)
  assertEquals(kyvernoPolicyBackground({ spec: {} }), true)
  assertEquals(kyvernoPolicyReady(validating), true)
  assertEquals(kyvernoPolicyReady({ status: {} }), undefined)
  const rules = kyvernoPolicyRules(validating)
  assertEquals(rules.map((r) => [r.name, r.action, r.message]), [
    ['validation 1', 'validate', 'CPU limits are required'],
    ['validation 2', 'validate', "'memory'"],
  ])
  assertEquals(rules[0].kinds, ['pods'])
  const p = toPolicy(validating, 'ValidatingPolicy')
  assertEquals([p.kind, p.validationFailureAction, p.background, p.ready, p.severity, p.rules.length], ['ValidatingPolicy', 'Enforce', false, true, 'medium', 2])
})

Deno.test('mutating, image and deleting policies say what they do', () => {
  assertEquals(kyvernoPolicyRules({ kind: 'MutatingPolicy', spec: { mutations: [{ patchType: 'ApplyConfiguration', applyConfiguration: { expression: 'Object{}' } }] } }).map((r) => [r.action, r.expression]), [['mutate', 'Object{}']])
  assertEquals(kyvernoPolicyRules({ kind: 'ImageValidatingPolicy', spec: { validations: [{ expression: 'true' }] } })[0].action, 'verifyImages')
  assertEquals(kyvernoPolicyRules({ kind: 'DeletingPolicy', spec: { conditions: [{ expression: 'true' }] } })[0].action, 'delete')
  assertEquals(kyvernoPolicyMode({ spec: { mutations: [] } }), 'Audit')
})

Deno.test('Audit ⇄ Enforce writes validationActions, never validationFailureAction, on a CEL policy', () => {
  assertEquals(kyvernoModeSpec(validating, 'Audit').validationActions, ['Audit'])
  assertEquals(kyvernoModeSpec({ apiVersion: 'policies.kyverno.io/v1', spec: { validationActions: ['Audit'] } }, 'Enforce').validationActions, ['Deny'])
  // Warn survives Audit, and is dropped for Deny (the CRD refuses Deny + Warn).
  assertEquals(kyvernoModeSpec({ apiVersion: 'policies.kyverno.io/v1', spec: { validationActions: ['Audit', 'Warn'] } }, 'Audit').validationActions, ['Audit', 'Warn'])
  assertEquals(kyvernoModeSpec({ apiVersion: 'policies.kyverno.io/v1', spec: { validationActions: ['Audit', 'Warn'] } }, 'Enforce').validationActions, ['Deny'])
  assert(!('validationFailureAction' in kyvernoModeSpec(validating, 'Enforce')))
  // A legacy object keeps its own field.
  assertEquals(kyvernoModeSpec({ apiVersion: 'kyverno.io/v1', spec: { validationFailureAction: 'Audit' } }, 'Enforce').validationFailureAction, 'Enforce')
})

Deno.test('a legacy ClusterPolicy still reads correctly where one remains', () => {
  const legacy = {
    spec: { validationFailureAction: 'Enforce', background: false, rules: [{ name: 'check', match: { any: [{ resources: { kinds: ['Pod'] } }] }, validate: { message: 'm' } }] },
    status: { conditions: [{ type: 'Ready', status: 'False' }] },
  }
  assertEquals([kyvernoPolicyMode(legacy), kyvernoPolicyBackground(legacy), kyvernoPolicyReady(legacy)], ['Enforce', false, false])
  assertEquals(kyvernoPolicyRules(legacy).map((r) => [r.name, r.action, r.kinds]), [['check', 'validate', ['Pod']]])
})

// Every console read of Kyverno policies goes through KYVERNO_POLICY_GVRS. A view
// that names the legacy resource itself is the bug this migration fixed: it
// reads a library Kyverno 1.20 does not enforce. (The legacy GVRs live only in
// cel.ts, where they are labelled as such.)
Deno.test('no console view reads kyverno.io clusterpolicies / policies as its policy list', async () => {
  const root = new URL('../../../../', import.meta.url)
  const offenders: string[] = []
  // A legacy policy GVR or REST path: kyverno.io/v1 (v2 is PolicyException), or the resource name itself.
  const legacy = /group:\s*'kyverno\.io',\s*version:\s*'v1'|\/apis\/kyverno\.io\/v1\/|resource:\s*'clusterpolicies'/
  async function walk(dir: URL, rel: string) {
    for await (const e of Deno.readDir(dir)) {
      if (['node_modules', 'dist', '.output', '.vinxi', 'generated'].includes(e.name)) continue
      const path = `${rel}${e.name}`
      if (e.isDirectory) {
        await walk(new URL(`${e.name}/`, dir), `${path}/`)
      } else if (/\.(ts|tsx)$/.test(e.name) && !/_test\.tsx?$/.test(e.name) && path !== 'packages/api-clients/src/kyverno/cel.ts') {
        const text = await Deno.readTextFile(new URL(e.name, dir))
        for (const line of text.split('\n')) if (legacy.test(line)) offenders.push(`${path}: ${line.trim()}`)
      }
    }
  }
  for (const top of ['packages/', 'modules/', 'apps/console/app/']) await walk(new URL(top, root), top)
  assertEquals(offenders, [])
})
