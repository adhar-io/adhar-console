/**
 * MCP wire primitives: JSON-RPC 2.0 shapes, the protocol revisions this server
 * speaks, and the error codes it may emit.
 *
 * DUAL-ERA. The current MCP revision is 2026-07-28 ("modern"): stateless,
 * every request carries its protocol version and client capabilities in
 * `params._meta`, there is no `initialize` handshake, no `Mcp-Session-Id`, no
 * GET stream and no `ping`. Most MCP hosts in the field (and agentgateway's
 * federation) still speak the handshake-based revisions 2025-03-26 …
 * 2025-11-25 ("legacy"). This server answers both on the same endpoint, as the
 * 2026-07-28 versioning page allows: a request carrying modern `_meta` is
 * served statelessly; an `initialize` request opens a legacy session.
 *
 * Spec: https://modelcontextprotocol.io/specification/2026-07-28
 */

/** Stateless, per-request-metadata revisions (newest first). */
export const MODERN_VERSIONS = ['2026-07-28'] as const
/** Handshake-based revisions this server still serves (newest first). */
export const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const
export const LATEST_VERSION = MODERN_VERSIONS[0]
export const LATEST_LEGACY_VERSION = LEGACY_VERSIONS[0]
export const ALL_VERSIONS: readonly string[] = [...MODERN_VERSIONS, ...LEGACY_VERSIONS]

export const isModernVersion = (v: unknown): v is string => typeof v === 'string' && (MODERN_VERSIONS as readonly string[]).includes(v)
export const isLegacyVersion = (v: unknown): v is string => typeof v === 'string' && (LEGACY_VERSIONS as readonly string[]).includes(v)

/** `_meta` keys reserved by the spec. */
export const META = {
  protocolVersion: 'io.modelcontextprotocol/protocolVersion',
  clientInfo: 'io.modelcontextprotocol/clientInfo',
  clientCapabilities: 'io.modelcontextprotocol/clientCapabilities',
  serverInfo: 'io.modelcontextprotocol/serverInfo',
  subscriptionId: 'io.modelcontextprotocol/subscriptionId',
  logLevel: 'io.modelcontextprotocol/logLevel',
} as const

/** JSON-RPC 2.0 + MCP error codes. */
export const ERR = {
  PARSE: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  /** MCP 2026-07-28: HTTP headers do not match the body, or are missing. */
  HEADER_MISMATCH: -32020,
  /** MCP 2026-07-28: the request needs a client capability it did not declare. */
  MISSING_CLIENT_CAPABILITY: -32021,
  /** MCP 2026-07-28: the requested protocol version is not served here. */
  UNSUPPORTED_VERSION: -32022,
  /**
   * Application-defined (outside the JSON-RPC reserved range, as the spec asks
   * for codes it does not define): the caller exceeded a rate or concurrency
   * limit. Carried with HTTP 429 and `Retry-After`.
   */
  RATE_LIMITED: -31429,
} as const

export type JsonRpcId = string | number

export interface JsonRpcRequest {
  jsonrpc: '2.0'
  id: JsonRpcId
  method: string
  params?: Record<string, unknown>
}

export interface JsonRpcNotification {
  jsonrpc: '2.0'
  method: string
  params?: Record<string, unknown>
}

export interface JsonRpcError {
  jsonrpc: '2.0'
  id?: JsonRpcId | null
  error: { code: number; message: string; data?: unknown }
}

export interface JsonRpcResult {
  jsonrpc: '2.0'
  id: JsonRpcId
  result: Record<string, unknown>
}

export type Incoming =
  | { kind: 'request'; msg: JsonRpcRequest }
  | { kind: 'notification'; msg: JsonRpcNotification }
  | { kind: 'response' }
  | { kind: 'invalid'; id: JsonRpcId | null; reason: string }

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const isId = (v: unknown): v is JsonRpcId => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))

/**
 * Classify one decoded body. Batches (JSON arrays) are rejected: they were
 * only ever part of 2025-03-26 and were removed in 2025-06-18.
 */
export function classify(body: unknown): Incoming {
  if (Array.isArray(body)) return { kind: 'invalid', id: null, reason: 'JSON-RPC batches are not supported' }
  if (!isObj(body)) return { kind: 'invalid', id: null, reason: 'body must be a JSON-RPC object' }
  const id = isId(body.id) ? body.id : null
  if (body.jsonrpc !== '2.0') return { kind: 'invalid', id, reason: 'jsonrpc must be "2.0"' }
  if (typeof body.method !== 'string') {
    if ('result' in body || 'error' in body) return { kind: 'response' }
    return { kind: 'invalid', id, reason: 'method must be a string' }
  }
  if (body.params !== undefined && !isObj(body.params)) {
    return { kind: 'invalid', id, reason: 'params must be an object' }
  }
  if (!('id' in body)) {
    return { kind: 'notification', msg: { jsonrpc: '2.0', method: body.method, params: body.params as Record<string, unknown> | undefined } }
  }
  // MCP: request ids MUST be a string or integer and MUST NOT be null.
  if (id === null) return { kind: 'invalid', id: null, reason: 'id must be a string or number (not null)' }
  return { kind: 'request', msg: { jsonrpc: '2.0', id, method: body.method, params: body.params as Record<string, unknown> | undefined } }
}

export function rpcError(id: JsonRpcId | null | undefined, code: number, message: string, data?: unknown): JsonRpcError {
  const e: JsonRpcError = { jsonrpc: '2.0', error: { code, message } }
  if (id !== null && id !== undefined) e.id = id
  if (data !== undefined) e.error.data = data
  return e
}

export function rpcResult(id: JsonRpcId, result: Record<string, unknown>): JsonRpcResult {
  return { jsonrpc: '2.0', id, result }
}

/* ───────────── header-value encoding (2026-07-28 §Value Encoding) ───────────── */

const SENTINEL = /^=\?base64\?([A-Za-z0-9+/=]*)\?=$/

/** Decode an `Mcp-Name` / `Mcp-Param-*` value (plain, or the base64 sentinel). Null if malformed. */
export function decodeHeaderValue(raw: string): string | null {
  const m = SENTINEL.exec(raw)
  if (!m) {
    // Plain values: visible ASCII, space and tab only (RFC 9110 field-value).
    return /^[\x20-\x7e\t]*$/.test(raw) ? raw : null
  }
  try {
    const bin = atob(m[1])
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0))
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

/** Methods whose `Mcp-Name` header mirrors `params.name` / `params.uri`. */
export const NAMED_METHODS: Record<string, 'name' | 'uri'> = {
  'tools/call': 'name',
  'prompts/get': 'name',
  'resources/read': 'uri',
}
