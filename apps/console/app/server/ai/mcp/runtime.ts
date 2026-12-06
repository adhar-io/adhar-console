import type { K8sIdentity } from '../../k8s/gateway.ts'
import type { ChatMessage, ToolDef } from '../provider.ts'
import { type AiAuditEvent, type AiAuditPayload, boundArgs, buildAuditEvent, recordAiAudit } from '../audit.ts'
import type { AiCaller } from '../caller.ts'
import { openAiStore } from '../history-store.ts'
import { redactObject, redactText } from '../../support/redact.ts'
import { NOOP_TRACE, type RunTrace } from '../telemetry/langfuse.ts'
import { McpError } from './client.ts'
import { approvalTtlMs, argsHash, issueApproval, ReplayGuard, verifyApproval } from './approval.ts'
import { agentAllowed, type EffectivePolicy, effectivePolicy, type PolicyReason, PolicyStore } from './policy.ts'
import { formatToolResult, getMcpRegistry, type McpCaller, mcpLimits, type McpRegistry, type RegistryTool } from './registry.ts'
import { isMcpToolName } from './names.ts'

/**
 * MCP inside the console's agent loop (agui/run.ts).
 *
 *   prepareMcpRun   which MCP tools this run may offer: discovered for the
 *                   caller (as the caller), enabled by policy, allowed for the
 *                   answering agent, capped per run.
 *   call            one model-issued call. `auto` → executed now, as the
 *                   caller. `approval` → NOT executed; a signed approval
 *                   token is minted and the run pauses for the operator.
 *   resume          the operator's decision on the next POST. Verified
 *                   against the token AND the tool call as it stands in the
 *                   resumed messages, redeemed once, and only then executed.
 *
 * Every call and every decision is written to the AI audit trail by the
 * server (`mcp.call`, `approval.decided`), and traced as a tool span.
 */

export interface ApprovalPause {
  kind: 'mcp'
  token: string
  expiresAt: string
  server: { id: string; name: string }
  tool: { id: string; name: string; title?: string; description?: string }
  args: Record<string, unknown>
  risk: 'write' | 'destructive'
  reason: PolicyReason
}

export type McpCallOutcome =
  | { kind: 'result'; content: string; ok: boolean }
  | { kind: 'approval'; approval: ApprovalPause }

export interface McpRunDeps {
  registry: McpRegistry
  policies: PolicyStore
  replay: ReplayGuard
  audit(e: AiAuditEvent): unknown
  now(): number
}

let sharedPolicies: PolicyStore | null = null
let sharedReplay: ReplayGuard | null = null

/** The process-wide policy store (shared with the HTTP handlers so a write invalidates it). */
export function mcpPolicyStore(): PolicyStore {
  sharedPolicies ??= new PolicyStore(openAiStore)
  return sharedPolicies
}

function defaultDeps(): McpRunDeps {
  sharedReplay ??= new ReplayGuard(openAiStore)
  return { registry: getMcpRegistry(), policies: mcpPolicyStore(), replay: sharedReplay, audit: (e) => recordAiAudit(e), now: Date.now }
}

export interface McpRunOptions {
  agentId: string
  identity: K8sIdentity | string
  threadId: string
  /** Who to stamp audit events with; falls back to the identity's user. */
  auditCaller?: Pick<AiCaller, 'id' | 'email' | 'name' | 'tenant' | 'org'>
  signal?: AbortSignal
  trace?: Pick<RunTrace, 'tool' | 'event'>
}

const EMPTY_SCHEMA = { type: 'object', properties: {} }
const MAX_SCHEMA_BYTES = 16 * 1024

function toolDef(t: RegistryTool, p: EffectivePolicy): ToolDef | null {
  let parameters = t.tool.inputSchema
  if (parameters.type !== 'object') parameters = { ...EMPTY_SCHEMA, ...parameters, type: 'object' }
  if (JSON.stringify(parameters).length > MAX_SCHEMA_BYTES) return null
  const title = t.tool.title ?? t.tool.annotations?.title
  const desc = [
    `[MCP · ${t.server.name}]`,
    title && title !== t.tool.name ? `${title}.` : '',
    (t.tool.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 900),
    p.mode === 'approval' ? 'Runs only after the operator approves it in the console; if they decline, do not retry unless asked.' : '',
  ].filter(Boolean).join(' ')
  return { type: 'function', function: { name: t.id, description: desc, parameters } }
}

function safeArgs(json: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(json || '{}')
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

export class McpRun {
  private readonly entries = new Map<string, { tool: RegistryTool; policy: EffectivePolicy }>()
  readonly tools: ToolDef[] = []
  private calls = 0

  constructor(
    private readonly opts: McpRunOptions,
    private readonly caller: McpCaller | null,
    private readonly deps: McpRunDeps,
  ) {}

  /** Whether `name` is an MCP tool offered to THIS run. */
  has(name: string): boolean {
    return this.entries.has(name)
  }

  add(tool: RegistryTool, policy: EffectivePolicy): void {
    const def = toolDef(tool, policy)
    if (!def) return
    this.entries.set(tool.id, { tool, policy })
    this.tools.push(def)
  }

  private auditCaller() {
    if (this.opts.auditCaller) return this.opts.auditCaller
    const u = typeof this.opts.identity === 'string' ? null : this.opts.identity.user
    return { id: u?.id ?? '', email: u?.email ?? '', name: u?.name ?? '', tenant: '', org: null }
  }

  private audit(p: AiAuditPayload) {
    try {
      void this.deps.audit(buildAuditEvent(this.auditCaller(), { threadId: this.opts.threadId, ...p }))
    } catch {
      // auditing never breaks a run
    }
  }

  private async execute(id: string, toolCallId: string, args: Record<string, unknown>, argsJson: string, mode: 'auto' | 'approval'): Promise<{ content: string; ok: boolean }> {
    const e = this.entries.get(id)!
    const trace = this.opts.trace ?? NOOP_TRACE
    const span = trace.tool(id, { toolCallId, args: redactText(argsJson), location: 'server' })
    const started = this.deps.now()
    this.calls++
    let content: string
    let ok = false
    let error: string | undefined
    try {
      const r = await this.deps.registry.call(e.tool, args, this.caller!, this.opts.signal)
      content = formatToolResult(r).content
      ok = !r.isError
      if (r.isError) error = 'tool reported an error'
    } catch (err) {
      error = redactText(err instanceof Error ? err.message : String(err)).slice(0, 300)
      content = JSON.stringify({ error: `${e.tool.server.name}: ${error}` })
    }
    span.end({ output: content, error })
    this.audit({
      type: 'mcp.call',
      toolCallId,
      action: id,
      args: boundArgs(redactObject(args)),
      mcp: { server: e.tool.server.id, tool: e.tool.tool.name, mode, ok, durationMs: Math.max(0, this.deps.now() - started), ...(error ? { error } : {}) },
    })
    return { content, ok }
  }

  /** One model-issued call to an offered MCP tool. */
  async call(toolCallId: string, name: string, argsJson: string): Promise<McpCallOutcome> {
    const e = this.entries.get(name)
    if (!e || !this.caller) return { kind: 'result', content: JSON.stringify({ error: `tool ${name} is not available to this agent` }), ok: false }
    if (this.calls >= mcpLimits().maxCallsPerRun) {
      return { kind: 'result', content: JSON.stringify({ error: 'MCP call limit for this run reached; summarise what you have.' }), ok: false }
    }
    const args = safeArgs(argsJson)
    if (!args) return { kind: 'result', content: JSON.stringify({ error: 'arguments must be a JSON object' }), ok: false }

    if (e.policy.mode === 'auto') {
      const out = await this.execute(name, toolCallId, args, argsJson, 'auto')
      return { kind: 'result', ...out }
    }

    // Approval: mint a token bound to exactly this call and pause.
    const binding = {
      sub: this.caller.id,
      thr: this.opts.threadId,
      tc: toolCallId,
      srv: e.tool.server.id,
      tool: name,
      ah: await argsHash(args),
      agent: this.opts.agentId,
    }
    const { token, claims } = await issueApproval(binding, { now: this.deps.now(), ttlMs: approvalTtlMs() })
    ;(this.opts.trace ?? NOOP_TRACE).event('mcp.approval.requested', { input: { tool: name, toolCallId } })
    return {
      kind: 'approval',
      approval: {
        kind: 'mcp',
        token,
        expiresAt: new Date(claims.exp * 1000).toISOString(),
        server: { id: e.tool.server.id, name: e.tool.server.name },
        tool: { id: name, name: e.tool.tool.name, title: e.tool.tool.title, description: e.tool.tool.description?.slice(0, 500) },
        args,
        risk: e.tool.tool.annotations?.destructiveHint === true || e.policy.reason === 'destructive' ? 'destructive' : 'write',
        reason: e.policy.reason,
      },
    }
  }

  /**
   * Apply the operator's decision carried by a resumed run.
   *
   * `decision` is untrusted browser input ({ toolCallId, token, approved }).
   * The call it names must exist in `convo` as an assistant tool call with no
   * result yet; the token must verify against that call as it stands (tool,
   * argument hash), this caller, this thread and this agent; and it is
   * redeemed once. The result (executed, declined or refused) is inserted into
   * `convo` after the call and returned for the stream.
   */
  async resume(convo: ChatMessage[], decision: unknown): Promise<{ toolCallId: string; toolName: string; content: string } | null> {
    if (!decision || typeof decision !== 'object' || Array.isArray(decision)) return null
    const d = decision as { toolCallId?: unknown; token?: unknown; approved?: unknown }
    if (typeof d.toolCallId !== 'string' || !d.toolCallId || d.toolCallId.length > 200) return null
    const toolCallId = d.toolCallId
    const at = convo.findIndex((m) => m.role === 'assistant' && m.tool_calls?.some((t) => t.id === toolCallId))
    if (at < 0) return null
    if (convo.some((m) => m.role === 'tool' && m.tool_call_id === toolCallId)) return null
    const tc = convo[at].tool_calls!.find((t) => t.id === toolCallId)!
    const name = tc.function.name
    if (!isMcpToolName(name)) return null

    const refuse = (reason: string, approved?: boolean) => {
      this.audit({
        type: 'approval.decided',
        toolCallId,
        action: name,
        approved: false,
        mcp: { server: this.entries.get(name)?.tool.server.id ?? '', tool: this.entries.get(name)?.tool.tool.name ?? name, refused: reason },
        ...(approved !== undefined ? { title: `operator ${approved ? 'approved' : 'declined'}; refused: ${reason}` } : {}),
      })
      ;(this.opts.trace ?? NOOP_TRACE).event('mcp.approval.refused', { input: { tool: name, toolCallId, reason }, level: 'WARNING' })
      return this.insert(convo, at, toolCallId, name, JSON.stringify({ error: `The approval for this call could not be accepted (${reason}); it was not run.` }))
    }

    if (!this.caller) return refuse('no caller identity')
    const args = safeArgs(tc.function.arguments)
    if (!args) return refuse('arguments are not a JSON object')
    const e = this.entries.get(name)
    if (!e) return refuse('the tool is no longer available to this agent')
    const v = await verifyApproval(d.token, {
      sub: this.caller.id,
      thr: this.opts.threadId,
      tc: toolCallId,
      srv: e.tool.server.id,
      tool: name,
      ah: await argsHash(args),
      agent: this.opts.agentId,
    }, { now: this.deps.now() })
    if (!v.ok) return refuse(v.reason === 'mismatch' ? `token does not match this call (${v.field})` : `token ${v.reason.replace('_', ' ')}`, d.approved === true)
    if (!(await this.deps.replay.consume(v.claims))) return refuse('token already used', d.approved === true)

    const approved = d.approved === true
    this.audit({
      type: 'approval.decided',
      toolCallId,
      action: name,
      title: e.tool.tool.title ?? e.tool.tool.name,
      risk: e.tool.tool.annotations?.destructiveHint === true ? 'destructive' : 'write',
      args: boundArgs(redactObject(args)),
      approved,
      mcp: { server: e.tool.server.id, tool: e.tool.tool.name, mode: 'approval' },
    })
    if (!approved) {
      return this.insert(convo, at, toolCallId, name, JSON.stringify({ declined: true, message: 'The operator declined this call. Do not retry it unless they ask.' }))
    }
    if (this.calls >= mcpLimits().maxCallsPerRun) {
      return this.insert(convo, at, toolCallId, name, JSON.stringify({ error: 'MCP call limit for this run reached.' }))
    }
    const out = await this.execute(name, toolCallId, args, tc.function.arguments, 'approval')
    return this.insert(convo, at, toolCallId, name, out.content)
  }

  private insert(convo: ChatMessage[], at: number, toolCallId: string, name: string, content: string) {
    let i = at + 1
    while (i < convo.length && convo[i].role === 'tool') i++
    convo.splice(i, 0, { role: 'tool', tool_call_id: toolCallId, name, content })
    return { toolCallId, toolName: name, content }
  }
}

/**
 * Discover and filter the MCP tools for one run. Never throws: an
 * unreachable server or a missing database means fewer tools, not a failed run.
 */
export async function prepareMcpRun(opts: McpRunOptions, deps: McpRunDeps = defaultDeps()): Promise<McpRun> {
  const identity = typeof opts.identity === 'string' ? null : opts.identity
  // An approval is bound to a person; without a subject there is no one to bind it to.
  const caller: McpCaller | null = identity?.user?.id ? { id: identity.user.id, bearer: identity.token } : null
  const run = new McpRun(opts, caller, deps)
  if (!caller || !deps.registry.servers().length) return run
  try {
    const [{ tools, errors }, stored] = await Promise.all([
      deps.registry.listAll(caller, { signal: opts.signal }),
      deps.policies.all(),
    ])
    for (const [server, error] of Object.entries(errors)) {
      ;(opts.trace ?? NOOP_TRACE).event('mcp.server.unavailable', { input: { server }, output: error, level: 'WARNING' })
    }
    const cap = mcpLimits().maxToolsPerRun
    for (const t of tools) {
      if (run.tools.length >= cap) break
      const p = effectivePolicy(stored, t.server.id, t.tool.name, t.tool.annotations, t.server.trustAnnotations)
      if (!p.enabled || !agentAllowed(p, opts.agentId)) continue
      run.add(t, p)
    }
  } catch (e) {
    if (!(e instanceof McpError)) console.warn('[mcp] preparing tools failed:', e instanceof Error ? e.message : e)
  }
  return run
}

/**
 * Give every assistant tool call without a result a synthetic one, so the
 * conversation is valid for an OpenAI-compatible endpoint (which rejects a
 * tool call left unanswered). A call is left unanswered when a run paused on
 * it and was never resumed — the panel closed, the approval expired, or a
 * second call in the same batch was skipped by the pause.
 */
export function closeDanglingToolCalls(convo: ChatMessage[]): number {
  let added = 0
  for (let i = 0; i < convo.length; i++) {
    const m = convo[i]
    if (m.role !== 'assistant' || !m.tool_calls?.length) continue
    let j = i + 1
    const answered = new Set<string>()
    while (j < convo.length && convo[j].role === 'tool') answered.add(convo[j++].tool_call_id ?? '')
    const missing = m.tool_calls.filter((t) => !answered.has(t.id) && !convo.some((x) => x.role === 'tool' && x.tool_call_id === t.id))
    if (!missing.length) continue
    convo.splice(j, 0, ...missing.map((t) => ({
      role: 'tool' as const,
      tool_call_id: t.id,
      name: t.function.name,
      content: JSON.stringify({ error: 'This call was not run (the run paused before it, or its approval was never given). Call it again if it is still needed.' }),
    })))
    added += missing.length
    i = j + missing.length - 1
  }
  return added
}
