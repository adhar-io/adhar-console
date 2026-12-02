import { assert, assertEquals } from 'jsr:@std/assert@^1'
import { parseAll } from 'jsr:@std/yaml@^1'
import { POLICY_PACKS } from '../policy-packs.ts'
import { CIS_BASELINE_YAML, SOC2_BASELINE_YAML } from './index.ts'

// Kyverno 1.20 deleted the legacy kyverno.io engine: a kyverno.io ClusterPolicy
// or Policy is stored and enforces and reports NOTHING, and a kyverno.io/v2
// PolicyException exempts nothing. A compliance bundle that ships one is a pack
// that silently does nothing once applied, so every bundle must be made of the
// CEL types of policies.kyverno.io/v1.

const DIR = new URL('./', import.meta.url)

type Doc = {
  apiVersion?: string
  kind?: string
  metadata?: { name?: string }
  spec?: { validationActions?: string[]; failurePolicy?: string }
}

const CEL_KINDS = new Set([
  'ValidatingPolicy',
  'NamespacedValidatingPolicy',
  'ImageValidatingPolicy',
  'NamespacedImageValidatingPolicy',
  'MutatingPolicy',
  'NamespacedMutatingPolicy',
  'GeneratingPolicy',
  'NamespacedGeneratingPolicy',
  'DeletingPolicy',
  'NamespacedDeletingPolicy',
  'PolicyException',
])

function docs(yaml: string): Doc[] {
  return (parseAll(yaml) as unknown[]).filter((d): d is Doc => !!d && typeof d === 'object')
}

/** Every bundle YAML in this directory, so a new bundle is covered without editing this test. */
function bundleFiles(): { file: string; yaml: string }[] {
  const out: { file: string; yaml: string }[] = []
  for (const e of Deno.readDirSync(DIR)) {
    if (e.isFile && e.name.endsWith('.yaml')) {
      out.push({ file: e.name, yaml: Deno.readTextFileSync(new URL(e.name, DIR)) })
    }
  }
  return out.sort((a, b) => a.file.localeCompare(b.file))
}

/** What the console actually hands out: the .yaml files and the strings it downloads/copies. */
function shipped(): { source: string; yaml: string }[] {
  return [
    ...bundleFiles().map((b) => ({ source: b.file, yaml: b.yaml })),
    ...POLICY_PACKS.map((p) => ({
      source: `POLICY_PACKS[${p.id}].bundleYaml`,
      yaml: p.bundleYaml,
    })),
  ]
}

/** A legacy Kyverno object, in any version: kyverno.io/v1 ClusterPolicy/Policy, kyverno.io/v2 PolicyException, … */
function isLegacyKyverno(d: Doc): boolean {
  return (d.apiVersion ?? '').startsWith('kyverno.io/')
}

Deno.test('the compliance bundles are present', () => {
  const files = bundleFiles().map((b) => b.file)
  assert(files.includes('cis-baseline.yaml'), files.join(','))
  assert(files.includes('soc2-baseline.yaml'), files.join(','))
})

Deno.test('no compliance bundle ships a legacy kyverno.io ClusterPolicy, Policy or PolicyException', () => {
  for (const { source, yaml } of shipped()) {
    const all = docs(yaml)
    assert(all.length > 0, `${source} holds no objects`)
    const legacy = all.filter(isLegacyKyverno).map((d) =>
      `${d.apiVersion} ${d.kind} ${d.metadata?.name}`
    )
    assertEquals(legacy, [], `${source} ships legacy Kyverno objects Kyverno 1.20 does not enforce`)
    for (const d of all) {
      assertEquals(
        d.apiVersion,
        'policies.kyverno.io/v1',
        `${source}: ${d.kind} ${d.metadata?.name}`,
      )
      assert(
        CEL_KINDS.has(d.kind ?? ''),
        `${source}: ${d.kind} ${d.metadata?.name} is not a Kyverno CEL type`,
      )
    }
  }
})

Deno.test('the .ts mirrors are byte-identical to the bundle YAML', () => {
  const read = (f: string) => Deno.readTextFileSync(new URL(f, DIR))
  assertEquals(CIS_BASELINE_YAML, read('cis-baseline.yaml'))
  assertEquals(SOC2_BASELINE_YAML, read('soc2-baseline.yaml'))
  for (const p of POLICY_PACKS) assertEquals(p.bundleYaml, read(p.bundleFile), p.id)
})

Deno.test('every pack policy is audit-first and fails open', () => {
  for (const p of POLICY_PACKS) {
    for (const d of docs(p.bundleYaml)) {
      if (d.kind === 'PolicyException') continue
      const who = `${p.id}: ${d.metadata?.name}`
      assertEquals(d.spec?.validationActions, ['Audit'], who)
      assertEquals(d.spec?.failurePolicy, 'Ignore', who)
    }
  }
})

Deno.test('every policy name carries its pack prefix, so a bundle never overwrites a platform policy', () => {
  // The platform ships CEL policies named disallow-privileged-containers,
  // disallow-host-namespaces, restrict-image-registries, disallow-latest-tag and
  // verify-image-signatures; an unprefixed bundle policy of the same kind would
  // replace them (and the CIS and SOC 2 packs would overwrite each other's
  // runAsNonRoot policy).
  const seen = new Map<string, string>()
  for (const p of POLICY_PACKS) {
    const prefix = p.bundleFile.replace(/\.yaml$/, '') + '-'
    for (const d of docs(p.bundleYaml)) {
      const name = d.metadata?.name ?? ''
      assert(name.startsWith(prefix), `${p.id}: ${name} lacks the ${prefix} prefix`)
      assert(name.length <= 63, `${p.id}: ${name} is longer than a label value`)
      const key = `${d.kind}/${name}`
      assert(!seen.has(key), `${key} ships in both ${seen.get(key)} and ${p.id}`)
      seen.set(key, p.id)
    }
  }
})

Deno.test("a pack's controls name exactly the policies its bundle ships", () => {
  // Coverage is matched on the PolicyReport result's `policy`; a control that
  // names a policy the bundle does not ship reads as "no data" forever.
  for (const p of POLICY_PACKS) {
    const shippedNames = docs(p.bundleYaml)
      .filter((d) => d.kind !== 'PolicyException')
      .map((d) => d.metadata?.name ?? '')
      .sort()
    assertEquals([...p.kyvernoPolicies].sort(), shippedNames, `${p.id}: kyvernoPolicies`)
    const controlled = [...new Set(p.controls.map((c) => c.kyvernoPolicy))].sort()
    assertEquals(controlled, shippedNames, `${p.id}: controls`)
  }
})

Deno.test('the legacy check catches every legacy spelling', () => {
  for (
    const legacy of [
      'apiVersion: kyverno.io/v1\nkind: ClusterPolicy\nmetadata: {name: x}\n',
      'apiVersion: kyverno.io/v1\nkind: Policy\nmetadata: {name: x, namespace: y}\n',
      'apiVersion: kyverno.io/v2\nkind: PolicyException\nmetadata: {name: x, namespace: y}\n',
      'apiVersion: kyverno.io/v2beta1\nkind: PolicyException\nmetadata: {name: x, namespace: y}\n',
    ]
  ) {
    assert(docs(legacy).some(isLegacyKyverno), legacy)
  }
  assert(!docs('apiVersion: policies.kyverno.io/v1\nkind: PolicyException\n').some(isLegacyKyverno))
})
