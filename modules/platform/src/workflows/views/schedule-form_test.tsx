import { assert, assertStringIncludes } from 'jsr:@std/assert@^1.0.0'
import { renderToStaticMarkup } from 'npm:react-dom@^19.2.0/server'
import { defaultScheduleForm } from '../data/schedules.ts'
import { ScheduleFormFields } from './schedule-form.tsx'

/**
 * The schedule form (design 0026 §7.1, W4-C1) as a person meets it: the
 * schedule in words and its next fire times in the CHOSEN zone, before
 * anything is published; a wrong expression says what is wrong.
 */

const NOW = Date.UTC(2026, 11, 10, 12, 0)
const noop = () => {}

Deno.test('the form previews the schedule in words and in its own time zone', () => {
  const html = renderToStaticMarkup(<ScheduleFormFields form={{ ...defaultScheduleForm('ledger-check', 'shop-prod'), timezone: 'Asia/Singapore' }} onChange={noop} namespaces={[]} now={NOW} />)
  assertStringIncludes(html, 'Every day at 02:00')
  assertStringIncludes(html, '02:00 Asia/Singapore')
  assertStringIncludes(html, 'value="Forbid" selected=""')
  assertStringIncludes(html, 'value="ledger-check"')
})

Deno.test('a wrong expression is named, and nothing is previewed for it', () => {
  const html = renderToStaticMarkup(<ScheduleFormFields form={{ ...defaultScheduleForm('t', 'shop-dev'), schedules: ['61 * * * *'] }} onChange={noop} namespaces={[]} now={NOW} />)
  assertStringIncludes(html, '61 * * * *: “61” is outside 0–59')
  assert(!html.includes('Next:'))
})
