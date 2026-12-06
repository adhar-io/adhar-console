import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import {
  findPageAction,
  MAX_READABLE_CHARS,
  pageActions,
  pageActionTools,
  pageContext,
  registerAction,
  registerReadable,
} from './page-actions.ts'

const noop = () => ({ ok: true })

Deno.test('an action is offered while registered and gone once unregistered', () => {
  const off = registerAction({ name: 'scale_workload', description: 'Scale it.', risk: 'write', handler: noop })
  assert(findPageAction('scale_workload'))
  off()
  assertEquals(findPageAction('scale_workload'), undefined)
})

Deno.test('the most recently mounted action with a name wins, and the older one unmounting does not remove it', () => {
  const offOld = registerAction({ name: 'restart_workload', description: 'old', risk: 'write', handler: noop })
  const offNew = registerAction({ name: 'restart_workload', description: 'new', risk: 'write', handler: noop })
  assertEquals(pageActions().filter((a) => a.name === 'restart_workload').length, 1)
  assertEquals(findPageAction('restart_workload')?.description, 'new')
  offOld()
  assertEquals(findPageAction('restart_workload')?.description, 'new')
  offNew()
  assertEquals(findPageAction('restart_workload'), undefined)
})

Deno.test('built-in tool names and malformed names are refused', () => {
  const warn = console.warn
  console.warn = () => {}
  try {
    for (const name of ['navigate_to', 'open_resource', 'ask_operator', 'Scale', 'x', 'has-dash', 'a'.repeat(49)]) {
      const off = registerAction({ name, description: 'd', risk: 'read', handler: noop })
      assertEquals(findPageAction(name), undefined, name)
      off()
    }
  } finally {
    console.warn = warn
  }
})

Deno.test('write actions tell the agent they need approval; read actions do not', () => {
  const offs = [
    registerAction({ name: 'read_thing', description: 'Reads.', risk: 'read', handler: noop }),
    registerAction({ name: 'write_thing', description: 'Writes.', risk: 'write', handler: noop }),
  ]
  const tools = pageActionTools(64)
  assertEquals(tools.find((t) => t.name === 'read_thing')?.description, 'Reads.')
  assert(/must approve/.test(tools.find((t) => t.name === 'write_thing')?.description ?? ''))
  assertEquals(tools.find((t) => t.name === 'read_thing')?.parameters, { type: 'object', properties: {} })
  assertEquals(pageActionTools(1).length, 1)
  assertEquals(pageActionTools(0).length, 0)
  offs.forEach((off) => off())
})

Deno.test('readables become context: live values, empties skipped, long values capped, cycles dropped', () => {
  const live = { description: 'The workload open', value: { replicas: 2 } as unknown }
  const cyc: Record<string, unknown> = {}
  cyc.self = cyc
  const offs = [
    registerReadable(live),
    registerReadable({ description: 'loading', value: undefined }),
    registerReadable({ description: 'long', value: 'x'.repeat(MAX_READABLE_CHARS + 50) }),
    registerReadable({ description: 'cycle', value: cyc }),
  ]
  live.value = { replicas: 3 }
  const ctx = pageContext(32)
  assertEquals(ctx.find((c) => c.description === 'The workload open')?.value, '{"replicas":3}')
  assertEquals(ctx.some((c) => c.description === 'loading'), false)
  assertEquals(ctx.find((c) => c.description === 'long')?.value.length, MAX_READABLE_CHARS + 1)
  assertEquals(ctx.some((c) => c.description === 'cycle'), false)
  assertEquals(pageContext(1).length, 1)
  offs.forEach((off) => off())
  assertEquals(pageContext(32).length, 0)
})
