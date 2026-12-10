import { assert, assertEquals, assertStringIncludes } from 'jsr:@std/assert@^1.0.0'
import { parse } from '../doc.ts'
import { argoToDurable, type ConvertReport, convertDocument, durableToArgo, reportOk } from './convert.ts'

/**
 * The Convert dialog's rules are adhar's `durable/convert.go`; these are
 * `convert_test.go`'s cases, one for one, over the same shared vectors.
 */

interface Vector {
  name: string
  spec: Record<string, unknown>
  ok: boolean
}
const vectors: Vector[] = JSON.parse(Deno.readTextFileSync(new URL('./testdata/validate-v1.json', import.meta.url))).validate
const paths = (ds: ConvertReport['refused']) => ds.map((d) => `${d.path}: ${d.message}`).join('\n')

Deno.test('the common subset round-trips unchanged (Temporal → Argo → Temporal is JSON-equal)', () => {
  let cases = 0
  for (const v of vectors) {
    if (!v.ok) continue
    const { spec: argo, report } = durableToArgo(v.spec)
    if (report.refused.length) continue
    assert(!('contract' in argo), `${v.name}: the Argo document kept contract`)
    const { spec: back, report: rep2 } = argoToDurable(argo)
    assert(reportOk(rep2), `${v.name}: does not convert back cleanly:\n${paths(rep2.refused)}\n${paths(rep2.invalid)}`)
    assertEquals(back, v.spec, `${v.name}: round trip changed the document`)
    cases++
  }
  assert(cases >= 8, `only ${cases} round-trip cases`)
})

Deno.test('Argo-only fields are refused by path, never dropped', () => {
  let n = 0
  for (const v of vectors) {
    if (!v.name.startsWith('argo only:')) continue
    const argo = structuredClone(v.spec)
    delete argo.contract
    const { spec, report } = argoToDurable(argo)
    assert(report.refused.length > 0 && paths(report.refused).includes('Argo only'), `${v.name}: not refused (${paths(report.invalid)})`)
    assertEquals(spec, v.spec, `${v.name}: the refused field was removed from the document shown`)
    n++
  }
  assert(n >= 15, `only ${n} Argo-only vectors`)
  // Run-level Argo settings are refused too, not carried as unknown fields.
  const { report } = argoToDurable({
    entrypoint: 'main',
    ttlStrategy: { secondsAfterCompletion: 60 },
    templates: [{ name: 'main', suspend: { duration: '1m' } }],
  })
  assertStringIncludes(paths(report.refused), 'spec.ttlStrategy: Argo only')
})

Deno.test('an Argo when is not translated', () => {
  const { report } = argoToDurable({
    entrypoint: 'main',
    templates: [
      {
        name: 'main',
        dag: { tasks: [{ name: 'a', template: 's' }, { name: 'b', template: 's', depends: 'a', when: '{{tasks.a.outputs.result}} == ok' }] },
      },
      { name: 's', suspend: { duration: '1m' } },
    ],
  })
  const got = paths(report.refused)
  assertStringIncludes(got, 'tasks[1].when')
  assertStringIncludes(got, 'rewrite it')
})

Deno.test('Temporal-only fields are refused, by path', () => {
  const { report } = durableToArgo({
    contract: 1,
    entrypoint: 'main',
    defaults: { timeout: '1h' },
    signals: [{ name: 'go' }],
    schedules: [{ name: 'nightly', cron: '0 2 * * *' }],
    templates: [
      {
        name: 'main',
        dag: {
          maxParallel: 2,
          tasks: [
            { name: 'a', template: 's', compensate: { template: 's' } },
            { name: 'b', workflowRef: { name: 'other' } },
            { name: 'c', workflow: { type: 'T', taskQueue: 'q' } },
            { name: 'd', template: 's', depends: 'a', when: "tasks.a.phase == 'Succeeded'" },
          ],
        },
      },
      { name: 's', http: { url: 'https://example.com', outputs: { body: true } } },
      { name: 'w', signal: { name: 'go' } },
    ],
  })
  const got = paths(report.refused)
  for (
    const want of [
      'spec.defaults:',
      'spec.signals:',
      'spec.schedules:',
      'dag.maxParallel:',
      'tasks[0].compensate:',
      'tasks[1].workflowRef:',
      'tasks[2].workflow:',
      'tasks[3].when:',
      'templates[1].http.outputs:',
      'templates[2].signal:',
    ]
  ) assertStringIncludes(got, want)
})

Deno.test('stated differences are noted', () => {
  const req = { requests: { cpu: '10m' } }
  const { report } = argoToDurable({
    entrypoint: 'main',
    templates: [
      {
        name: 'main',
        dag: {
          tasks: [
            { name: 'a', template: 'build' },
            { name: 'b', template: 'echo', depends: 'a', arguments: { parameters: [{ name: 'v', value: '{{tasks.a.outputs.result}}' }] } },
          ],
        },
      },
      {
        name: 'build',
        retryStrategy: { limit: '{{workflow.parameters.retries}}' },
        container: { image: 'busybox:1.36', command: ['sh', '-c', 'echo 1 > /tmp/v'], resources: req },
        outputs: { parameters: [{ name: 'v', valueFrom: { path: '/tmp/v' } }] },
      },
      {
        name: 'echo',
        inputs: { parameters: [{ name: 'v' }] },
        container: { image: 'busybox:1.36', command: ['echo', '{{inputs.parameters.v}}'], resources: req },
      },
    ],
    arguments: { parameters: [{ name: 'retries', value: '2' }] },
  })
  assertEquals(report.refused, [])
  const notes = paths(report.notes)
  for (
    const want of [
      'retryStrategy.limit: an expression limit is resolved ONCE',
      'outputs.parameters: output parameters are read by the platform wrapper',
      'LAST 3 KiB',
    ]
  ) assertStringIncludes(notes, want)
})

Deno.test('an Argo templateRef converts to a delegation with a note; the approval does not', () => {
  const { report } = argoToDurable({
    entrypoint: 'main',
    templates: [{
      name: 'main',
      dag: {
        tasks: [
          { name: 'chaos', templateRef: { name: 'adhar-gameday-steps', template: 'pod-delete', clusterScope: true } },
          {
            name: 'gate',
            templateRef: { name: 'adhar-steps', template: 'approval', clusterScope: true },
            arguments: { parameters: [{ name: 'approvers', value: 'ops' }] },
          },
        ],
      },
    }],
  })
  assert(reportOk(report), `refused ${paths(report.refused)} invalid ${paths(report.invalid)}`)
  const notes = paths(report.notes)
  assertStringIncludes(notes, 'tasks[0].templateRef: a templateRef runs as its own Argo Workflow')
  assert(!notes.includes('tasks[1].templateRef'), notes)
})

/* ─────────────── the document: three lines change, the rest is the same text ─────────────── */

const ARGO = `# Nightly report
apiVersion: argoproj.io/v1alpha1
kind: WorkflowTemplate
metadata:
  name: report
  namespace: shop-dev
spec:
  entrypoint: main # where it starts
  templates:
    - name: main
      dag:
        tasks:
          - name: a
            template: step
    - name: step
      container:
        image: busybox:1.36
        command: ["true"]
        resources: {requests: {cpu: 10m}}
`

Deno.test('a WorkflowTemplate converts by changing apiVersion and kind and adding contract — comments kept', () => {
  const r = convertDocument(parse(ARGO), 'temporal')
  assertEquals(r.blocked, undefined)
  assert(reportOk(r.report), paths(r.report.invalid))
  assertEquals(
    r.text,
    ARGO.replace('apiVersion: argoproj.io/v1alpha1', 'apiVersion: workflows.adhar.io/v1alpha1')
      .replace('kind: WorkflowTemplate', 'kind: DurableWorkflow')
      .replace('spec:\n  entrypoint', 'spec:\n  contract: 1\n  entrypoint'),
  )
  const back = convertDocument(parse(r.text!), 'argo')
  assertEquals(back.report.refused, [])
  assertEquals(back.text, ARGO, 'Argo → Temporal → Argo is the same text')
})

Deno.test('a refused field blocks the conversion and stays in the text shown', () => {
  const src = ARGO.replace('      container:', '      serviceAccountName: builder\n      container:')
  const r = convertDocument(parse(src), 'temporal')
  assertStringIncludes(paths(r.report.refused), 'spec.templates[1].serviceAccountName: Argo only')
  assert(!reportOk(r.report))
  assertStringIncludes(r.text!, 'serviceAccountName: builder')
})

Deno.test('only a WorkflowTemplate converts; a CronWorkflow says what to do instead', () => {
  const cron = convertDocument(parse(ARGO.replace('kind: WorkflowTemplate', 'kind: CronWorkflow')), 'temporal')
  assertStringIncludes(cron.blocked!, 'spec.schedules')
  assertEquals(cron.text, undefined)
  const wrongWay = convertDocument(parse(ARGO), 'argo')
  assertStringIncludes(wrongWay.blocked!, 'Only a DurableWorkflow')
})
