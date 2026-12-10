import { assert, assertEquals } from 'jsr:@std/assert@1'
import { emptyTriggerForm, parseParameterLines, readTriggerRow, triggerFormErrors, webhookUrl, writableNamespaces } from './triggers.ts'

/** The rows say what `adhar workflow trigger list` says (platform/workflows/triggers.go TriggerRowOf). */

Deno.test('a row reads the binding the way the CLI does', () => {
  const bus = readTriggerRow({
    metadata: { name: 'smoke', namespace: 'shop', labels: { 'adhar.io/trigger': 'bus' } },
    spec: {
      event: { selector: 'discriminator == "adhar-bus" && payload.type == "io.adhar.delivery.package.synced" && payload.subject == "a\\"b" && (payload.data.ok)' },
      submit: { workflowTemplateRef: { name: 'smoke-test', clusterScope: true }, arguments: { parameters: [{ name: 'env', valueFrom: { event: 'payload.data.env' } }] } },
    },
  })
  assertEquals([bus.kind, bus.discriminator, bus.eventType, bus.subject, bus.template, bus.parameters], ['bus', 'adhar-bus', 'io.adhar.delivery.package.synced', 'a"b', 'cluster-template/smoke-test', ['env=payload.data.env']])
  // The kind of a bus binding comes from its discriminator, not its label.
  assertEquals(readTriggerRow({ metadata: { name: 'x' }, spec: { event: { selector: 'discriminator == "adhar-bus" && payload.type == "io.adhar.a.b.c"' } } }).kind, 'bus')
  const hook = readTriggerRow({ metadata: { name: 'on-push', namespace: 'shop-dev', labels: { 'adhar.io/trigger': 'webhook' } }, spec: { event: { selector: 'discriminator == "on-push"' }, submit: { workflowTemplateRef: { name: 'ci' } } } })
  assertEquals([hook.kind, hook.template, hook.eventType], ['webhook', 'template/ci', undefined])
  // Hand-made: shown, never treated as ours.
  assertEquals(readTriggerRow({ metadata: { name: 'gh' }, spec: { event: { selector: 'discriminator == "gh"' } } }).kind, 'other')
})

Deno.test('the form refuses what the CLI refuses', () => {
  const ok = { ...emptyTriggerForm(), name: 'on-push', template: 'ci' }
  assertEquals(triggerFormErrors(ok, 'webhook'), [])
  assert(triggerFormErrors({ ...ok, name: 'x'.repeat(50) }, 'webhook').length === 1, '49 is the limit')
  assertEquals(triggerFormErrors({ ...ok, name: 'x'.repeat(49) }, 'webhook'), [])
  assert(triggerFormErrors({ ...ok, name: 'adhar-bus' }, 'webhook').some((e) => e.includes('relay')))
  assert(triggerFormErrors({ ...ok, template: ' ' }, 'webhook').length === 1)
  assert(triggerFormErrors(ok, 'bus').some((e) => e.includes('Event type')), 'a subscription names its event type')
  assertEquals(triggerFormErrors({ ...ok, eventType: 'io.adhar.delivery.package.synced' }, 'bus'), [])
  assert(triggerFormErrors({ ...ok, subject: 'x' }, 'webhook').length === 1)
  assertEquals(parseParameterLines('commit = payload.after\n\n event-id=metadata["x"][0] '), { params: { commit: 'payload.after', 'event-id': 'metadata["x"][0]' }, errors: [] })
  assertEquals(parseParameterLines('commit').errors.length, 1)
  assertEquals(parseParameterLines('bad name=x').errors.length, 1)
})

Deno.test('the sender URL is argo-server\'s public address plus the event path, or nothing', () => {
  assertEquals(webhookUrl('https://argo.example.io/', 'shop-dev', 'on-push'), 'https://argo.example.io/api/v1/events/shop-dev/on-push')
  assertEquals(webhookUrl(null, 'shop-dev', 'on-push'), null)
})

Deno.test('the form offers dev and test team namespaces, never production or the platform\'s', () => {
  const ns = writableNamespaces([
    { namespace: 'shop-dev', role: 'environment', environment: 'dev', tier: 'dev' },
    { namespace: 'shop-test', role: 'environment', environment: 'test', tier: 'test' },
    { namespace: 'shop-prod', role: 'environment', environment: 'prod', tier: 'prod' },
    { namespace: 'legacy-prod', role: 'environment', environment: 'prod' },
    { namespace: 'shop-live', role: 'environment', environment: 'live', tier: 'prod' },
    { namespace: 'adhar-system', role: 'platform' },
  ])
  assertEquals(ns.map((n) => n.namespace), ['shop-dev', 'shop-test'])
})
