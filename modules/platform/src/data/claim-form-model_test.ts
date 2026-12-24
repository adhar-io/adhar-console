import { assert, assertEquals } from 'jsr:@std/assert@^1'
import { tryParseYaml } from '@adhar/utils'
import { toYaml } from './manifest-yaml.ts'
import {
  defaultNamespaceFor,
  labelsToText,
  platformNamespaceProblem,
  textToLabels,
  withOptionalHints,
  formFromManifest,
  linkedNameField,
  mergeUnder,
  objectNameFor,
  TENANCY_NAMESPACE,
  valuesFromInputs,
} from './claim-form-model.ts'
import { parseXrd, type XrdObject } from './xrds.ts'

const XRDS = (JSON.parse(await Deno.readTextFile(new URL('./testdata/live-xrds.json', import.meta.url))) as { items: XrdObject[] }).items
const infos = XRDS.map(parseXrd).filter((x): x is NonNullable<typeof x> => x !== null)
const info = (kind: string) => infos.find((i) => i.kind === kind)!

/*
 * The provisioning form showed a Team two "Name *" inputs — metadata.name and
 * spec.parameters.name — and the dry run refused the one people filled:
 * `Team.platform.adhar.io "my-team" is invalid: spec.parameters.name:
 * Required value` (2026-12-25).
 */
Deno.test('claim form: every kind whose inputs carry a name has ONE name, and the object name derives from it', () => {
  const withName = infos.filter((i) => i.fields.some((f) => f.key === 'name'))
  assert(withName.length >= 10, `expected the tenancy and workload kinds, got ${withName.map((i) => i.kind)}`)
  for (const i of withName) {
    const f = linkedNameField(i.fields)
    assert(f, `${i.kind}: its name input must be the form's name`)
    assertEquals(f!.key, 'name')
  }
  // Team names are unique inside an organisation; every Team shares adhar-system.
  assertEquals(objectNameFor('Team', { name: 'platform', organisation: 'acme' }), 'acme-platform')
  assertEquals(objectNameFor('Team', { name: 'platform', organisation: '' }), 'platform')
  assertEquals(objectNameFor('Organisation', { name: 'acme' }), 'acme')
  assertEquals(objectNameFor('Project', { name: 'shop', organisation: 'acme' }), 'shop')
  assertEquals(objectNameFor('Team', { name: '', organisation: 'acme' }), '', 'an empty name is the placeholder, not half a name')
  // Cut to what a Kubernetes name allows, never ending in a separator.
  const long = objectNameFor('Team', { name: 'x'.repeat(70), organisation: 'acme' })
  assert(long.length <= 63 && !long.endsWith('-'), long)
})

Deno.test('claim form: a kind with no name input keeps metadata.name as its only name', () => {
  for (const i of infos.filter((x) => !x.fields.some((f) => f.key === 'name'))) {
    assertEquals(linkedNameField(i.fields), undefined, i.kind)
  }
  // A parent reference called `name` is not the object's name.
  assertEquals(linkedNameField([{ key: 'name', label: 'Name', type: 'select', optionsFromKind: 'Team' }]), undefined)
})

/*
 * A Team created from the form in `dev` (the page's namespace) was accepted by
 * the apiserver and then refused by its composition — `team "my-team" must be
 * created in namespace adhar-system, not "dev"` — leaving a ReconcileError
 * that composed nothing (2026-12-25).
 */
Deno.test('claim form: platform-only kinds are fixed to adhar-system and refused anywhere else before apply', () => {
  for (const kind of ['Organisation', 'Team', 'AuthStack', 'BackupPolicy', 'CostTracker', 'GitOps', 'Logging', 'Network']) {
    assertEquals(defaultNamespaceFor(kind, { listNamespace: 'dev', activeNamespace: 'x' }), TENANCY_NAMESPACE, kind)
    assert(platformNamespaceProblem(kind, 'dev')?.includes('adhar-system'), kind)
    assertEquals(platformNamespaceProblem(kind, TENANCY_NAMESPACE), null, kind)
  }
  // Project and Cluster default there, but their compositions accept other namespaces.
  for (const kind of ['Project', 'Cluster']) {
    assertEquals(defaultNamespaceFor(kind, { listNamespace: 'dev' }), TENANCY_NAMESPACE, kind)
    assertEquals(platformNamespaceProblem(kind, 'dev'), null, kind)
  }
  assertEquals(platformNamespaceProblem('Database', 'dev'), null)
})

Deno.test('claim form: tenancy kinds default to adhar-system, everything else to where you are working', () => {
  for (const kind of ['Organisation', 'Team', 'Project']) {
    assertEquals(defaultNamespaceFor(kind, { listNamespace: 'shop-dev', activeNamespace: 'x' }), TENANCY_NAMESPACE, kind)
  }
  assertEquals(defaultNamespaceFor('Database', { listNamespace: 'shop-dev', activeNamespace: 'x', projectNamespaces: ['p'] }), 'shop-dev')
  assertEquals(defaultNamespaceFor('Database', { activeNamespace: 'x', projectNamespaces: ['p'] }), 'x')
  assertEquals(defaultNamespaceFor('Database', { projectNamespaces: ['', 'shop'] }), 'shop')
  assertEquals(defaultNamespaceFor('Database'), 'default')
})

Deno.test('claim form: a Team read from YAML fills the form and carries what the form cannot show', () => {
  const team = info('Team')
  assert(team.parametersMode)
  const doc = {
    metadata: { name: 'acme-platform', namespace: 'adhar-system', labels: { 'adhar.io/organisation': 'acme' } },
    spec: {
      parameters: { name: 'platform', organisation: 'acme', displayName: 'Platform Team', futureField: { a: 1 } },
      compositionSelector: { matchLabels: { provider: 'local' } },
      writeConnectionSecretToRef: { name: 'x' },
    },
  }
  const r = formFromManifest('Team', team.fields, true, doc)
  assertEquals(r.name, 'acme-platform')
  assertEquals(r.namespace, 'adhar-system')
  assertEquals(r.values.name, 'platform')
  assertEquals(r.values.organisation, 'acme')
  assertEquals(r.values.displayName, 'Platform Team')
  assertEquals(r.matchLabels, { provider: 'local' })
  assertEquals(r.nameOverridden, false, 'acme-platform is what the form derives')
  assertEquals(r.extras.metadata, { labels: { 'adhar.io/organisation': 'acme' } })
  assertEquals(r.extras.spec, { parameters: { futureField: { a: 1 } }, writeConnectionSecretToRef: { name: 'x' } })
  // The source document is not modified by reading it.
  assertEquals((doc.spec.parameters as Record<string, unknown>).name, 'platform')

  // Rebuilt from the form plus extras, the inputs come back whole.
  const rebuilt = mergeUnder({ parameters: { name: 'platform', organisation: 'acme', displayName: 'Platform Team' } }, r.extras.spec)
  assertEquals(rebuilt.parameters, doc.spec.parameters)
  assertEquals(rebuilt.writeConnectionSecretToRef, { name: 'x' })

  const custom = formFromManifest('Team', team.fields, true, { ...doc, metadata: { name: 'ops' } })
  assertEquals(custom.nameOverridden, true, 'a metadata.name the form would not derive is an override')
})

Deno.test('claim form: a key deleted in the YAML stays deleted in the form', () => {
  const fields = [
    { key: 'size', label: 'Size', type: 'text' as const, default: 'small' },
    { key: 'ha', label: 'HA', type: 'boolean' as const, default: true },
    { key: 'tags', label: 'Tags', type: 'json' as const },
    { key: 'opts', label: 'Options', type: 'json' as const, default: '{"a":1}' },
  ]
  assertEquals(valuesFromInputs(fields, {}), { size: '', ha: true, tags: '', opts: '' })
  assertEquals(valuesFromInputs(fields, { size: 'large', ha: false, tags: ['a'], opts: { b: 2 } }), { size: 'large', ha: false, tags: '[\n  "a"\n]', opts: '{\n  "b": 2\n}' })
})

Deno.test('claim form: what the form built wins over what the YAML carried', () => {
  assertEquals(mergeUnder({ parameters: { name: 'b' } }, { parameters: { name: 'a', keep: 1 } }), { parameters: { name: 'b', keep: 1 } })
  assertEquals(mergeUnder({ a: 1 }, undefined), { a: 1 })
})

Deno.test('claim form: labels round-trip between the form and metadata.labels', () => {
  assertEquals(textToLabels('a=1\n  b = two \n# note\nbroken\n=x'), { a: '1', b: 'two' })
  assertEquals(labelsToText({ a: '1', b: 'two' }), 'a=1\nb=two')
  assertEquals(textToLabels(labelsToText({ 'adhar.io/team': 'platform' })), { 'adhar.io/team': 'platform' })
})

/* The YAML shows every input the form does; uncommenting one sets it. */
Deno.test('claim form: unset optional inputs are listed in the YAML, and uncommenting one fills the form', () => {
  const team = info('Team')
  const values = { name: 'platform', organisation: 'acme', displayName: '', description: '' } as Record<string, string | boolean>
  const doc = { apiVersion: 'platform.adhar.io/v1alpha1', kind: 'Team', metadata: { name: 'acme-platform', namespace: 'adhar-system' }, spec: { parameters: { name: 'platform', organisation: 'acme' } } }
  const yaml = withOptionalHints(toYaml(doc), team.fields, values, true)
  const optional = team.fields.filter((f) => !f.required && f.type !== 'boolean' && !f.key.includes('.'))
  assert(optional.length > 0)
  for (const f of optional) assert(new RegExp(`^ {4}# ${f.key}: `, 'm').test(yaml), `${f.key} missing from\n${yaml}`)
  // No input appears twice: a set input is not hinted again.
  for (const f of team.fields) assert((yaml.match(new RegExp(`^ {4}(# )?${f.key}: `, 'gm')) ?? []).length <= 1, `${f.key} twice in\n${yaml}`)
  // Comments change nothing the apiserver receives.
  const parsed = tryParseYaml(yaml)
  assert(parsed.ok)
  assertEquals(parsed.value, doc)
  // Uncomment displayName and read it back.
  const edited = yaml.replace(/^ {4}# displayName: ""\s*(#.*)?$/m, '    displayName: "Platform Team"')
  const back = tryParseYaml(edited)
  assert(back.ok, edited)
  const r = formFromManifest('Team', team.fields, true, back.value as never)
  assertEquals(r.values.displayName, 'Platform Team')
  // An inputs block rendered as {} gets no hints (a key under it would not parse).
  const empty = toYaml({ ...doc, spec: { parameters: {} } })
  assertEquals(withOptionalHints(empty, team.fields, {}, true), empty)
})

Deno.test('claim form: for every kind, the hinted YAML parses to exactly the manifest', () => {
  for (const i of infos) {
    const required = Object.fromEntries(i.fields.filter((f) => f.required).map((f) => [f.key, 'x']))
    const inputs = Object.keys(required).length ? required : { placeholder: 'x' }
    const doc = { apiVersion: `${i.group}/${i.version}`, kind: i.kind, metadata: { name: 'n', namespace: 'ns' }, spec: i.parametersMode ? { parameters: inputs } : inputs }
    const yaml = withOptionalHints(toYaml(doc), i.fields, required, i.parametersMode)
    const parsed = tryParseYaml(yaml)
    assert(parsed.ok, `${i.kind}: ${yaml}`)
    assertEquals(parsed.value, doc, i.kind)
  }
})

/*
 * A required object or list input started as an empty JSON box, and the dry
 * run refused Application (`source.repoURL: Required value`), GitOps, BatchJob,
 * GameDay, Model and Table (2026-12-25). Each now starts as the skeleton of
 * what it must hold.
 */
Deno.test('claim form: every required object or list input starts with what it must hold', () => {
  const src = (XRDS.find((x) => x.spec.names.kind === 'Application')!.spec.versions[0].schema!.openAPIV3Schema!.properties!.spec.properties!.parameters.properties!.source)
  assert(src?.required?.includes('repoURL'))
  for (const i of infos) {
    for (const f of i.fields.filter((x) => x.required && x.type === 'json')) {
      if (f.default === undefined) continue
      const v = JSON.parse(String(f.default))
      assert(typeof v === 'object' && v !== null, `${i.kind}.${f.key}`)
    }
  }
  const app = info('Application').fields.find((f) => f.key === 'source')!
  assert(app.required && typeof app.default === 'string', 'Application.source has a skeleton')
  assert('repoURL' in JSON.parse(app.default as string), app.default as string)
  assert(app.help?.includes('repoURL'), 'its help names the required keys')
})
