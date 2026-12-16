import { assertEquals } from 'jsr:@std/assert@1'
import { briefMessages, parseBrief, toSignals } from './insights.ts'

const SIGNALS = toSignals([
  { area: 'policy', severity: 'medium', title: '4 resources violate policy require-labels', href: '/platform?section=policy-violations' },
  { area: 'reliability', severity: 'high', title: '12× BackOff in shop (last hour)', description: 'Pod/cart-1: back-off restarting', href: '/platform?section=events' },
  { area: 'delivery', severity: 'critical', title: 'Argo CD app cart is Degraded', href: '/deliver?section=apps' },
  { area: 'security', title: 'Certificate shop/tls expires in 9 days' },
])

Deno.test('signals are ordered most severe first and numbered in that order', () => {
  assertEquals(SIGNALS.map((s) => [s.id, s.area, s.severity]), [
    ['s1', 'delivery', 'high'],
    ['s2', 'reliability', 'high'],
    ['s3', 'policy', 'medium'],
    ['s4', 'security', 'medium'],
  ])
})

Deno.test('the prompt lists every signal by id and asks for JSON only', () => {
  const [system, user] = briefMessages(SIGNALS)
  assertEquals(system.role, 'system')
  assertEquals((user.content ?? '').split('\n').slice(1).map((l) => l.split(' ')[0]), ['s1', 's2', 's3', 's4'])
})

Deno.test('a briefing keeps only items that cite given signals, and takes links from them', () => {
  const answer = '```json\n' + JSON.stringify({
    headline: 'cart is failing',
    summary: 'The cart app is degraded and restarting.',
    items: [
      { title: 'cart is crash-looping', why: 'Checkout is down.', action: 'Read the cart pod logs.', severity: 'low', refs: ['s2', 's1', 's2'], href: 'https://evil.example' },
      { title: 'made up outage', why: 'x', action: 'y', severity: 'high', refs: ['s99'] },
      { title: 'labels missing', why: 'Audit gap.', action: 'Add labels.', severity: 'high', refs: ['s3'] },
    ],
  }) + '\n```'
  const b = parseBrief(answer, SIGNALS)!
  assertEquals(b.headline, 'cart is failing')
  assertEquals(b.items.map((i) => [i.title, i.severity, i.area, i.refs, i.href]), [
    // Not milder than its worst signal; the link is the signal's, not the model's.
    ['cart is crash-looping', 'high', 'reliability', ['s2', 's1'], '/platform?section=events'],
    // Not more severe than what it rests on either.
    ['labels missing', 'medium', 'policy', ['s3'], '/platform?section=policy-violations'],
  ])
})

Deno.test('text that is not a briefing is rejected', () => {
  assertEquals(parseBrief('I could not find anything.', SIGNALS), null)
  assertEquals(parseBrief('{"items": "none"}', SIGNALS), null)
  assertEquals(parseBrief('{broken', SIGNALS), null)
})
