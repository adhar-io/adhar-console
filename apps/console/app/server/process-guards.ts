/**
 * A browser closing a tab must never restart the console.
 *
 * When a client disconnects mid-request, Deno aborts that Request's `signal`
 * with `DOMException("The request has been cancelled.", "AbortError")`
 * (ext/fetch `abortRequest`). Any promise tied to that signal — an upstream
 * fetch, a body read, a listener — then rejects with it, and if nothing is
 * awaiting it any more Deno treats it as an unhandled rejection and EXITS.
 *
 * On DigitalOcean (2026-12-17) that took the console down three times in under
 * seven hours (`error: Uncaught (in promise) AbortError: The request has been
 * cancelled.`, no stack). While it restarted the gateway answered 503 for every
 * request, and the open pages read that as their own failures — a function's
 * Metrics tab said "Prometheus is not configured for this install".
 *
 * Only that one rejection is absorbed: it means the person who asked has gone,
 * and nothing is left to answer. It is LOGGED WITH ITS STACK so the promise
 * that leaked it can be found and handled at the source. Every other unhandled
 * rejection still ends the process, as before — an unknown failure state is
 * not one to keep serving from.
 */

/** Deno's abort reason for an incoming request whose client went away. */
export const CLIENT_DISCONNECT_MESSAGE = 'The request has been cancelled.'

export function isClientDisconnect(reason: unknown): boolean {
  return (
    typeof reason === 'object' &&
    reason !== null &&
    (reason as { name?: unknown }).name === 'AbortError' &&
    (reason as { message?: unknown }).message === CLIENT_DISCONNECT_MESSAGE
  )
}

/** The `unhandledrejection` listener; exported for tests. */
export function onUnhandledRejection(
  event: Pick<PromiseRejectionEvent, 'reason' | 'preventDefault'>,
  log: (line: string) => void = (l) => console.warn(l),
): void {
  if (!isClientDisconnect(event.reason)) return
  event.preventDefault()
  const stack = (event.reason as { stack?: unknown }).stack
  log(
    `[process] absorbed an unhandled client-disconnect rejection (a promise tied to a closed request had no handler): ${
      typeof stack === 'string' && stack ? stack : CLIENT_DISCONNECT_MESSAGE
    }`,
  )
}

let installed = false

/** Install once, before serving. */
export function installProcessGuards(target: EventTarget = globalThis): void {
  if (installed && target === globalThis) return
  if (target === globalThis) installed = true
  target.addEventListener('unhandledrejection', (e) => onUnhandledRejection(e as PromiseRejectionEvent))
}
