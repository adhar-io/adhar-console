import { assert, assertStringIncludes } from 'jsr:@std/assert@^1.0.0'
import { renderToStaticMarkup } from 'npm:react-dom@^19.2.0/server'
import { emptyTriggerForm } from '../data/triggers.ts'
import { TokenReveal, TriggerFormFields } from './triggers.tsx'

/**
 * Triggers as a person meets them (design 0026 §7.2–§7.3, W4-C2): the URL and
 * a paste-ready request before the token, the token only once asked for, the
 * scope warning every time, and production never offered as a namespace.
 */

const noop = () => {}

Deno.test('the token is shown only once revealed, with the URL and the scope warning', () => {
  const hidden = renderToStaticMarkup(<TokenReveal url="https://argo.example.io/api/v1/events/shop-dev/on-push" eventPath="/api/v1/events/shop-dev/on-push" onReveal={noop} />)
  assertStringIncludes(hidden, 'value="https://argo.example.io/api/v1/events/shop-dev/on-push"')
  assertStringIncludes(hidden, 'Reveal token')
  assertStringIncludes(hidden, 'a token can start any template in its namespace')
  assertStringIncludes(hidden, 'Bearer $TOKEN')
  assert(!hidden.includes('Webhook token'))
  const shown = renderToStaticMarkup(<TokenReveal url={null} eventPath="/api/v1/events/shop-dev/on-push" token="eyJ.secret" onReveal={noop} />)
  assertStringIncludes(shown, 'eyJ.secret')
  assertStringIncludes(shown, 'value="/api/v1/events/shop-dev/on-push"')
  assert(!shown.includes('Reveal token'))
})

Deno.test('a subscription asks for the event type; a webhook does not', () => {
  const ns = [{ namespace: 'shop-dev', role: 'environment' as const, environment: 'dev', tier: 'dev' }]
  const bus = renderToStaticMarkup(<TriggerFormFields kind="bus" form={emptyTriggerForm()} onChange={noop} namespace="shop-dev" onNamespace={noop} namespaces={ns} templates={['smoke-test']} />)
  assertStringIncludes(bus, 'Event type')
  assertStringIncludes(bus, '<option value="smoke-test">')
  const hook = renderToStaticMarkup(<TriggerFormFields kind="webhook" form={emptyTriggerForm()} onChange={noop} namespace="shop-dev" onNamespace={noop} namespaces={ns} templates={[]} />)
  assert(!hook.includes('Event type'))
})
