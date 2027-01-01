import { audit, canI, originOk, resolveClusterBase, resolveIdentity, usingServiceAccountAuth } from './gateway.ts'
import { getK8sServiceToken } from '../tool-registry.ts'
import { connectH1WebSocket } from './ws-h1.ts'

/**
 * Pod exec / attach over WebSocket.
 *
 * The kube-apiserver speaks the `v5.channel.k8s.io` binary sub-protocol for
 * exec: every frame is `[channel byte][payload]` (0 stdin · 1 stdout · 2 stderr
 * · 3 error · 4 resize). The browser's terminal speaks the SAME protocol, so
 * this bridge is a transparent binary relay — we only:
 *   1. authenticate the browser via the session cookie (per-user), and
 *   2. inject the user's bearer token to the apiserver as the
 *      `base64url.bearer.authorization.k8s.io.<token>` sub-protocol (browsers
 *      can't set an `Authorization` header on a WebSocket).
 *
 * Deno's `WebSocket` client honours `DENO_CERT`, so the wss connection to the
 * apiserver's self-signed endpoint is trusted the same way `fetch` is.
 */

const CHANNEL_PROTOCOL = 'v5.channel.k8s.io'

/**
 * The WebSocket base of the cluster the request names — the SAME one the
 * access review below is asked of. It used to be the default cluster always,
 * so with `?cluster=<other>` the permission was checked on one cluster and the
 * shell opened on another. Null for a cluster that is not configured.
 */
export function apiServerWss(cluster?: string | null): string | null {
  const base = resolveClusterBase(cluster)
  if (base === null) return null
  return base.replace(/\/$/, '').replace(/^http:/, 'ws:').replace(/^https:/, 'wss:')
}

function b64url(s: string): string {
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Max stdin buffered before the apiserver socket opens (guards runaway memory). */
const MAX_OUTBOX = 256
/** If the apiserver exec socket hasn't opened in this long, give up. */
const OPEN_TIMEOUT_MS = 15_000

export async function handleExec(req: Request): Promise<Response> {
  const id = await resolveIdentity(req)
  if (!id) return new Response('Unauthorized', { status: 401 })
  // CSRF/clickjacking guard — exec is the most sensitive surface. A cross-origin
  // page must not be able to open a shell with the victim's session cookie.
  if (!originOk(req)) return new Response('Origin not allowed', { status: 403 })
  if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
    return new Response('Expected WebSocket upgrade', { status: 426 })
  }

  const url = new URL(req.url)
  const q = url.searchParams
  const namespace = q.get('namespace')
  const pod = q.get('pod')
  if (!namespace || !pod) return new Response('namespace + pod required', { status: 400 })
  const cluster = q.get('cluster') ?? undefined
  const wssBase = apiServerWss(cluster)
  if (wssBase === null) return new Response('unknown cluster', { status: 400 })

  // Build the apiserver exec URL. `command` may repeat.
  const upstream = new URLSearchParams()
  // Only when it has a value. `container=` (empty) is NOT the same request as
  // omitting it: with the parameter absent the apiserver picks the pod's default
  // container, which is what `kubectl exec` without `-c` relies on. Sending an
  // empty name asks it to resolve a container called "", and how that is treated
  // is version-dependent rather than specified.
  const containerName = (q.get('container') ?? '').trim()
  if (containerName) upstream.set('container', containerName)
  upstream.set('stdin', q.get('stdin') ?? 'true')
  upstream.set('stdout', q.get('stdout') ?? 'true')
  upstream.set('stderr', q.get('stderr') ?? 'true')
  upstream.set('tty', q.get('tty') ?? 'true')
  const cmds = q.getAll('command')
  // No `2>/dev/null` on the exec'd shell: bash draws its prompt and line
  // editing on stderr, so silencing it hid the prompt for the whole session.
  const command = cmds.length
    ? cmds
    : ['/bin/sh', '-c', 'export TERM=xterm-256color; if command -v bash >/dev/null 2>&1; then exec bash -i; fi; exec sh -i']
  for (const c of command) upstream.append('command', c)
  const verb = q.get('attach') === 'true' ? 'attach' : 'exec'
  const execUrl =
    `${wssBase}/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(pod)}/${verb}?${upstream}`

  let clientWs: WebSocket
  let response: Response
  try {
    ;({ socket: clientWs, response } = Deno.upgradeWebSocket(req, { protocol: CHANNEL_PROTOCOL }))
  } catch (e) {
    return new Response(`upgrade failed: ${e instanceof Error ? e.message : e}`, { status: 500 })
  }
  // Carry a refreshed session cookie back on the upgrade response.
  if (id.refreshedCookie) response.headers.append('set-cookie', id.refreshedCookie)

  // Audit the exec/attach session start — this opens a shell in a container.
  audit({
    user: id.user.id,
    action: verb,
    namespace,
    pod,
    container: q.get('container') || undefined,
    command: verb === 'exec' ? command.join(' ') : undefined,
  })

  /*
   * Which credential opens the upstream socket.
   *
   * With apiserver OIDC the user's own token is used and the apiserver applies
   * their RBAC directly. On a managed control plane the console authenticates
   * with its ServiceAccount and impersonates for REST — but a WebSocket cannot
   * carry `Impersonate-*` headers, so we cannot impersonate here. Instead we
   * ask the apiserver, as the user, whether they may `create pods/exec` in this
   * namespace and only then open the socket with the SA token. Authorization is
   * still the user's; only the transport credential differs, and the audit
   * record above already names the real user.
   */
  let upstreamToken = id.token
  if (usingServiceAccountAuth()) {
    const sa = getK8sServiceToken()
    if (!sa) {
      clientWs.close(1011, 'no service account token available for exec')
      return response
    }
    const allowed = await canI(
      id,
      { verb: 'create', resource: 'pods', subresource: verb, namespace, name: pod },
      cluster,
    )
    if (!allowed.allowed) {
      audit({ user: id.user.id, action: `${verb}.denied`, namespace, pod, reason: allowed.reason ?? 'forbidden' })
      clientWs.close(1008, `not authorized to ${verb} in ${namespace}${allowed.reason ? `: ${allowed.reason}` : ''}`)
      return response
    }
    upstreamToken = sa
  }

  const tokenProto = `base64url.bearer.authorization.k8s.io.${b64url(upstreamToken)}`
  // HTTP/1.1-pinned client, not `new WebSocket()`. Deno's built-in socket
  // negotiates h2 over ALPN, and the kube-apiserver does not implement RFC 8441
  // Extended CONNECT — so the upgrade failed with a bare protocol error before
  // authentication was even attempted. See ws-h1.ts.
  const apiWs = connectH1WebSocket(execUrl, [CHANNEL_PROTOCOL, tokenProto])
  clientWs.binaryType = 'arraybuffer'

  const outbox: Array<string | ArrayBufferLike> = []
  let apiOpen = false

  // Abandon the session if the apiserver socket never opens.
  const openTimer = setTimeout(() => {
    if (!apiOpen) {
      try {
        apiWs.close()
      } catch { /* ignore */ }
      try {
        if (clientWs.readyState === WebSocket.OPEN) clientWs.close(1011, 'apiserver exec timeout')
      } catch { /* ignore */ }
    }
  }, OPEN_TIMEOUT_MS)

  apiWs.onmessage = (data) => {
    // Copy out of the read buffer: the frame loop reuses its backing array.
    if (clientWs.readyState === WebSocket.OPEN) clientWs.send(data.slice().buffer)
  }
  apiWs.onclose = (code, reason) => {
    clearTimeout(openTimer)
    try {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close(code === 1006 ? 1011 : code, reason)
    } catch {
      /* already closing */
    }
  }
  apiWs.onerror = (err) => {
    clearTimeout(openTimer)
    try {
      // Pass the apiserver's own reason through — "403 Forbidden" is an RBAC
      // answer the user can act on, and is not the same as a broken channel.
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close(1011, err.message.slice(0, 120))
    } catch {
      /* ignore */
    }
  }

  apiWs.opened
    .then(() => {
      apiOpen = true
      clearTimeout(openTimer)
      for (const m of outbox) apiWs.send(m)
      outbox.length = 0
    })
    .catch(() => {
      /* onerror has already reported it */
    })

  clientWs.onmessage = (e) => {
    const data = e.data as string | ArrayBufferLike
    if (apiOpen) apiWs.send(data)
    else if (outbox.length < MAX_OUTBOX) outbox.push(data)
    else {
      // Client is flooding stdin before the shell is up — drop the session.
      try {
        clientWs.close(1013, 'exec buffer overflow')
      } catch { /* ignore */ }
    }
  }
  clientWs.onclose = () => {
    clearTimeout(openTimer)
    try {
      apiWs.close()
    } catch {
      /* ignore */
    }
  }
  clientWs.onerror = () => {
    try {
      apiWs.close()
    } catch {
      /* ignore */
    }
  }

  return response
}
