/**
 * Namespaced names for MCP tools, as the model sees them.
 *
 *   mcp__<server>__<tool>
 *
 * The prefix is RESERVED: `isServerTool` (agui/agents.ts) claims every name
 * that starts with it, so a browser can never declare a frontend tool that
 * shadows an MCP tool, and a model naming one it was not offered is refused
 * rather than handed to the browser. Server ids cannot contain `_`, so the
 * double underscore separator is unambiguous.
 *
 * OpenAI-compatible function names are `^[A-Za-z0-9_-]{1,64}$`. MCP tool names
 * may also contain `.` and run to 128 characters, so the tool part is
 * sanitised and, when shortened or changed, suffixed with a short hash of the
 * original — the registry keeps the mapping back to the real name.
 */

export const MCP_TOOL_PREFIX = 'mcp__'

export function isMcpToolName(name: string): boolean {
  return name.startsWith(MCP_TOOL_PREFIX)
}

/** Server ids: lowercase, digits, hyphens; no underscores (the separator). */
export const SERVER_ID_RE = /^[a-z][a-z0-9-]{0,23}$/

/** FNV-1a, 32-bit, base36 — short and stable; not a security boundary. */
function shortHash(s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(36).padStart(7, '0').slice(0, 7)
}

export function namespacedToolName(serverId: string, tool: string): string {
  const head = `${MCP_TOOL_PREFIX}${serverId}__`
  const clean = tool.replace(/[^A-Za-z0-9_-]/g, '_')
  const room = 64 - head.length
  if (clean === tool && clean.length <= room) return head + clean
  return `${head}${clean.slice(0, Math.max(1, room - 8))}_${shortHash(tool)}`
}

/** The server id a namespaced name belongs to, or null. */
export function serverOfToolName(name: string): string | null {
  if (!isMcpToolName(name)) return null
  const rest = name.slice(MCP_TOOL_PREFIX.length)
  const i = rest.indexOf('__')
  return i > 0 ? rest.slice(0, i) : null
}
