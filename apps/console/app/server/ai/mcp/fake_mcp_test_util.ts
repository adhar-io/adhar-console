/**
 * A fake MCP server for tests — one handler, either era.
 *
 *   modern  2026-07-28: stateless; checks MCP-Protocol-Version / Mcp-Method /
 *           Mcp-Name against the body and the `_meta` protocol version.
 *   legacy  2025-11-25: rejects anything before `initialize` with the 400
 *           -32000 "no valid session" a real legacy server sends; mints a
 *           session id; 404s an unknown session.
 *
 * Use `handler` with an injected fetch (`fakeFetch`) or serve it on a port.
 */

export interface FakeTool {
  name: string
  title?: string
  description?: string
  inputSchema?: Record<string, unknown>
  annotations?: Record<string, unknown>
  run?(args: Record<string, unknown>): { content: Array<Record<string, unknown>>; isError?: boolean; structuredContent?: unknown } | Promise<{ content: Array<Record<string, unknown>>; isError?: boolean }>
}

export interface FakeOptions {
  era: 'modern' | 'legacy'
  tools: FakeTool[]
  /** Answer requests as SSE instead of JSON. */
  sse?: boolean
  /** tools/list caching hints (modern). */
  ttlMs?: number
  cacheScope?: 'public' | 'private'
  /** Page size for tools/list pagination. */
  pageSize?: number
  /** Required bearer; anything else → 401. */
  bearer?: string
}

export interface Recorded {
  method: string
  headers: Record<string, string>
  body: Record<string, unknown> | null
}

export function fakeMcp(opts: FakeOptions) {
  const recorded: Recorded[] = []
  const sessions = new Set<string>()
  let failNext = 0
  let seq = 0

  const respond = (id: unknown, payload: Record<string, unknown>, status = 200, headers: Record<string, string> = {}) => {
    const msg = JSON.stringify({ jsonrpc: '2.0', id, ...payload })
    if (opts.sse && status === 200) {
      const body = `: keep-alive\n\nevent: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } })}\n\nevent: message\ndata: ${msg}\n\n`
      return new Response(body, { status, headers: { 'content-type': 'text/event-stream', ...headers } })
    }
    return new Response(msg, { status, headers: { 'content-type': 'application/json', ...headers } })
  }

  const list = (cursor: unknown) => {
    const size = opts.pageSize ?? 1000
    const start = typeof cursor === 'string' ? Number(cursor) : 0
    const page = opts.tools.slice(start, start + size).map((t) => ({
      name: t.name,
      ...(t.title ? { title: t.title } : {}),
      description: t.description ?? `${t.name} tool`,
      inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
      ...(t.annotations ? { annotations: t.annotations } : {}),
    }))
    const next = start + size < opts.tools.length ? String(start + size) : undefined
    return { tools: page, ...(next ? { nextCursor: next } : {}) }
  }

  const call = async (params: Record<string, unknown>) => {
    const tool = opts.tools.find((t) => t.name === params.name)
    if (!tool) return { error: { code: -32602, message: `Unknown tool: ${String(params.name)}` } }
    const out = tool.run ? await tool.run((params.arguments as Record<string, unknown>) ?? {}) : { content: [{ type: 'text', text: `${tool.name} ok` }] }
    return { result: { ...out, isError: out.isError ?? false } }
  }

  async function handler(req: Request): Promise<Response> {
    const headers = Object.fromEntries(req.headers.entries())
    let body: Record<string, unknown> | null = null
    try {
      body = (await req.json()) as Record<string, unknown>
    } catch {
      body = null
    }
    recorded.push({ method: req.method, headers, body })
    if (failNext > 0) {
      failNext--
      return new Response('upstream down', { status: 503 })
    }
    if (opts.bearer && headers.authorization !== `Bearer ${opts.bearer}`) return new Response('unauthorized', { status: 401 })
    if (req.method !== 'POST' || !body) return new Response(null, { status: 405 })
    const id = body.id
    const method = String(body.method ?? '')
    const params = (body.params ?? {}) as Record<string, unknown>

    if (opts.era === 'modern') {
      const meta = (params._meta ?? {}) as Record<string, unknown>
      const version = meta['io.modelcontextprotocol/protocolVersion']
      if (headers['mcp-protocol-version'] !== '2026-07-28' || version !== '2026-07-28') {
        return respond(id, { error: { code: -32022, message: 'Unsupported protocol version', data: { supported: ['2026-07-28'], requested: version } } }, 400)
      }
      if (headers['mcp-method'] !== method) return respond(id, { error: { code: -32020, message: 'Header mismatch: Mcp-Method' } }, 400)
      if (method === 'tools/call' && headers['mcp-name'] !== params.name) return respond(id, { error: { code: -32020, message: 'Header mismatch: Mcp-Name' } }, 400)
      if (method === 'tools/list') {
        return respond(id, { result: { resultType: 'complete', ...list(params.cursor), ...(opts.ttlMs !== undefined ? { ttlMs: opts.ttlMs } : {}), ...(opts.cacheScope ? { cacheScope: opts.cacheScope } : {}), _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'fake-modern', version: '1' } } } })
      }
      if (method === 'tools/call') {
        const out = await call(params)
        return 'error' in out ? respond(id, out) : respond(id, { result: { resultType: 'complete', ...out.result } })
      }
      return respond(id, { error: { code: -32601, message: 'Method not found' } }, 404)
    }

    // legacy
    if (method === 'initialize') {
      const sid = `s-${++seq}`
      sessions.add(sid)
      return respond(id, { result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'fake-legacy', version: '1' } } }, 200, { 'mcp-session-id': sid })
    }
    const sid = headers['mcp-session-id']
    if (!sid) return new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Bad Request: No valid session ID provided' } }), { status: 400, headers: { 'content-type': 'application/json' } })
    if (!sessions.has(sid)) return new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Session not found' } }), { status: 404, headers: { 'content-type': 'application/json' } })
    if (method === 'notifications/initialized') return new Response(null, { status: 202 })
    if (method === 'tools/list') return respond(id, { result: list(params.cursor) })
    if (method === 'tools/call') {
      const out = await call(params)
      return respond(id, out)
    }
    return respond(id, { error: { code: -32601, message: 'Method not found' } })
  }

  return {
    handler,
    recorded,
    /** The next `n` requests fail with 503. */
    failNext(n: number) {
      failNext = n
    },
    /** Forget every legacy session (the server restarted). */
    dropSessions() {
      sessions.clear()
    },
    fetch: ((input: RequestInfo | URL, init?: RequestInit) => handler(new Request(input, init))) as typeof fetch,
  }
}
