import { assertEquals } from 'jsr:@std/assert@^1.0.0'
import { feedView, foldAlertResolutions, isFiringAlert, parseAlertKey, presentAlertEntry, type FeedEntry } from './notification-feed.ts'

const e = (id: string, key: string | undefined, at: string, kind = 'warning', extra: Partial<FeedEntry> = {}): FeedEntry => ({ id, key, kind, title: id, at, ...extra })

Deno.test('parseAlertKey reads both key shapes and nothing else', () => {
  assertEquals(parseAlertKey('alertmanager:abc:1766000000:firing'), { fingerprint: 'abc', occurrence: '1766000000', state: 'firing' })
  assertEquals(parseAlertKey('alertmanager:abc:resolved'), { fingerprint: 'abc', occurrence: undefined, state: 'resolved' })
  assertEquals(parseAlertKey('argocd:ns/app:Degraded'), null)
  assertEquals(parseAlertKey(undefined), null)
})

Deno.test('a resolution folds into the firing entry of the same occurrence and leaves the list', () => {
  const items = [
    e('r1', 'alertmanager:fp:100:resolved', '2026-12-24T10:20:00Z', 'success'),
    e('other', 'argocd:x', '2026-12-24T10:10:00Z'),
    e('f1', 'alertmanager:fp:100:firing', '2026-12-24T10:00:00Z'),
  ]
  const out = foldAlertResolutions(items)
  assertEquals(out.map((n) => n.id), ['other', 'f1'])
  assertEquals(out[1].resolvedAt, '2026-12-24T10:20:00Z')
  assertEquals(out[1].resolvedId, 'r1')
  assertEquals(isFiringAlert(out[1]), false)
})

Deno.test('a re-fire is its own occurrence: the second firing stays firing', () => {
  const items = [
    e('f2', 'alertmanager:fp:300:firing', '2026-12-24T12:00:00Z'),
    e('r1', 'alertmanager:fp:100:resolved', '2026-12-24T10:20:00Z', 'success'),
    e('f1', 'alertmanager:fp:100:firing', '2026-12-24T10:00:00Z'),
  ]
  const out = foldAlertResolutions(items)
  assertEquals(out.map((n) => [n.id, n.resolvedAt ?? null]), [['f2', null], ['f1', '2026-12-24T10:20:00Z']])
  assertEquals(isFiringAlert(out[0]), true)
})

Deno.test('legacy keys pair each occurrence with its own resolution, oldest first', () => {
  const items = [
    e('r2', 'alertmanager:fp:resolved', '2026-12-24T13:00:00Z', 'success'),
    e('f2', 'alertmanager:fp:firing', '2026-12-24T12:00:00Z'),
    e('r1', 'alertmanager:fp:resolved', '2026-12-24T11:00:00Z', 'success'),
    e('f1', 'alertmanager:fp:firing', '2026-12-24T10:00:00Z'),
  ]
  const out = foldAlertResolutions(items)
  assertEquals(out.map((n) => [n.id, n.resolvedId ?? null]), [['f2', 'r2'], ['f1', 'r1']])
})

Deno.test('a legacy resolution older than the firing entry does not end it', () => {
  const items = [e('f1', 'alertmanager:fp:firing', '2026-12-24T12:00:00Z'), e('r0', 'alertmanager:fp:resolved', '2026-12-24T11:00:00Z', 'success')]
  const out = foldAlertResolutions(items)
  assertEquals(out.map((n) => [n.id, n.resolvedId ?? null]), [['f1', null], ['r0', null]])
})

Deno.test('a resolution read apart (kind filter) still ends the firing row, and is not added to the list', () => {
  const items = [e('f1', 'alertmanager:fp:100:firing', '2026-12-24T10:00:00Z')]
  const out = foldAlertResolutions(items, [e('r1', 'alertmanager:fp:100:resolved', '2026-12-24T10:20:00Z', 'success')])
  assertEquals(out.map((n) => [n.id, n.resolvedId ?? null]), [['f1', 'r1']])
})

Deno.test('a resolution with no firing entry on the list stands on its own', () => {
  const out = foldAlertResolutions([e('r1', 'alertmanager:fp:100:resolved', '2026-12-24T10:20:00Z', 'success')])
  assertEquals(out.map((n) => n.id), ['r1'])
})

Deno.test('an old alert entry is re-presented with its object; others are left alone', () => {
  const old = e('f1', 'alertmanager:fp:firing', '2026-12-24T10:00:00Z', 'warning', {
    title: 'Pod has been in a non-ready state for more than 15 minutes.',
    description: 'Pod adhar-system/web-1 has been in a non-ready state for longer than 15 minutes on cluster .\nRunbook: https://x',
    alert: { name: 'KubePodNotReady', labels: { alertname: 'KubePodNotReady', namespace: 'adhar-system', pod: 'web-1' } },
    target: { type: 'namespace', id: 'adhar-system', label: 'adhar-system' },
  })
  const p = presentAlertEntry(old)
  assertEquals(p.title, 'KubePodNotReady · Pod adhar-system/web-1')
  assertEquals(p.description, 'Pod has been in a non-ready state for more than 15 minutes.\nPod adhar-system/web-1 has been in a non-ready state for longer than 15 minutes.\nRunbook: https://x')
  assertEquals(p.target, { type: 'pod', id: 'adhar-system/web-1', label: 'adhar-system/web-1' })
  const resolved = presentAlertEntry({ ...old, title: `Resolved: ${old.title}` })
  assertEquals(resolved.title, 'Resolved: KubePodNotReady · Pod adhar-system/web-1')
  const plain = e('x', 'argocd:x', '2026-12-24T10:00:00Z', 'warning', { description: 'on cluster .' })
  assertEquals(presentAlertEntry(plain), plain)
  const named = { ...old, title: 'web-1 is down' }
  assertEquals(presentAlertEntry(named).title, 'web-1 is down')
})

Deno.test('feedView: a dismissed resolution still ends its alert; a dismissed alert takes its resolution along', () => {
  const st = (x: FeedEntry, read = false, dismissed = false) => ({ ...x, read, dismissed })
  const win = [
    st(e('r1', 'alertmanager:a:1:resolved', '2026-12-24T10:20:00Z', 'success'), false, true),
    st(e('f1', 'alertmanager:a:1:firing', '2026-12-24T10:00:00Z')),
    st(e('r2', 'alertmanager:b:1:resolved', '2026-12-24T10:20:00Z', 'success')),
    st(e('f2', 'alertmanager:b:1:firing', '2026-12-24T10:00:00Z'), true, true),
    st(e('f3', 'alertmanager:c:1:firing', '2026-12-24T09:00:00Z'), true),
    st(e('note', 'x', '2026-12-24T08:00:00Z')),
  ]
  const v = feedView(win, [], {})
  assertEquals(v.list.map((n) => [n.id, n.resolvedAt ?? null]), [['f1', '2026-12-24T10:20:00Z'], ['f3', null], ['note', null]])
  assertEquals([v.unread, v.firing], [2, 1])
  assertEquals(feedView(win, [], { firingOnly: true }).list.map((n) => n.id), ['f3'])
  assertEquals(feedView(win, [], { unreadOnly: true }).list.map((n) => n.id), ['f1', 'note'])
})
