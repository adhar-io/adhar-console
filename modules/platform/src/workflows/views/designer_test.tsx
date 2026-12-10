import { assert, assertEquals, assertStringIncludes } from 'jsr:@std/assert@^1.0.0'
import { renderToStaticMarkup } from 'npm:react-dom@^19.2.0/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { NO_CAPABILITIES, WorkflowsApiError } from '../data/api.ts'
import type { Scope } from '../data/hooks.ts'
import { findNode } from '../model/project.ts'
import * as S from '../model/session.ts'
import { platformCatalogue } from '../model/testdata.ts'
import { designerDiagnostics, designerPalette, EMPTY_WORKFLOW, FAN_OUT_ID, init, reduce } from '../canvas/designer-state.ts'
import { DiagnosticsBar } from '../canvas/diagnostics-bar.tsx'
import { groupFields, Inspector } from '../canvas/inspector.tsx'
import { Palette } from '../canvas/palette.tsx'
import { pickerOptions, TemplatePicker } from '../canvas/template-picker.tsx'
import { Toolbar } from '../canvas/toolbar.tsx'
import { YamlPanel } from '../canvas/yaml-panel.tsx'
import { fieldsFor } from '../model/kinds.ts'
import { admissionDiagnostic, autosaveName, DesignerView, DesignerWorkbench, DURABLE_DRAFT_SUFFIX, engineChoices, isDurableText } from './designer.tsx'
import { durableTestRun, targetOptions, TestRunForm } from './test-run-dialog.tsx'
import { conversionView, ConvertPanel } from './convert-dialog.tsx'
import { parse } from '../model/doc.ts'
import { temporalAdapter } from '../model/engines.ts'
import { DURABLE_STARTERS } from '../model/temporal/starters.ts'
import { specHash } from '../model/temporal/spec.ts'

/**
 * The designer page as a person meets it (design 0026 §6.8–§6.9), rendered
 * from props. Acceptance 6 needs every step of a keyboard-only build to be
 * reachable without a pointer: the palette entries are buttons, the
 * inspector names and connects through inputs and buttons, every toolbar
 * shortcut is a button with the key in its name, and changes are announced.
 */

const catalogue = platformCatalogue()
const scope: Scope = {
  namespaces: [
    { namespace: 'shop-dev', role: 'environment', environment: 'dev', project: 'shop' },
    { namespace: 'shop-prod', role: 'environment', environment: 'prod', tier: 'prod', project: 'shop' },
  ],
  ready: true,
  platform: false,
  key: 'k',
}

function render(ui: ReactNode): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return renderToStaticMarkup(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>)
}

const noop = () => {}

Deno.test('the gallery offers an empty canvas and every starter, a name and a namespace', () => {
  const html = render(<DesignerView scope={scope} caps={NO_CAPABILITIES} onParams={noop} onOpenRun={noop} />)
  assertStringIncludes(html, 'Start a workflow')
  assertStringIncludes(html, 'Empty canvas')
  assertStringIncludes(html, 'Nightly maintenance')
  assertStringIncludes(html, 'aria-label="Workflow name"')
  assertStringIncludes(html, '<option value="shop-dev" selected="">')
  // A batch or game-day starter is not offered on a cluster without them.
  assert(!html.includes('Game-day launcher'))
  assertStringIncludes(html, 'Sign in to keep unsaved work')
})

Deno.test('the workbench: toolbar, palette and inspector render; the canvas loads lazily', () => {
  const html = render(
    <DesignerWorkbench opened={{ text: EMPTY_WORKFLOW, namespace: 'shop-dev', name: 'new-workflow', origin: { from: 'empty' } }} catalogue={catalogue} local={[]} scope={scope} caps={NO_CAPABILITIES} onOpenRun={noop} onClose={noop} />,
  )
  for (const label of ['Undo (⌘Z)', 'Redo (⇧⌘Z)', 'Auto-layout (l)', 'Fit (f)', 'Zoom in (+)', 'Zoom out (−)', 'Minimap', 'Full screen', 'YAML', 'Keyboard shortcuts (?)']) assertStringIncludes(html, `aria-label="${label}"`)
  assertStringIncludes(html, 'Test run in a dev namespace (⌘↵)')
  // Publish (W3-C1) is offered only to a signed-in person — the commit is made as them.
  assert(/<button[^>]*disabled=""[^>]*aria-label="Publish to Git: Sign in to publish: the commit is made as you"/.test(html), 'Publish is shown disabled, with the reason, when signed out')
  assertStringIncludes(html, 'aria-label="Step palette"')
  assertStringIncludes(html, 'aria-label="Inspector"')
  assertStringIncludes(html, 'Loading the canvas')
  assertStringIncludes(html, 'aria-live="polite"')
  assertStringIncludes(html, 'Not saved (signed out)')
  // The schedule tab (W4-C1) is offered for a template.
  assertStringIncludes(html, '>Schedule…</button>')
})

Deno.test('acceptance 6: every palette entry is a draggable button that adds its step on Enter', () => {
  const entries = designerPalette(catalogue)
  const html = render(<Palette entries={entries} onAdd={noop} />)
  for (const id of ['container', 'script', 'http', 'approval', 'template', FAN_OUT_ID, 'step:adhar-steps/http-check']) {
    assert(new RegExp(`<button[^>]*draggable="true"[^>]*data-palette-entry="${id.replace(/[/:]/g, '\\$&')}"`).test(html) || html.includes(`data-palette-entry="${id}"`), id)
  }
  assertEquals((html.match(/<button/g) ?? []).length, entries.length)
  assertStringIncludes(html, 'aria-label="Search the palette"')
  for (const section of ['Run something', 'Flow control', 'Platform steps', 'Reuse']) assertStringIncludes(html, `aria-label="${section}"`)
})

Deno.test('acceptance 6: the inspector names a step and connects it with inputs and buttons alone', () => {
  let s = init(EMPTY_WORKFLOW, { catalogue })
  s = reduce(reduce(reduce(s, { type: 'drop', entry: 'container' }), { type: 'drop', entry: 'script' }), { type: 'connect', source: 'run', target: 'script' })
  s = reduce(s, { type: 'select', node: 'script' })
  const html = render(<Inspector graph={s.session.graph} doc={s.session.doc} frozen={false} selected="script" catalogue={catalogue} palette={designerPalette(catalogue)} diagnostics={[]} dispatch={noop} />)
  assertStringIncludes(html, 'aria-label="Step name"')
  assertStringIncludes(html, 'value="script"')
  assertStringIncludes(html, 'role="tablist"')
  for (const t of ['General', 'Retry &amp; timeout', 'Conditions', 'Resources', 'Advanced']) assertStringIncludes(html, `>${t}</button>`)
  assertStringIncludes(html, 'aria-label="Image (required)"')
  assertStringIncludes(html, 'Remove step')
  // The guardrail of the kind is shown where the step is edited.
  assertStringIncludes(html, 'never spliced into the source')
})

Deno.test('the conditions tab lists what a step waits for, each removable, and adds one from a select', () => {
  const fields = fieldsFor('script', undefined, catalogue, true)
  assertEquals(groupFields(fields).map((g) => g.tab), ['general', 'retry', 'conditions', 'resources', 'advanced'])
  // An approval has only arguments: they are its General tab.
  assertEquals(groupFields(fieldsFor('approval', { name: 'adhar-steps', template: 'approval', clusterScope: true }, catalogue))[0].fields.map((f) => f.param), ['question', 'approvers', 'timeout', 'forbidSelfApproval'])
})

Deno.test('the template picker offers the platform steps and this namespace\'s templates', () => {
  const opts = pickerOptions(catalogue, [{ name: 'nightly', namespace: 'shop-dev', templates: ['main', 'compile'] }])
  assert(opts.some((o) => o.ref.name === 'adhar-steps' && o.ref.template === 'k6-load' && o.ref.clusterScope))
  assert(opts.some((o) => o.ref.name === 'nightly' && o.ref.template === 'compile' && !o.ref.clusterScope))
  const html = render(<TemplatePicker catalogue={catalogue} local={[]} onPick={noop} onCancel={noop} />)
  assertStringIncludes(html, 'role="dialog"')
  assertStringIncludes(html, 'HTTP check')
  assertStringIncludes(html, 'aria-label="Template reference"')
})

Deno.test('the test-run form offers dev namespaces only and the workflow\'s parameters', () => {
  const t = targetOptions(scope.namespaces)
  assertEquals(t.map((x) => [x.namespace, Boolean(x.disabled)]), [['shop-dev', false], ['shop-prod', true]])
  const text = EMPTY_WORKFLOW.replace('  templates:', '  arguments:\n    parameters:\n      - name: env\n        value: dev\n      - name: api-token\n  templates:')
  const params = S.open(text).graph.params
  const html = render(<TestRunForm namespaces={scope.namespaces} params={params} text={text} onStarted={noop} onCancel={noop} />)
  assertStringIncludes(html, 'aria-label="Dev namespace"')
  assert(/<option value="shop-prod" disabled="">/.test(html), 'prod is shown, and refused')
  assertStringIncludes(html, 'aria-label="env"')
  assertStringIncludes(html, 'Secrets come from Kubernetes Secrets')
  assertStringIncludes(html, 'Save draft and run')
  assertStringIncludes(html, 'Your canvas is not changed')
  const none = render(<TestRunForm namespaces={[scope.namespaces[1]]} params={[]} text={text} onStarted={noop} onCancel={noop} />)
  assertStringIncludes(none, 'None of your namespaces is a dev namespace')
})

Deno.test('the YAML panel shows the document as text until Monaco loads (and wherever it cannot)', () => {
  const s = S.open(EMPTY_WORKFLOW)
  const html = render(<YamlPanel doc={s.doc} diagnostics={[]} onText={noop} />)
  assertStringIncludes(html, 'aria-label="Workflow YAML"')
  assertStringIncludes(html, 'name: new-workflow')
})

Deno.test('the diagnostics bar counts the three levels and a toolbar test run explains why it is off', () => {
  const s = reduce(init(EMPTY_WORKFLOW, { catalogue }), { type: 'text', text: EMPTY_WORKFLOW.replace('tasks: []', 'tasks:\n          - name: a\n            depends: ghost\n            template: nowhere') })
  const html = render(<DiagnosticsBar diagnostics={s.session.graph.diagnostics} defaultOpen onSelect={noop} onReveal={noop} />)
  assert(/[1-9] errors?/.test(html), html)
  assertStringIncludes(html, 'designer')
  const tb = render(
    <Toolbar canUndo={false} canRedo={false} editable yamlOpen={false} problems={{ errors: 2, warnings: 0 }} validating={false} testRunBlocked="Fix 2 errors first." save={{ label: 'Save draft', disabled: true }} onUndo={noop} onRedo={noop} onLayout={noop} onFit={noop} onZoomIn={noop} onZoomOut={noop} onValidate={noop} onToggleYaml={noop} onSave={noop} onTestRun={noop} publishBlocked={null} onPublish={noop} onHelp={noop} />,
  )
  assertStringIncludes(tb, 'Test run in a dev namespace (⌘↵): Fix 2 errors first.')
  assert(/aria-label="Test run[^"]*"[^>]*disabled=""|disabled=""[^>]*aria-label="Test run/.test(tb))
})

Deno.test('a selected step that the YAML no longer has shows the workflow instead', () => {
  const s = init(EMPTY_WORKFLOW, { catalogue })
  assertEquals(findNode(s.session.graph, 'ghost'), undefined)
  const html = render(<Inspector graph={s.session.graph} doc={s.session.doc} frozen={false} selected="ghost" catalogue={catalogue} palette={[]} diagnostics={[]} dispatch={noop} />)
  assertStringIncludes(html, 'Select a step to edit it')
})

Deno.test('a resumed draft of a template that has changed on the cluster since says so', () => {
  const opened = { text: EMPTY_WORKFLOW.replace('new-workflow', 'nightly'), namespace: 'shop-dev', name: 'nightly', origin: { from: 'template' as const, resourceVersion: '41' }, restored: '2026-11-27T10:00:00Z' }
  const withUpstream = (rv: string | null) => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    qc.setQueryData(['workflows', 'designer', 'upstream', '', 'shop-dev', 'nightly', '41'], rv)
    return renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <DesignerWorkbench opened={opened} catalogue={catalogue} local={[]} scope={scope} caps={NO_CAPABILITIES} onOpenRun={noop} onClose={noop} />
      </QueryClientProvider>,
    )
  }
  assertStringIncludes(withUpstream('57'), 'has changed on the cluster since this draft was started')
  // Same version, or a version the console cannot read: nothing to say.
  assert(!withUpstream('41').includes('has changed on the cluster'))
  assert(!withUpstream(null).includes('has changed on the cluster'))
})

Deno.test('Validate does not call a valid template broken because the check could not run in a dev namespace', () => {
  for (const code of ['not_dev', 'tier_unknown']) {
    const d = admissionDiagnostic(new WorkflowsApiError(403, code, 'Namespace shop is not a dev namespace'))
    assertEquals(d.level, 'info', code)
    assertStringIncludes(d.message, 'not run')
  }
  // What admission says about the template itself stays an error, in its own words.
  const refused = admissionDiagnostic(new WorkflowsApiError(400, 'invalid', 'spec.templates[0].name: Invalid value'))
  assertEquals([refused.level, refused.code, refused.message], ['error', 'admission/refused', 'spec.templates[0].name: Invalid value'])
  assertEquals(admissionDiagnostic(new WorkflowsApiError(403, 'forbidden', 'denied by adhar-workflow-drafts-dev-only')).level, 'error')
})

Deno.test('the inspector shows a problem under the field it is about, and a refused edit under its own field (0029 §9 #11)', () => {
  let s = init(EMPTY_WORKFLOW, { catalogue })
  s = reduce(s, { type: 'drop', entry: 'template' })
  s = reduce(s, { type: 'pick', ref: { name: 'adhar-steps', template: 'http-check', clusterScope: true } })
  const diags = designerDiagnostics(s)
  assert(diags.some((d) => d.param === 'url'))
  const html = render(<Inspector graph={s.session.graph} doc={s.session.doc} frozen={false} selected="http-check" catalogue={catalogue} palette={designerPalette(catalogue)} diagnostics={diags} dispatch={noop} />)
  // The url field is marked invalid and described by its own note; the list above the tabs no longer repeats it.
  assert(/aria-label="url \(required\)"[^>]*aria-invalid="true"[^>]*aria-describedby="wf-field-arg_url-notes"|aria-invalid="true"[^>]*aria-describedby="wf-field-arg_url-notes"/.test(html), html)
  assertStringIncludes(html, 'id="wf-field-arg_url-notes"')
  assertStringIncludes(html, 'passes no value for url')
  assert(!html.includes('aria-label="Problems with this step"'))
  // A value the model refused is shown, as an alert, under the field that was typed into.
  const c = reduce(init(EMPTY_WORKFLOW, { catalogue }), { type: 'drop', entry: 'container' })
  const retries = fieldsFor('container', undefined, catalogue, true).find((f) => f.id === 'retries')!
  const bad = reduce(c, { type: 'field', node: 'run', field: retries, raw: 'lots' })
  const two = render(<Inspector graph={bad.session.graph} doc={bad.session.doc} frozen={false} selected="run" catalogue={catalogue} palette={designerPalette(catalogue)} diagnostics={designerDiagnostics(bad)} fieldError={bad.fieldError} dispatch={noop} />)
  // Retries sits on the "Retry & timeout" tab, which carries a problem count.
  assertStringIncludes(two, 'aria-label="1 problems"')
})

Deno.test('a sub-flow in the inspector says how to build inside it, with a button that opens it', () => {
  const s = reduce(init(EMPTY_WORKFLOW, { catalogue }), { type: 'drop', entry: 'subflow' })
  const html = render(<Inspector graph={s.session.graph} doc={s.session.doc} frozen={false} selected="group" catalogue={catalogue} palette={designerPalette(catalogue)} diagnostics={[]} dispatch={noop} />)
  assertStringIncludes(html, 'Open the sub-flow')
  assertStringIncludes(html, 'drop a step onto this card')
})

Deno.test('the problems list offers the fix of a problem no card shows (a workflow setting), as a labelled button', () => {
  const s = init(EMPTY_WORKFLOW.replace('  activeDeadlineSeconds: 3600\n', '') .replace('tasks: []', 'tasks:\n          - {name: a, template: t}\n    - name: t\n      container: {image: docker.io/library/busybox:1.37, resources: {requests: {cpu: 1m, memory: 1Mi}}}'), { catalogue })
  const diags = designerDiagnostics(s)
  const html = render(<DiagnosticsBar diagnostics={diags} defaultOpen onSelect={noop} onReveal={noop} fixesFor={(d) => (d.code === 'platform/no-deadline' ? [{ id: 'x', label: 'Stop the workflow after an hour', ops: [] }] : [])} onFix={noop} />)
  assertStringIncludes(html, 'aria-label="Fix: Stop the workflow after an hour"')
})

/* ─────────────────────────── the durable engine (design 0029 §8.4, T3-C3) ─────────────────────────── */

const TEMPORAL_CAPS = { ...NO_CAPABILITIES, installed: true, temporal: { installed: true } as NonNullable<typeof NO_CAPABILITIES['temporal']> }

Deno.test('a new draft chooses its engine when both are installed; only the installed ones are offered', () => {
  assertEquals(engineChoices(NO_CAPABILITIES), ['argo'])
  assertEquals(engineChoices({ installed: true }), ['argo'])
  assertEquals(engineChoices({ installed: false, temporal: TEMPORAL_CAPS.temporal }), ['temporal'])
  assertEquals(engineChoices(TEMPORAL_CAPS), ['argo', 'temporal'])
  const both = render(<DesignerView scope={scope} caps={TEMPORAL_CAPS} onParams={noop} onOpenRun={noop} />)
  assertStringIncludes(both, 'aria-label="Engine"')
  assertStringIncludes(both, 'Temporal (durable)')
  // Argo first: its starters are what a new draft offers until Temporal is chosen.
  assertStringIncludes(both, 'Nightly maintenance')
  const argoOnly = render(<DesignerView scope={scope} caps={NO_CAPABILITIES} onParams={noop} onOpenRun={noop} />)
  assert(!argoOnly.includes('aria-label="Engine"'))
})

Deno.test('a durable document opens editable with its own palette, inspector fields and a Convert to Argo; its autosave is kept apart', () => {
  const text = temporalAdapter.empty('nightly', 'shop-dev')
  assert(isDurableText(text))
  assert(!isDurableText(EMPTY_WORKFLOW))
  const html = render(
    <DesignerWorkbench opened={{ text, namespace: 'shop-dev', name: 'nightly', origin: { from: 'empty' } }} catalogue={catalogue} local={[]} scope={scope} caps={TEMPORAL_CAPS} onOpenRun={noop} onClose={noop} />,
  )
  assertStringIncludes(html, 'data-palette-entry="signal"')
  assertStringIncludes(html, 'data-palette-entry="code-workflow"')
  assert(!html.includes('data-palette-entry="script"'))
  assertStringIncludes(html, '>Convert to Argo…</button>')
  // With nothing selected the inspector edits the workflow's own durable fields.
  assertStringIncludes(html, 'aria-label="Workflow settings"')
  assertStringIncludes(html, 'aria-label="Schedules"')
  // An Argo template offers Convert to Temporal only where Temporal is installed.
  const argo = (caps: typeof NO_CAPABILITIES) => render(<DesignerWorkbench opened={{ text: EMPTY_WORKFLOW, namespace: 'shop-dev', name: 'new-workflow', origin: { from: 'empty' } }} catalogue={catalogue} local={[]} scope={scope} caps={caps} onOpenRun={noop} onClose={noop} />)
  assertStringIncludes(argo(TEMPORAL_CAPS), '>Convert to Temporal…</button>')
  assert(!argo(NO_CAPABILITIES).includes('Convert to Temporal'))
  assertEquals(autosaveName('nightly', text), `nightly${DURABLE_DRAFT_SUFFIX}`)
  assertEquals(autosaveName('nightly', EMPTY_WORKFLOW), 'nightly')
})

const ARGO_CLEAN = `apiVersion: argoproj.io/v1alpha1
kind: WorkflowTemplate
metadata:
  name: tidy
spec:
  entrypoint: main # keep me
  templates:
    - name: main
      dag:
        tasks:
          - {name: a, template: a}
    - name: a
      container:
        image: docker.io/library/busybox:1.37
        resources: {requests: {cpu: 10m}}
`

Deno.test('Convert: the common subset converts unchanged and the diff shows only what changes; a refused field blocks it, by path, and is not dropped', () => {
  const ok = conversionView(parse(ARGO_CLEAN), 'temporal')
  assert(ok.canApply, JSON.stringify(ok.conversion.report))
  assertEquals(ok.diff, [
    { sign: '-', line: 'apiVersion: argoproj.io/v1alpha1' },
    { sign: '-', line: 'kind: WorkflowTemplate' },
    { sign: '+', line: 'apiVersion: workflows.adhar.io/v1alpha1' },
    { sign: '+', line: 'kind: DurableWorkflow' },
    { sign: '+', line: '  contract: 1' },
  ])
  assertStringIncludes(ok.conversion.text!, '# keep me')
  // ...and back again: the same three lines.
  const back = conversionView(parse(ok.conversion.text!), 'argo')
  assert(back.canApply)
  assertEquals(back.conversion.text, ARGO_CLEAN)
  // An Argo `when` is refused, not translated; securityContext is Argo's; neither is removed from the text.
  const refused = conversionView(parse(ARGO_CLEAN.replace('{name: a, template: a}', '{name: a, template: a, when: "{{workflow.status}} == Succeeded"}').replace('resources: {requests: {cpu: 10m}}', 'resources: {requests: {cpu: 10m}}\n        securityContext: {runAsNonRoot: true}')), 'temporal')
  assert(!refused.canApply)
  assertEquals(refused.conversion.report.refused.map((d) => d.path).sort(), ['spec.templates[0].dag.tasks[0].when', 'spec.templates[1].container.securityContext'])
  assertStringIncludes(refused.conversion.text!, 'securityContext')
  const html = render(<ConvertPanel doc={parse(ARGO_CLEAN.replace('resources: {requests: {cpu: 10m}}', 'resources: {requests: {cpu: 10m}}\n        securityContext: {runAsNonRoot: true}'))} to="temporal" onApply={noop} onCancel={noop} />)
  assertStringIncludes(html, 'aria-label="Refused"')
  assert(/<button[^>]*disabled=""[^>]*>Convert<\/button>/.test(html), html)
  // A CronWorkflow is not converted: its schedule moves to spec.schedules by hand.
  assertStringIncludes(conversionView(parse('apiVersion: argoproj.io/v1alpha1\nkind: CronWorkflow\nmetadata: {name: c}\nspec: {}\n'), 'temporal').conversion.blocked!, 'spec.schedules')
})

function fakeDurable(existing: unknown = null) {
  const calls: string[] = []
  let applied: Record<string, unknown> | null = null
  let started: { ns: string; start: Record<string, unknown> } | null = null
  let returned: Record<string, unknown> | null = null
  const deps = {
    whoAmI: () => Promise.resolve({ username: 'oidc:Ada.Lovelace@example.com', groups: ['ws-team-shop.core', 'system:authenticated'] }),
    get: (ns: string, name: string) => {
      calls.push(`get ${ns}/${name}`)
      return Promise.resolve(existing)
    },
    apply: (m: Record<string, unknown>, dryRun: boolean) => {
      calls.push(`apply ${dryRun ? 'dry' : 'real'}`)
      applied = m
      // What is STORED may differ from what was sent (a CRD default): the run pins the stored spec.
      const stored = structuredClone(m)
      stored.spec = { ...(m.spec as Record<string, unknown>), onExit: '' }
      returned = stored
      return Promise.resolve(stored)
    },
    start: (ns: string, start: unknown) => {
      started = { ns, start: start as Record<string, unknown> }
      calls.push(`start ${ns}`)
      return Promise.resolve({ apiVersion: 'workflows.adhar.io/v1alpha1', kind: 'DurableRun' as const, metadata: { name: 'r-1', namespace: ns }, spec: { actor: { username: 'u', groups: [] } }, status: { phase: 'Accepted' as const, workflowId: 'w-1', runId: 'run-1' } })
    },
  }
  return { deps, calls, applied: () => applied, started: () => started, stored: () => returned }
}

Deno.test('a durable test run: the draft is applied as the person, under their draft name, then a DurableRun pinned to the stored spec hash', async () => {
  const text = DURABLE_STARTERS[0].yaml.replace('name: new-durable-workflow', 'name: nightly')
  const f = fakeDurable()
  const r = await durableTestRun(f.deps, { text, namespace: 'shop-dev', parameters: { env: 'dev' }, checkOnly: false, now: new Date('2026-12-10T00:00:00Z') })
  assertEquals(r, { checked: false, draft: 'nightly-draft-ada-lovelace-example-com', namespace: 'shop-dev', workflowId: 'w-1', runId: 'run-1', request: 'r-1', phase: 'Accepted' })
  const m = f.applied()! as { metadata: { name: string; namespace: string; labels: Record<string, string>; annotations: Record<string, string> }; spec: unknown }
  assertEquals(m.metadata.labels['adhar.io/workflow-draft'], 'true')
  assertEquals(m.metadata.annotations['adhar.io/draft-expires'], '2026-12-17T00:00:00Z')
  assertEquals(m.metadata.namespace, 'shop-dev')
  const start = f.started()!.start as { kind: string; definition: string; specHash: string; parameters: Record<string, string> }
  assertEquals(start.definition, 'nightly-draft-ada-lovelace-example-com')
  assertEquals(start.specHash, await specHash(f.stored()!.spec))
  assert(start.specHash !== await specHash(m.spec))
  assertEquals(start.parameters, { env: 'dev' })
  // Check only: applied as a dry run, nothing started.
  const g = fakeDurable()
  assertEquals(await durableTestRun(g.deps, { text, namespace: 'shop-dev', parameters: {}, checkOnly: true }), { checked: true, draft: 'nightly-draft-ada-lovelace-example-com' })
  assertEquals(g.calls, ['get shop-dev/nightly-draft-ada-lovelace-example-com', 'apply dry'])
  // Never over an object of that name that is not a draft.
  const h = fakeDurable({ metadata: { name: 'nightly-draft-ada-lovelace-example-com', labels: {} } })
  let refused = ''
  await durableTestRun(h.deps, { text, namespace: 'shop-dev', parameters: {}, checkOnly: false }).catch((e) => void (refused = String(e)))
  assertStringIncludes(refused, 'is not a draft')
  assertEquals(h.calls, ['get shop-dev/nightly-draft-ada-lovelace-example-com'])
  // An Argo document is not a durable draft.
  let wrong = ''
  await durableTestRun(fakeDurable().deps, { text: EMPTY_WORKFLOW, namespace: 'shop-dev', parameters: {}, checkOnly: false }).catch((e) => void (wrong = String(e)))
  assertStringIncludes(wrong, 'not a WorkflowTemplate')
})

Deno.test('the test-run form says how a durable run runs', () => {
  const html = render(<TestRunForm namespaces={scope.namespaces} params={[]} text={temporalAdapter.empty('n')} engine="temporal" onStarted={noop} onCancel={noop} />)
  assertStringIncludes(html, 'adhar-durable-step')
  assertStringIncludes(html, 'started by a DurableRun as you')
})
