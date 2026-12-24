import { assertEquals } from 'jsr:@std/assert@^1.0.0'
import { alertLabelChips, alertState, formatDuration, groupRepeats } from './notification-groups.ts'
import type { Notification } from './notifications.ts'

const NOW = Date.parse('2026-12-24T12:00:00Z')
const n = (id: string, extra: Partial<Notification> = {}): Notification => ({ id, title: id, at: '2026-12-24T10:00:00Z', kind: 'warning', ...extra })
const alert = (name: string, extra: Partial<Notification> = {}) => n(`${name}-${Math.random()}`, { alert: { name, startsAt: '2026-12-24T10:00:00Z' }, ...extra })

Deno.test('alertState: firing for how long, resolved after how long, nothing for a non-alert', () => {
  assertEquals(alertState(alert('A'), NOW), { state: 'firing', forMs: 2 * 3_600_000 })
  assertEquals(alertState(alert('A', { resolvedAt: '2026-12-24T10:12:00Z' }), NOW), { state: 'resolved', afterMs: 12 * 60_000 })
  // A resolution standing on its own: its `at` is when it ended.
  assertEquals(alertState(alert('A', { kind: 'success', at: '2026-12-24T10:30:00Z' }), NOW), { state: 'resolved', afterMs: 30 * 60_000 })
  assertEquals(alertState(n('x', { kind: 'success', alert: { name: 'A' } }), NOW), { state: 'resolved', afterMs: null })
  assertEquals(alertState(n('plain'), NOW), null)
})

Deno.test('formatDuration: two units at most', () => {
  assertEquals(formatDuration(45_000), '45s')
  assertEquals(formatDuration(12 * 60_000), '12m')
  assertEquals(formatDuration(3 * 3_600_000), '3h')
  assertEquals(formatDuration(3 * 3_600_000 + 5 * 60_000), '3h 5m')
  assertEquals(formatDuration(52 * 3_600_000), '2d 4h')
  assertEquals(formatDuration(-5), '0s')
})

Deno.test('alertLabelChips: drops noise and empty values, the useful labels first', () => {
  assertEquals(
    alertLabelChips({ alertname: 'X', severity: 'warning', prometheus: 'p', zone: 'a', pod: 'web-1', namespace: 'dev', cluster: '', __x: 'y' }),
    [['namespace', 'dev'], ['pod', 'web-1'], ['zone', 'a']],
  )
})

Deno.test('groupRepeats: three of one rule collapse where the newest was; the rest keep their place', () => {
  const list = [alert('A'), n('note'), alert('A', { resolvedAt: '2026-12-24T10:05:00Z' }), alert('B'), alert('A')]
  const rows = groupRepeats(list, NOW)
  assertEquals(rows.map((r) => (r.type === 'one' ? r.n.id : `group:${r.name}`)), ['group:A', 'note', list[3].id])
  const g = rows[0]
  if (g.type !== 'group') throw new Error('expected a group')
  assertEquals([g.items.length, g.firing, g.resolved], [3, 2, 1])
})

Deno.test('groupRepeats: two of a rule stay as cards', () => {
  const rows = groupRepeats([alert('A'), alert('A')], NOW)
  assertEquals(rows.map((r) => r.type), ['one', 'one'])
})
