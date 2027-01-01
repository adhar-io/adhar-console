import { assertEquals } from 'jsr:@std/assert@1'
import type { metabase } from '@adhar/api-clients'
import { attachments, emailRecipients, filterNotifications, nextSend, type NotificationRow, parseRecipients, sendsTo, sortNotifications, upcomingRuns, withoutRecipient } from './bi-pulses.ts'

const email = (recipients: metabase.MbRecipient[], o: Partial<metabase.MbChannel> = {}): metabase.MbChannel => ({ channel_type: 'email', enabled: true, schedule_type: 'daily', schedule_hour: 8, recipients, ...o })
const slack = (channel: string, o: Partial<metabase.MbChannel> = {}): metabase.MbChannel => ({ channel_type: 'slack', enabled: true, schedule_type: 'hourly', details: { channel }, ...o })
const rows: NotificationRow[] = [
  { id: 1, name: 'Weekly revenue', target: 'Sales board', channels: [email([{ id: 7, email: 'ana@x.io', common_name: 'Ana' }, { email: 'ext@y.org' }], { schedule_type: 'weekly', schedule_day: 'mon' })], creatorId: 7, creatorName: 'Ana' },
  { id: 2, name: 'errors spike', target: 'Errors', channels: [slack('#ops')], creatorId: 9, creatorName: 'Ben' },
  { id: 3, name: 'Churn', channels: [email([{ id: 9, email: 'ben@x.io' }], { enabled: false })], creatorId: 9 },
]
const NOW = Date.UTC(2026, 0, 7, 10, 30) // Wed 10:30 UTC

Deno.test('recipients: active email channels only, de-duplicated', () => {
  assertEquals(emailRecipients([email([{ email: 'A@x.io' }]), email([{ email: 'a@x.io' }, { email: 'b@x.io' }]), email([{ email: 'c@x.io' }], { enabled: false })]).map((r) => r.email), ['A@x.io', 'b@x.io'])
})

Deno.test('sendsTo matches on id, then on email, and ignores paused channels', () => {
  assertEquals(sendsTo(rows[0].channels, { id: 7 }), true)
  assertEquals(sendsTo(rows[0].channels, { email: 'EXT@y.org' }), true)
  assertEquals(sendsTo(rows[0].channels, { id: 9, email: 'ben@x.io' }), false)
  assertEquals(sendsTo(rows[2].channels, { id: 9 }), false)
  assertEquals(sendsTo(rows[0].channels, undefined), false)
})

Deno.test('filter: text over name, target, creator, recipients and Slack channel', () => {
  const ids = (f: Parameters<typeof filterNotifications>[1]) => filterNotifications(rows, f).map((r) => r.id)
  assertEquals(ids({ q: 'sales' }), [1])
  assertEquals(ids({ q: 'ext@y' }), [1])
  assertEquals(ids({ q: '#ops' }), [2])
  assertEquals(ids({ q: 'ben' }), [2]) // row 3's only channel is off, its recipient isn't searched
  assertEquals(ids({ q: 'weekly ana' }), [1])
  assertEquals(ids({ channel: 'slack' }), [2])
  assertEquals(ids({ channel: 'email' }), [1])
  assertEquals(ids({ owner: 'mine', me: { id: 9 } }), [2, 3])
  assertEquals(ids({ owner: 'to-me', me: { id: 7 } }), [1])
  assertEquals(ids({ owner: 'mine' }), [])
})

Deno.test('sort: soonest first with inactive rows last; by name; by recipients', () => {
  assertEquals(sortNotifications(rows, 'next', NOW, 'UTC').map((r) => r.id), [2, 1, 3])
  assertEquals(nextSend(rows[2], NOW, 'UTC'), Infinity)
  assertEquals(sortNotifications(rows, 'name', NOW).map((r) => r.id), [3, 2, 1])
  assertEquals(sortNotifications(rows, 'recipients', NOW).map((r) => r.id), [1, 3, 2])
})

Deno.test('upcoming runs step through the schedule', () => {
  const daily = upcomingRuns({ type: 'daily', hour: 8, day: null, frame: 'first' }, 3, NOW, 'UTC')
  assertEquals(daily, [Date.UTC(2026, 0, 8, 8), Date.UTC(2026, 0, 9, 8), Date.UTC(2026, 0, 10, 8)])
  const weekly = upcomingRuns({ type: 'weekly', hour: 9, day: 'mon', frame: 'first' }, 2, NOW, 'UTC')
  assertEquals(weekly, [Date.UTC(2026, 0, 12, 9), Date.UTC(2026, 0, 19, 9)])
  assertEquals(upcomingRuns({ type: 'hourly', hour: 0, day: null, frame: 'first' }, 2, NOW, 'UTC'), [Date.UTC(2026, 0, 7, 11), Date.UTC(2026, 0, 7, 12)])
})

Deno.test('parseRecipients splits a pasted list and names what is not an address', () => {
  assertEquals(parseRecipients('a@x.io, B@x.io;a@X.io\n  c@y.org'), { emails: ['a@x.io', 'B@x.io', 'c@y.org'], invalid: [] })
  assertEquals(parseRecipients('Ana Diaz <ana@x.io>, bob, mailto:d@x.io'), { emails: ['ana@x.io', 'd@x.io'], invalid: ['bob'] })
  assertEquals(parseRecipients('   '), { emails: [], invalid: [] })
  assertEquals(parseRecipients('no-at.example'), { emails: [], invalid: ['no-at.example'] })
})

Deno.test('withoutRecipient removes only that person, only from email channels', () => {
  const out = withoutRecipient([email([{ id: 7, email: 'ana@x.io' }, { email: 'ext@y.org' }]), slack('#ops')], { id: 7, email: 'ana@x.io' })
  assertEquals(out[0].recipients, [{ email: 'ext@y.org' }])
  assertEquals(out[1].details, { channel: '#ops' })
})

Deno.test('attachments lists the formats any card carries', () => {
  assertEquals(attachments([{ include_csv: true }, { include_xls: true }]), ['CSV', 'XLSX'])
  assertEquals(attachments([{}]), [])
})
