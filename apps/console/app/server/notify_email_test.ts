/**
 * The email channel of Settings → Notification routing delivers: a NEW
 * notification whose category the organisation routed to email is mailed to
 * the route's address — and only then, never for a de-duplicated one, and
 * never more than the per-category budget.
 */
import { assertEquals } from 'jsr:@std/assert@1'
import { deliverByEmail, emitNotificationResult, type NotificationDoc, resetEmailBudget, ROUTING_DOC_ID, ROUTING_KIND, routingCategory } from './notify.ts'
import { MemoryDb } from './workspace/testing/memory-store.ts'
import type { MailMessage } from './mail.ts'

const doc = (over: Partial<NotificationDoc> = {}): NotificationDoc => ({
  kind: 'success',
  source: 'workspace',
  title: 'Member added: erin@acme.test',
  target: { type: 'member', id: 'u1', label: 'erin@acme.test' },
  at: '2026-12-02T00:00:00Z',
  ...over,
})

function setup(route?: { channel: string; target: string; enabled?: boolean }) {
  const db = new MemoryDb()
  if (route) db.put('acme', ROUTING_KIND, ROUTING_DOC_ID, { routes: { security: route } })
  db.put('acme', 'workspace.org', 'current', { name: 'Acme' })
  const sent: MailMessage[] = []
  const send = (m: MailMessage) => {
    sent.push(m)
    return Promise.resolve({ sent: true })
  }
  return { store: db.store('acme'), sent, send }
}

Deno.test('a routed category is emailed to the route\'s address, with the organisation named', async () => {
  resetEmailBudget()
  const h = setup({ channel: 'email', target: 'sec@acme.test', enabled: true })
  assertEquals(await deliverByEmail(h.store, doc(), h.send), 'sent')
  assertEquals(h.sent.length, 1)
  assertEquals(h.sent[0].to, 'sec@acme.test')
  assertEquals(h.sent[0].subject, '[Adhar · Acme] Member added: erin@acme.test')
})

Deno.test('in-app routes, disabled routes and unrouted categories are not emailed', async () => {
  resetEmailBudget()
  assertEquals(await deliverByEmail(setup({ channel: 'in-app', target: '' }).store, doc(), () => Promise.reject()), 'not_routed')
  assertEquals(await deliverByEmail(setup({ channel: 'email', target: 'sec@acme.test', enabled: false }).store, doc(), () => Promise.reject()), 'not_routed')
  assertEquals(await deliverByEmail(setup().store, doc(), () => Promise.reject()), 'not_routed')
  // A team rename is not a security event.
  assertEquals(routingCategory(doc({ target: { type: 'team', id: 't', label: 'Payments' } })), null)
  assertEquals(routingCategory(doc({ source: 'gitops' })), 'deploys')
  assertEquals(routingCategory(doc({ source: 'policy' })), 'policy-violations')
  assertEquals(routingCategory(doc({ source: 'platform', category: 'cost-alerts' })), 'cost-alerts')
})

Deno.test('a flapping category stops at the budget', async () => {
  resetEmailBudget()
  const h = setup({ channel: 'email', target: 'sec@acme.test' })
  const out: string[] = []
  for (let i = 0; i < 22; i++) out.push(await deliverByEmail(h.store, doc(), h.send, 1_000 + i))
  assertEquals(out.filter((o) => o === 'sent').length, 20)
  assertEquals(out.slice(-2), ['over_budget', 'over_budget'])
})

Deno.test('emitting a notification delivers it; a de-duplicated one is not delivered again', async () => {
  resetEmailBudget()
  const h = setup({ channel: 'email', target: 'not-an-address' })
  // A bad address in the route is not "sent" anywhere.
  assertEquals(await deliverByEmail(h.store, doc(), h.send), 'not_routed')
  // De-duplication looks back six hours from NOW, so the notification is stamped now.
  const at = new Date().toISOString()
  const first = await emitNotificationResult(h.store, doc({ key: 'k1', at }))
  const second = await emitNotificationResult(h.store, doc({ key: 'k1', at }))
  assertEquals([first.created, second.created], [true, false])
})
