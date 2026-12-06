import { assert, assertEquals } from 'jsr:@std/assert@1'
import { parseAll } from 'jsr:@std/yaml@1'
import { dynamicXrPlural, XR_FAMILIES, XR_SECTIONS } from '@adhar/shell-ui'
import { parseXrd, type XrdInfo, type XrdObject } from './xrds.ts'
import {
  columnHeader,
  columnsFor,
  columnValue,
  formatColumnValue,
  readJsonPath,
  sectionForXrd,
  sectionsOfFamily,
} from './xr-registry.ts'

/**
 * testdata/live-xrds.json and live-models.json were read off the live GCP
 * cluster (kube context `adhar`) on 2026-12-06:
 *
 *   kubectl get xrd -o json             (reduced: names, printer columns, two schema levels)
 *   kubectl get models.platform.adhar.io -A -o json   (trimmed)
 *
 * Refresh them when the control plane gains a kind; the platform-repo test
 * below fails first, so the fixture is never the only thing that knows.
 */
const fixture = (name: string) =>
  JSON.parse(Deno.readTextFileSync(new URL(`./testdata/${name}`, import.meta.url))) as { items: unknown[] }

const liveXrds = (): XrdInfo[] =>
  (fixture('live-xrds.json').items as XrdObject[]).map(parseXrd).filter((x): x is XrdInfo => x !== null)

/**
 * The platform repo's XRD directory: $ADHAR_PLATFORM_DIR, else the workspace
 * layout the two repos are developed in (the platform repo's own
 * console_event_watch_rbac_test.go looks for this repo the same way).
 */
function platformXrdDir(): string | undefined {
  const candidates: string[] = []
  try {
    const env = Deno.env.get('ADHAR_PLATFORM_DIR')
    if (env) candidates.push(`${env.replace(/\/$/, '')}/platform/controlplane/configuration/xrd`)
  } catch { /* no --allow-env */ }
  candidates.push(
    new URL('../../../../../../../Adhar/adhar/platform/controlplane/configuration/xrd', import.meta.url).pathname,
  )
  for (const c of candidates) {
    try {
      if (Deno.statSync(c).isDirectory) return c
    } catch { /* absent */ }
  }
  return undefined
}

function repoXrds(dir: string): Array<{ kind: string; plural: string }> {
  const out: Array<{ kind: string; plural: string }> = []
  for (const e of Deno.readDirSync(dir)) {
    if (!e.isFile || !/\.ya?ml$/.test(e.name)) continue
    for (const doc of parseAll(Deno.readTextFileSync(`${dir}/${e.name}`)) as Array<Record<string, unknown> | null>) {
      if (doc?.kind !== 'CompositeResourceDefinition') continue
      const spec = doc.spec as { group?: string; names?: { kind?: string; plural?: string } }
      if (spec?.group !== 'platform.adhar.io' || !spec.names?.kind || !spec.names.plural) continue
      out.push({ kind: spec.names.kind, plural: spec.names.plural })
    }
  }
  return out.sort((a, b) => a.plural.localeCompare(b.plural))
}

const xrdDir = platformXrdDir()

Deno.test({
  name: 'every XRD the platform repo defines has a curated Adhar Resources page, and every page an XRD',
  ignore: !xrdDir,
  fn() {
    const xrds = repoXrds(xrdDir!)
    assert(xrds.length >= 40, `parsed only ${xrds.length} XRDs from ${xrdDir} — has the layout changed?`)
    const curated = new Set(XR_SECTIONS.map((s) => s.plural))
    const missing = xrds.filter((x) => !curated.has(x.plural)).map((x) => `${x.kind} (${x.plural})`)
    assertEquals(
      missing,
      [],
      `XRDs with no entry in packages/shell-ui/src/xr-sections.ts — they still show, but under a derived category and label: ${missing.join(', ')}`,
    )
    const defined = new Set(xrds.map((x) => x.plural))
    const stale = XR_SECTIONS.filter((s) => !defined.has(s.plural)).map((s) => s.id)
    assertEquals(stale, [], `Adhar Resources pages for kinds no XRD defines: ${stale.join(', ')}`)
  },
})

Deno.test('every kind on the live cluster resolves to a curated page in a real category', () => {
  const xrds = liveXrds()
  assertEquals(xrds.length, 44)
  const families = new Set(XR_FAMILIES.map((f) => f.id))
  for (const x of xrds) {
    const s = sectionForXrd(x)
    assert(families.has(s.family), `${x.kind} → unknown family ${s.family}`)
    assertEquals(dynamicXrPlural(s.id), undefined, `${x.kind} is not curated (got ${s.id})`)
  }
  // The ones the console used to miss, in the category a person looks in.
  const fam = (kind: string) => sectionForXrd(xrds.find((x) => x.kind === kind)!).family
  assertEquals(fam('Model'), 'ai')
  assertEquals(fam('AgentWorkload'), 'ai')
  assertEquals(fam('BatchJob'), 'compute')
  assertEquals(fam('DurableWorker'), 'compute')
  assertEquals(fam('TemporalNamespace'), 'compute')
  assertEquals(fam('Organisation'), 'tenancy')
  assertEquals(fam('Team'), 'tenancy')
  // Every live kind is on exactly one category page.
  const onPages = XR_FAMILIES.flatMap((f) => sectionsOfFamily(f.id, xrds).map((s) => s.plural))
  assertEquals(onPages.length, new Set(onPages).size)
  for (const x of xrds) assert(onPages.includes(x.plural), `${x.kind} is on no category page`)
})

Deno.test('a kind the registry does not know still gets a page, in the category its XRD names', () => {
  const widget = parseXrd({
    metadata: { name: 'inferencepools.platform.adhar.io' },
    spec: {
      group: 'platform.adhar.io',
      names: { kind: 'InferencePool', plural: 'inferencepools', categories: ['adhar', 'ai'] },
      versions: [{ name: 'v1alpha1', served: true, schema: { openAPIV3Schema: { properties: { spec: { properties: { parameters: { properties: { size: { type: 'integer' } } } } } } } } }],
    },
  })!
  const s = sectionForXrd(widget)
  assertEquals(s.id, 'xrd-inferencepools')
  assertEquals(s.family, 'ai')
  assertEquals(s.label, 'Inference Pools')
  const ai = sectionsOfFamily('ai', [...liveXrds(), widget]).map((p) => p.id)
  assertEquals(ai, ['models', 'agent-workloads', 'xrd-inferencepools'])
  // No categories: the kind's name decides; nothing recognisable lands in Compute.
  assertEquals(sectionForXrd({ kind: 'KafkaMirror', plural: 'kafkamirrors' }).family, 'compute')
  assertEquals(sectionForXrd({ kind: 'EventStream', plural: 'eventstreams' }).family, 'messaging')
})

Deno.test('Models list their served names, engine, phase and node — from status, else spec', () => {
  const model = liveXrds().find((x) => x.kind === 'Model')!
  const cols = columnsFor(model)
  assertEquals(cols.map((c) => c.header), ['Served names', 'Engine', 'Task', 'Phase', 'Node', 'Gateway'])
  const models = fixture('live-models.json').items as Array<{ metadata: { name: string; namespace: string } }>
  assertEquals(models.map((m) => `${m.metadata.namespace}/${m.metadata.name}`).sort(), [
    'adhar-system/embedding',
    'adhar-system/fast',
    'adhar-system/qwen4',
  ])
  const qwen = models.find((m) => m.metadata.name === 'qwen4')!
  const row = Object.fromEntries(cols.map((c) => [c.header, formatColumnValue(columnValue(qwen, c))]))
  assertEquals(row['Served names'], 'local/qwen4, local/default')
  assertEquals(row.Engine, 'llamacpp')
  assertEquals(row.Phase, 'Serving')
  assertEquals(row.Gateway, 'registered')
  assert(row.Node.startsWith('adhar-worker-models-0'), row.Node)
  // A Model still being composed has no status yet: the spec says what it will serve.
  const starting = { spec: { parameters: { servedNames: ['local/new'], engine: 'auto' } }, status: {} }
  assertEquals(formatColumnValue(columnValue(starting, cols[0])), 'local/new')
  assertEquals(formatColumnValue(columnValue(starting, cols[1])), 'auto')
})

Deno.test('other kinds get their printer columns, minus what the list already shows', () => {
  const xrds = liveXrds()
  const headers = (kind: string) => columnsFor(xrds.find((x) => x.kind === kind)!).map((c) => c.header)
  assertEquals(headers('BatchJob'), ['Schedule', 'Scheduler', 'Last Success', 'Held'])
  // READY (a condition) duplicates the Status column; it is dropped.
  assertEquals(headers('DurableWorker'), ['Application', 'Queue'])
  assertEquals(headers('TemporalNamespace'), ['Namespace', 'Provisioned', 'Interpreter'])
  // Age is the list's own column.
  assertEquals(headers('Secret'), ['Type', 'Encrypted', 'Last Rotated'])
  assertEquals(headers('Function'), ['URL', 'Revision'])
  assertEquals(headers('Database'), [])
  // `status.ready` named Ready is the same fact as the Status column.
  assertEquals(headers('AgentWorkload'), ['Namespace', 'Environment', 'Models'])
  // Any column that reads a condition repeats Status/Synced, whatever it is called.
  const healthy = {
    kind: 'Gadget',
    plural: 'gadgets',
    printerColumns: [
      { name: 'Healthy', jsonPath: ".status.conditions[?(@.type=='Ready')].status" },
      { name: 'Wide', jsonPath: '.status.wide', priority: 1 },
      { name: 'Size', jsonPath: '.spec.parameters.size' },
    ],
  }
  assertEquals(columnsFor(healthy).map((c) => c.header), ['Size'])
})

Deno.test('readJsonPath covers the kubectl forms XRDs use', () => {
  const obj = {
    spec: { parameters: { schedule: { cron: '0 * * * *' } } },
    status: { conditions: [{ type: 'Synced', status: 'True' }, { type: 'Ready', status: 'False' }], names: ['a', 'b'] },
  }
  assertEquals(readJsonPath(obj, '.spec.parameters.schedule.cron'), '0 * * * *')
  assertEquals(readJsonPath(obj, ".status.conditions[?(@.type=='Ready')].status"), 'False')
  assertEquals(readJsonPath(obj, '.status.names[1]'), 'b')
  assertEquals(readJsonPath(obj, '{.status.names}'), ['a', 'b'])
  assertEquals(readJsonPath(obj, '.status.missing.deeper'), undefined)
  assertEquals(readJsonPath(obj, '.status..names'), undefined)
  assertEquals(formatColumnValue(true), 'Yes')
  assertEquals(columnHeader('Last-Success'), 'Last Success')
  assertEquals(columnHeader('ENGINE'), 'Engine')
})
