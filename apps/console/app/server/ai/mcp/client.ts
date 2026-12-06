/**
 * A hand-written MCP client for the Streamable HTTP transport, dual-era.
 *
 * MODERN (protocol revision 2026-07-28, the current one): stateless. Every
 * request is one POST carrying its protocol version, client info and
 * capabilities in `params._meta`, with the method mirrored into `Mcp-Method`
 * (and the tool name into `Mcp-Name`, parameters marked `x-mcp-header` into
 * `Mcp-Param-*`) so gateways can route without parsing the body. No
 * `initialize`, no session.
 *
 * LEGACY (2025-11-25 and earlier): `initialize` → `notifications/initialized`
 * → requests carrying `Mcp-Session-Id`. agentgateway's MCP federation and the
 * adhar-ai domain servers speak this era today.
 *
 * Era detection follows the spec's backward-compatibility rule: send a modern
 * request; a 4xx whose body is NOT a recognised modern JSON-RPC error
 * (HeaderMismatch -32020, MissingRequiredClientCapability -32021,
 * UnsupportedProtocolVersion -32022, or 404 + -32601) means a legacy server, so
 * fall back to `initialize`. The result is cached per server (per origin, as
 * the spec says) and re-probed if the cached assumption later fails.
 *
 * Responses may be `application/json` or a request-scoped `text/event-stream`;
 * both are read, the SSE one until the response whose id matches ours. Every
 * read is bounded in time (caller signal + per-request timeout) and in size.
 *
 * Nothing here decides policy or caches tool lists — see registry.ts.
 */

export const MCP_PROTOCOL_VERSION = '2026-07-28'
/** Initialization-era revisions we can fall back to, newest first. */
export const LEGACY_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const
export const CLIENT_INFO = { name: 'adhar-console', version: '1.0.0' }

/** Spec-defined modern error codes (basic/index "Error Codes"). */
const HEADER_MISMATCH = -32020
const MISSING_CAPABILITY = -32021
const UNSUPPORTED_VERSION = -32022
const METHOD_NOT_FOUND = -32601

export type McpEra = 'modern' | 'legacy'

/** Why a call failed — the registry's breaker trips on transport faults only, never on a caller's 401. */
export type McpErrorKind = 'transport' | 'timeout' | 'auth' | 'protocol' | 'too_large' | 'input_required' | 'rpc'

export class McpError extends Error {
  constructor(
    message: string,
    readonly kind: McpErrorKind,
    readonly status?: number,
    readonly code?: number,
  ) {
    super(message)
    this.name = 'McpError'
  }
}

export interface ToolAnnotations {
  title?: string
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

export interface McpTool {
  name: string
  title?: string
  description?: string
  inputSchema: Record<string, unknown>
  annotations?: ToolAnnotations
  /** `x-mcp-header` mirrors, validated at list time (invalid tools are dropped). */
  headerParams: Array<{ path: string[]; header: string }>
}

export interface ToolList {
  tools: McpTool[]
  /** Server's freshness hint (absent on legacy servers). */
  ttlMs?: number
  cacheScope?: 'public' | 'private'
  /** Tools dropped as invalid, with why — surfaced in the registry view. */
  rejected: Array<{ name: string; reason: string }>
  serverInfo?: { name?: string; version?: string }
}

export interface ContentBlock {
  type: string
  text?: string
  mimeType?: string
  data?: string
  uri?: string
  name?: string
  resource?: { uri?: string; mimeType?: string; text?: string; blob?: string }
}

export interface ToolCallResult {
  content: ContentBlock[]
  structuredContent?: unknown
  isError: boolean
}

export interface McpClientOptions {
  url: string
  fetch?: typeof fetch
  /** Per-request timeout. */
  timeoutMs?: number
  /** Ceiling on one response body. */
  maxBytes?: number
}

export interface CallCtx {
  /** Bearer to send, or undefined for an unauthenticated server. */
  bearer?: string
  /**
   * Who the call is for. Legacy sessions are kept PER CALLER: a session
   * initialised with one person's token is never reused for another's.
   */
  sessionKey: string
  signal?: AbortSignal
}

interface RpcMessage {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  result?: Record<string, unknown>
  error?: { code: number; message: string; data?: unknown }
}

interface LegacySession {
  id?: string
  version: string
  at: number
}

const MAX_SESSIONS = 500
const SESSION_IDLE_MS = 10 * 60_000
const MAX_LIST_PAGES = 10
const MAX_TOOLS = 500
const TOKEN_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

let rpcSeq = 0
const nextId = () => ++rpcSeq

/* ─────────────────────────── header helpers ─────────────────────────── */

function b64(s: string): string {
  let bin = ''
  for (const b of new TextEncoder().encode(s)) bin += String.fromCharCode(b)
  return btoa(bin)
}

/** Header-safe value, or the spec's `=?base64?…?=` sentinel form. */
export function encodeHeaderValue(v: string): string {
  const plain = /^[\x20-\x7E\t]*$/.test(v) && v === v.trim() && !(v.startsWith('=?base64?') && v.endsWith('?='))
  return plain ? v : `=?base64?${b64(v)}?=`
}

/**
 * Validate a tool's `x-mcp-header` annotations (streamable-http "Schema
 * Extension"): statically reachable through `properties` only, primitive
 * (string/integer/boolean) type, token-syntax name, case-insensitively unique.
 * A violation makes the whole tool invalid, and the spec says to drop it.
 */
export function headerParamsOf(schema: unknown): { ok: true; params: McpTool['headerParams'] } | { ok: false; reason: string } {
  const params: McpTool['headerParams'] = []
  const seen = new Set<string>()
  let failure: string | null = null
  const walk = (node: unknown, path: string[], reachable: boolean) => {
    if (failure || !node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const n of node) walk(n, path, false)
      return
    }
    const o = node as Record<string, unknown>
    if ('x-mcp-header' in o) {
      const h = o['x-mcp-header']
      if (!reachable || path.length === 0) return void (failure = `x-mcp-header at an unreachable location (${path.join('.') || 'root'})`)
      if (typeof h !== 'string' || !h || !TOKEN_RE.test(h)) return void (failure = `invalid x-mcp-header name on ${path.join('.')}`)
      const t = o.type
      if (t !== 'string' && t !== 'integer' && t !== 'boolean') return void (failure = `x-mcp-header on non-primitive ${path.join('.')}`)
      if (seen.has(h.toLowerCase())) return void (failure = `duplicate x-mcp-header ${h}`)
      seen.add(h.toLowerCase())
      params.push({ path, header: h })
    }
    for (const [k, v] of Object.entries(o)) {
      if (k === 'x-mcp-header') continue
      if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) {
        for (const [prop, sub] of Object.entries(v as Record<string, unknown>)) walk(sub, [...path, prop], reachable)
      } else if (v && typeof v === 'object') {
        // items, anyOf/oneOf/allOf/not, if/then/else, $defs, … — not statically reachable.
        walk(v, path, false)
      }
    }
  }
  walk(schema, [], true)
  return failure ? { ok: false, reason: failure } : { ok: true, params }
}

/** `Mcp-Param-*` headers for one call. */
export function paramHeaders(tool: Pick<McpTool, 'headerParams'> | undefined, args: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const { path, header } of tool?.headerParams ?? []) {
    let v: unknown = args
    for (const p of path) v = v && typeof v === 'object' ? (v as Record<string, unknown>)[p] : undefined
    if (v === undefined || v === null) continue
    if (typeof v === 'boolean') out[`mcp-param-${header.toLowerCase()}`] = String(v)
    else if (typeof v === 'number' && Number.isSafeInteger(v)) out[`mcp-param-${header.toLowerCase()}`] = String(v)
    else if (typeof v === 'string') out[`mcp-param-${header.toLowerCase()}`] = encodeHeaderValue(v)
  }
  return out
}

/* ─────────────────────────── body reading ─────────────────────────── */

async function readCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return ''
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => {})
      throw new McpError(`MCP response exceeded ${maxBytes} bytes`, 'too_large')
    }
    chunks.push(value)
  }
  const buf = new Uint8Array(total)
  let off = 0
  for (const c of chunks) {
    buf.set(c, off)
    off += c.byteLength
  }
  return new TextDecoder().decode(buf)
}

/**
 * Read a request-scoped SSE stream until the JSON-RPC response for `id`.
 * Notifications before it (progress, log) are ignored; comment lines are
 * keep-alives. The stream is cancelled as soon as the response arrives.
 */
async function readSseResponse(res: Response, id: number, maxBytes: number): Promise<RpcMessage | null> {
  if (!res.body) return null
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buf = ''
  let total = 0
  const handle = (event: string): RpcMessage | null => {
    const data = event
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).replace(/^ /, ''))
      .join('\n')
    if (!data) return null
    try {
      const msg = JSON.parse(data) as RpcMessage
      if (msg && (msg.result !== undefined || msg.error !== undefined) && (msg.id === id || msg.id === String(id))) return msg
    } catch {
      // a malformed event is skipped, not fatal
    }
    return null
  }
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      total += value.length
      if (total > maxBytes) throw new McpError(`MCP response exceeded ${maxBytes} bytes`, 'too_large')
      buf += value
      let i: number
      while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
        const event = buf.slice(0, i)
        buf = buf.slice(buf[i] === '\r' ? i + 4 : i + 2)
        const hit = handle(event)
        if (hit) return hit
      }
    }
    return buf.trim() ? handle(buf) : null
  } finally {
    await reader.cancel().catch(() => {})
  }
}

/* ─────────────────────────── the client ─────────────────────────── */

interface PostResult {
  status: number
  headers: Headers
  message: RpcMessage | null
}

export class McpClient {
  /** Cached era for this server; null until the first request settles it. */
  era: McpEra | null = null
  /** The version in use: MCP_PROTOCOL_VERSION when modern, the negotiated one when legacy. */
  protocolVersion: string = MCP_PROTOCOL_VERSION
  serverInfo?: { name?: string; version?: string }
  private readonly sessions = new Map<string, LegacySession>()
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private readonly maxBytes: number

  constructor(readonly opts: McpClientOptions) {
    this.fetchImpl = opts.fetch ?? fetch
    this.timeoutMs = opts.timeoutMs ?? 20_000
    this.maxBytes = opts.maxBytes ?? 4 * 1024 * 1024
  }

  /** Every page of `tools/list`, validated. */
  async listTools(ctx: CallCtx): Promise<ToolList> {
    const tools: McpTool[] = []
    const rejected: ToolList['rejected'] = []
    let cursor: string | undefined
    let ttlMs: number | undefined
    let cacheScope: ToolList['cacheScope']
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const result = await this.request('tools/list', cursor ? { cursor } : {}, ctx)
      const list = Array.isArray(result.tools) ? (result.tools as unknown[]) : []
      for (const raw of list) {
        if (tools.length >= MAX_TOOLS) break
        const t = parseTool(raw)
        if ('reason' in t) rejected.push({ name: t.name, reason: t.reason })
        else tools.push(t)
      }
      // Several pages: the shortest freshness wins, and private beats public.
      if (typeof result.ttlMs === 'number') ttlMs = Math.max(0, Math.min(ttlMs ?? Infinity, result.ttlMs))
      if (result.cacheScope === 'private' || cacheScope === 'private') cacheScope = 'private'
      else if (result.cacheScope === 'public') cacheScope = 'public'
      cursor = typeof result.nextCursor === 'string' && result.nextCursor ? result.nextCursor : undefined
      if (!cursor || tools.length >= MAX_TOOLS) break
    }
    for (const r of rejected) console.warn(`[mcp] rejected tool ${r.name} from ${this.opts.url}: ${r.reason}`)
    return { tools, ttlMs, cacheScope, rejected, serverInfo: this.serverInfo }
  }

  async callTool(tool: Pick<McpTool, 'name' | 'headerParams'>, args: Record<string, unknown>, ctx: CallCtx): Promise<ToolCallResult> {
    const result = await this.request('tools/call', { name: tool.name, arguments: args }, ctx, {
      name: tool.name,
      extra: paramHeaders(tool, args),
    })
    if (result.resultType === 'input_required') {
      // MRTR: the server wants elicitation/sampling from a human or a model.
      // The console has no surface for that inside an agent run, so the call
      // fails cleanly rather than half-completing.
      throw new McpError('the tool asked for interactive input, which console agents cannot provide', 'input_required')
    }
    if (result.resultType !== undefined && result.resultType !== 'complete') {
      throw new McpError(`unrecognised resultType ${String(result.resultType)}`, 'protocol')
    }
    return {
      content: Array.isArray(result.content) ? (result.content as ContentBlock[]) : [],
      structuredContent: result.structuredContent,
      isError: result.isError === true,
    }
  }

  /** Forget the legacy session for one caller (or all). */
  dropSessions(sessionKey?: string): void {
    if (sessionKey) this.sessions.delete(sessionKey)
    else this.sessions.clear()
  }

  /* ── dispatch ── */

  async request(
    method: string,
    params: Record<string, unknown>,
    ctx: CallCtx,
    mirror: { name?: string; extra?: Record<string, string> } = {},
  ): Promise<Record<string, unknown>> {
    if (this.era !== 'legacy') {
      const modern = await this.modern(method, params, ctx, mirror)
      if (modern.kind === 'ok') {
        this.era = 'modern'
        this.protocolVersion = MCP_PROTOCOL_VERSION
        return modern.result
      }
      // A server we had down as modern that now answers like a legacy one was
      // redeployed: re-probe rather than fail forever.
      this.era = 'legacy'
      this.protocolVersion = modern.legacyVersion ?? LEGACY_PROTOCOL_VERSIONS[0]
    }
    return await this.legacy(method, params, ctx)
  }

  private signal(ctx: CallCtx): AbortSignal {
    const t = AbortSignal.timeout(this.timeoutMs)
    return ctx.signal ? AbortSignal.any([ctx.signal, t]) : t
  }

  private async post(body: Record<string, unknown>, headers: Record<string, string>, ctx: CallCtx): Promise<PostResult> {
    let res: Response
    const signal = this.signal(ctx)
    try {
      res = await this.fetchImpl(this.opts.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(ctx.bearer ? { authorization: `Bearer ${ctx.bearer}` } : {}),
          ...headers,
        },
        body: JSON.stringify(body),
        signal,
        redirect: 'error',
      })
    } catch (e) {
      throw toMcpError(e, signal)
    }
    try {
      const type = res.headers.get('content-type') ?? ''
      let message: RpcMessage | null = null
      if (typeof body.id === 'number' && type.includes('text/event-stream')) {
        message = await readSseResponse(res, body.id, this.maxBytes)
      } else {
        const text = await readCapped(res, this.maxBytes)
        if (text.trim()) {
          try {
            message = JSON.parse(text) as RpcMessage
          } catch {
            message = null
          }
        }
      }
      return { status: res.status, headers: res.headers, message }
    } catch (e) {
      throw toMcpError(e, signal)
    }
  }

  private async modern(
    method: string,
    params: Record<string, unknown>,
    ctx: CallCtx,
    mirror: { name?: string; extra?: Record<string, string> },
  ): Promise<{ kind: 'ok'; result: Record<string, unknown> } | { kind: 'legacy'; legacyVersion?: string }> {
    const id = nextId()
    const body = {
      jsonrpc: '2.0',
      id,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': MCP_PROTOCOL_VERSION,
          'io.modelcontextprotocol/clientInfo': CLIENT_INFO,
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }
    const res = await this.post(body, {
      'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      'mcp-method': method,
      ...(mirror.name ? { 'mcp-name': encodeHeaderValue(mirror.name) } : {}),
      ...(mirror.extra ?? {}),
    }, ctx)
    authCheck(res.status)
    const err = res.message?.error
    if (res.status >= 400 || err) {
      const code = err?.code
      if (code === UNSUPPORTED_VERSION) {
        const supported = ((err?.data as { supported?: unknown } | undefined)?.supported ?? []) as unknown[]
        const legacy = LEGACY_PROTOCOL_VERSIONS.find((v) => supported.includes(v))
        if (legacy) return { kind: 'legacy', legacyVersion: legacy }
        throw new McpError(`server supports none of our protocol versions (${supported.join(', ') || 'none listed'})`, 'protocol', res.status, code)
      }
      if (code === HEADER_MISMATCH || code === MISSING_CAPABILITY || (res.status === 404 && code === METHOD_NOT_FOUND)) {
        throw new McpError(`${method}: ${err?.message ?? 'rejected'}`, 'rpc', res.status, code)
      }
      // A 4xx without a recognised modern error body is a legacy server.
      if (res.status === 400 || res.status === 404 || res.status === 405 || res.status === 406 || res.status === 415) return { kind: 'legacy' }
      if (res.status >= 500) throw new McpError(`MCP server error ${res.status}`, 'transport', res.status)
      if (err) throw new McpError(`${method}: ${err.message}`, 'rpc', res.status, err.code)
      throw new McpError(`MCP server answered ${res.status}`, 'protocol', res.status)
    }
    const result = res.message?.result
    if (!result || typeof result !== 'object') throw new McpError(`${method}: no result in the response`, 'protocol', res.status)
    const info = (result._meta as Record<string, unknown> | undefined)?.['io.modelcontextprotocol/serverInfo']
    if (info && typeof info === 'object') this.serverInfo = info as McpClient['serverInfo']
    return { kind: 'ok', result }
  }

  /* ── legacy (initialize + session) ── */

  private async initialize(ctx: CallCtx): Promise<LegacySession> {
    const id = nextId()
    const res = await this.post({
      jsonrpc: '2.0',
      id,
      method: 'initialize',
      params: { protocolVersion: this.protocolVersion, capabilities: {}, clientInfo: CLIENT_INFO },
    }, {}, ctx)
    authCheck(res.status)
    const err = res.message?.error
    if (res.status >= 500) throw new McpError(`MCP initialize failed: ${res.status}`, 'transport', res.status)
    if (err || res.status >= 400) throw new McpError(`MCP initialize rejected: ${err?.message ?? res.status}`, 'protocol', res.status, err?.code)
    const result = res.message?.result ?? {}
    const version = typeof result.protocolVersion === 'string' ? result.protocolVersion : ''
    if (!(LEGACY_PROTOCOL_VERSIONS as readonly string[]).includes(version)) {
      throw new McpError(`server negotiated unsupported protocol version ${version || '(none)'}`, 'protocol')
    }
    this.protocolVersion = version
    if (result.serverInfo && typeof result.serverInfo === 'object') this.serverInfo = result.serverInfo as McpClient['serverInfo']
    const session: LegacySession = { id: res.headers.get('mcp-session-id') ?? undefined, version, at: Date.now() }
    // The handshake's closing notification. A server that refuses it is
    // broken, but the session it just minted is still usable — so best effort.
    await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' }, this.legacyHeaders(session), ctx).catch(() => null)
    if (this.sessions.size >= MAX_SESSIONS) {
      const oldest = [...this.sessions.entries()].sort((a, b) => a[1].at - b[1].at)[0]
      if (oldest) this.sessions.delete(oldest[0])
    }
    this.sessions.set(ctx.sessionKey, session)
    return session
  }

  private legacyHeaders(s: LegacySession): Record<string, string> {
    return { 'mcp-protocol-version': s.version, ...(s.id ? { 'mcp-session-id': s.id } : {}) }
  }

  private async legacy(method: string, params: Record<string, unknown>, ctx: CallCtx, retried = false): Promise<Record<string, unknown>> {
    let session = this.sessions.get(ctx.sessionKey)
    if (session && Date.now() - session.at > SESSION_IDLE_MS) {
      this.sessions.delete(ctx.sessionKey)
      session = undefined
    }
    session ??= await this.initialize(ctx)
    const id = nextId()
    const res = await this.post({ jsonrpc: '2.0', id, method, params }, this.legacyHeaders(session), ctx)
    authCheck(res.status)
    // 404 on a request carrying a session id: the session expired server-side.
    if (res.status === 404 && session.id && !retried) {
      this.sessions.delete(ctx.sessionKey)
      return this.legacy(method, params, ctx, true)
    }
    if (res.status >= 500) throw new McpError(`MCP server error ${res.status}`, 'transport', res.status)
    const err = res.message?.error
    if (err) throw new McpError(`${method}: ${err.message}`, 'rpc', res.status, err.code)
    if (res.status >= 400) throw new McpError(`MCP server answered ${res.status}`, 'protocol', res.status)
    const result = res.message?.result
    if (!result || typeof result !== 'object') throw new McpError(`${method}: no result in the response`, 'protocol', res.status)
    session.at = Date.now()
    return result
  }
}

function authCheck(status: number) {
  if (status === 401 || status === 403) {
    throw new McpError(status === 401 ? 'the MCP server did not accept your credentials' : 'you are not allowed to use this MCP server or tool', 'auth', status)
  }
}

function toMcpError(e: unknown, signal: AbortSignal): McpError {
  if (e instanceof McpError) return e
  const msg = e instanceof Error ? e.message : String(e)
  if (signal.aborted) {
    const reason = signal.reason
    const timedOut = reason instanceof DOMException && reason.name === 'TimeoutError'
    return new McpError(timedOut ? 'MCP request timed out' : 'MCP request aborted', timedOut ? 'timeout' : 'transport')
  }
  return new McpError(`MCP transport error: ${msg}`, 'transport')
}

function parseTool(raw: unknown): McpTool | { name: string; reason: string } {
  if (!raw || typeof raw !== 'object') return { name: '(invalid)', reason: 'not an object' }
  const t = raw as Record<string, unknown>
  const name = typeof t.name === 'string' ? t.name : ''
  if (!name || name.length > 128) return { name: name || '(unnamed)', reason: 'name missing or longer than 128 characters' }
  const schema = t.inputSchema
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return { name, reason: 'inputSchema is not an object' }
  const hp = headerParamsOf(schema)
  if (!hp.ok) return { name, reason: hp.reason }
  const ann = t.annotations && typeof t.annotations === 'object' ? (t.annotations as Record<string, unknown>) : undefined
  const bool = (v: unknown) => (typeof v === 'boolean' ? v : undefined)
  return {
    name,
    title: typeof t.title === 'string' ? t.title.slice(0, 200) : typeof ann?.title === 'string' ? ann.title.slice(0, 200) : undefined,
    description: typeof t.description === 'string' ? t.description.slice(0, 4000) : undefined,
    inputSchema: schema as Record<string, unknown>,
    annotations: ann
      ? {
        ...(typeof ann.title === 'string' ? { title: ann.title.slice(0, 200) } : {}),
        readOnlyHint: bool(ann.readOnlyHint),
        destructiveHint: bool(ann.destructiveHint),
        idempotentHint: bool(ann.idempotentHint),
        openWorldHint: bool(ann.openWorldHint),
      }
      : undefined,
    headerParams: hp.params,
  }
}
