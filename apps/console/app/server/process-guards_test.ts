import { assertEquals, assertStringIncludes } from 'jsr:@std/assert@^1'
import { CLIENT_DISCONNECT_MESSAGE, isClientDisconnect, onUnhandledRejection } from './process-guards.ts'

const disconnect = () => new DOMException(CLIENT_DISCONNECT_MESSAGE, 'AbortError')

Deno.test('a client-disconnect rejection is absorbed and logged with its stack', () => {
  let prevented = false
  const lines: string[] = []
  const reason = disconnect()
  onUnhandledRejection({ reason, preventDefault: () => (prevented = true) }, (l) => lines.push(l))
  assertEquals(prevented, true)
  assertEquals(lines.length, 1)
  assertStringIncludes(lines[0], CLIENT_DISCONNECT_MESSAGE)
})

Deno.test('every other unhandled rejection still ends the process', () => {
  for (
    const reason of [
      new Error('boom'),
      new DOMException('The signal has been aborted', 'AbortError'), // our own aborts, timeouts
      new DOMException('upstream did not answer in time', 'TimeoutError'),
      CLIENT_DISCONNECT_MESSAGE, // a bare string is not Deno's abort reason
      undefined,
    ]
  ) {
    let prevented = false
    onUnhandledRejection({ reason, preventDefault: () => (prevented = true) }, () => {})
    assertEquals(prevented, false, String(reason))
    assertEquals(isClientDisconnect(reason), false)
  }
})

/** Run `body` in a fresh Deno with the guard installed; its exit code and stderr. */
async function runGuarded(body: string): Promise<{ code: number; stderr: string }> {
  const guard = new URL('./process-guards.ts', import.meta.url).href
  const src = `import { installProcessGuards } from ${JSON.stringify(guard)}\ninstallProcessGuards()\n${body}`
  const out = await new Deno.Command(Deno.execPath(), {
    args: ['eval', '--no-lock', src],
    stdout: 'null',
    stderr: 'piped',
  }).output()
  return { code: out.code, stderr: new TextDecoder().decode(out.stderr) }
}

Deno.test({
  name: 'a promise tied to a request whose client went away no longer kills the process',
  permissions: { run: true, read: true, env: true },
  async fn() {
    // What Deno does when a browser disconnects: abort the request's signal
    // with its own reason, rejecting whatever nobody is still awaiting.
    const absorbed = await runGuarded(`
      const ac = new AbortController()
      new Promise((_, reject) => ac.signal.addEventListener('abort', () => reject(ac.signal.reason)))
      ac.abort(new DOMException(${JSON.stringify(CLIENT_DISCONNECT_MESSAGE)}, 'AbortError'))
      await new Promise((r) => setTimeout(r, 50))
    `)
    assertEquals(absorbed.code, 0, absorbed.stderr)
    assertStringIncludes(absorbed.stderr, 'absorbed an unhandled client-disconnect rejection')

    const fatal = await runGuarded(`
      Promise.reject(new Error('a real failure'))
      await new Promise((r) => setTimeout(r, 50))
    `)
    assertEquals(fatal.code !== 0, true, 'an unrelated unhandled rejection must still exit')
  },
})
