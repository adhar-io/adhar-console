import { TOOL_DEFS } from '../ai/tools.ts'
import { GIT_TOOL_NAMES } from '../ai/git-tools.ts'
import { AGENTS } from '../ai/agui/agents.ts'
import type { ToolDef } from '../ai/provider.ts'
import { OBSERVE_TOOL_TITLES } from '../ai/tools-observe.ts'
import { DELIVERY_TOOL_PATTERNS, DELIVERY_TOOL_TITLES } from '../ai/tools-delivery.ts'
import { PLATFORM_TOOL_PATTERNS, PLATFORM_TOOL_TITLES } from '../ai/tools-platform.ts'
import { type McpConfig, toolPermitted } from './config.ts'

/**
 * What the Adhar MCP server offers: the console's own SERVER tools (the ones
 * Adhar AI's agents call — tools.ts, graph-tools.ts, git-tools.ts), the agents'
 * briefs as prompts, and two small JSON resources.
 *
 * GOVERNANCE. This iteration exposes NO write path. Every tool reads, as the
 * caller; `propose_change` only echoes a proposal back for a human to apply
 * through the console / GitOps. The browser-only agentic tools (update_plan,
 * render_ui, …) are not offered: they drive the console UI, not the platform.
 */

export interface ToolAnnotations {
  title?: string
  readOnlyHint: boolean
  destructiveHint: boolean
  idempotentHint: boolean
  openWorldHint: boolean
}

export interface McpTool {
  name: string
  title: string
  description: string
  inputSchema: Record<string, unknown>
  outputSchema?: Record<string, unknown>
  annotations: ToolAnnotations
}

/* ───────────── input hardening ───────────── */

// Values that end up in apiserver URL PATHS. The cluster tools interpolate them
// unencoded, so a `name` of `../../..` would address a different API path —
// still as the caller and still GET, but not the object the tool promised.
const K8S_NAME = '^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$'
const K8S_GROUP = '^([a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?)?$'
const K8S_VERSION = '^v[0-9]+((alpha|beta)[0-9]+)?$'
const K8S_KIND = '^[A-Za-z][A-Za-z0-9]{0,62}$'

const PATTERNS: Record<string, Record<string, string>> = {
  k8s_list: { group: K8S_GROUP, version: K8S_VERSION, resource: K8S_NAME, namespace: K8S_NAME },
  k8s_get: { group: K8S_GROUP, version: K8S_VERSION, resource: K8S_NAME, namespace: K8S_NAME, name: K8S_NAME },
  k8s_describe: { group: K8S_GROUP, version: K8S_VERSION, resource: K8S_NAME, namespace: K8S_NAME, name: K8S_NAME },
  k8s_logs: { namespace: K8S_NAME, pod: K8S_NAME, container: K8S_NAME },
  k8s_events: { namespace: K8S_NAME, name: K8S_NAME, kind: K8S_KIND },
  k8s_pod_diagnostics: { namespace: K8S_NAME, pod: K8S_NAME },
  k8s_workload_health: { namespace: K8S_NAME, name: K8S_NAME },
  k8s_events_scan: { namespace: K8S_NAME },
  argocd_app_status: { namespace: K8S_NAME, name: K8S_NAME },
  graph_overview: { namespace: K8S_NAME },
  graph_search: { namespace: K8S_NAME },
  ...DELIVERY_TOOL_PATTERNS,
  ...PLATFORM_TOOL_PATTERNS,
}

/* ───────────── per-tool presentation ───────────── */

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
})
const str = { type: 'string' }
const int = { type: 'integer' }
const strArr = { type: 'array', items: str }

interface Meta {
  title: string
  outputSchema?: Record<string, unknown>
  description?: string
}

const META: Record<string, Meta> = {
  k8s_list: {
    title: 'List Kubernetes resources',
    outputSchema: obj({ count: int, items: { type: 'array', items: { type: 'object' } } }, ['count', 'items']),
  },
  k8s_get: { title: 'Get a Kubernetes object', outputSchema: { type: 'object' } },
  k8s_logs: { title: 'Read pod logs' },
  k8s_events: {
    title: 'List Kubernetes events',
    outputSchema: obj({ count: int, events: { type: 'array', items: { type: 'object' } } }, ['count', 'events']),
  },
  k8s_discovery: { title: 'Discover API resource kinds', outputSchema: obj({ kinds: strArr }, ['kinds']) },
  k8s_describe: { title: 'Describe a Kubernetes object' },
  k8s_pod_diagnostics: {
    title: 'Diagnose a pod',
    outputSchema: obj({ pod: str, namespace: str, phase: str, containers: { type: 'array' }, issues: strArr }, ['issues']),
  },
  k8s_workload_health: {
    title: 'Workload rollout health',
    outputSchema: obj({ workload: str, namespace: str, healthy: { type: 'boolean' }, replicas: { type: 'object' } }, ['healthy']),
  },
  k8s_events_scan: {
    title: 'Scan for warning events',
    outputSchema: obj({ scope: str, warningGroups: int, groups: { type: 'array' } }, ['scope', 'groups']),
  },
  argocd_app_status: { title: 'Argo CD application status', outputSchema: { type: 'object' } },
  propose_change: {
    title: 'Propose a change (never applied)',
    description:
      'Record a proposed change to the platform as a complete manifest for a HUMAN to review and apply through the Adhar Console or a GitOps pull request. ' +
      'This tool NEVER applies, patches or deletes anything — the Adhar MCP server has no write path in this release. ' +
      'Returns the proposal back (secrets redacted).',
    outputSchema: obj(
      { status: { type: 'string', const: 'proposed_for_human_review' }, applied: { type: 'boolean', const: false }, summary: str, manifest: {}, howToApply: str },
      ['status', 'applied', 'summary'],
    ),
  },
  git_list_repos: { title: 'List repositories' },
  git_list_prs: { title: 'List pull requests' },
  git_pr: { title: 'Get a pull request' },
  git_pr_files: { title: 'Pull request changed files' },
  git_pr_diff: { title: 'Pull request diff' },
  git_file: { title: 'Read a repository file' },
  git_commits: { title: 'Recent commits' },
  graph_search: { title: 'Search the platform graph' },
  graph_node: { title: 'Graph node with context' },
  graph_neighbourhood: { title: 'Graph neighbourhood (blast radius)' },
  graph_path: { title: 'How two things are related' },
  graph_overview: { title: 'Platform overview' },
  ...Object.fromEntries(
    Object.entries({ ...OBSERVE_TOOL_TITLES, ...DELIVERY_TOOL_TITLES, ...PLATFORM_TOOL_TITLES }).map(([k, title]) => [k, { title }]),
  ),
}

const SUFFIX = ' Runs with YOUR identity and permissions (Kubernetes RBAC / Gitea access); read-only.'

function toMcpTool(def: ToolDef): McpTool {
  const fn = def.function
  const meta = META[fn.name] ?? { title: fn.name }
  const params = structuredClone(fn.parameters ?? { type: 'object', properties: {} }) as {
    type?: string
    properties?: Record<string, Record<string, unknown>>
    required?: string[]
  }
  const props = params.properties ?? {}
  for (const [prop, pattern] of Object.entries(PATTERNS[fn.name] ?? {})) {
    if (props[prop]) props[prop].pattern = pattern
  }
  const inputSchema: Record<string, unknown> = Object.keys(props).length
    ? { ...params, type: 'object', properties: props }
    : { type: 'object', additionalProperties: false }
  const isProposal = fn.name === 'propose_change'
  return {
    name: fn.name,
    title: meta.title,
    description: isProposal ? meta.description! : `${fn.description}${SUFFIX}`,
    inputSchema,
    ...(meta.outputSchema ? { outputSchema: meta.outputSchema } : {}),
    annotations: {
      title: meta.title,
      // Every tool here only reads. propose_change writes nothing anywhere.
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      // The platform's own cluster, graph and Gitea — a closed domain, not the open web.
      openWorldHint: false,
    },
  }
}

/** Every tool the console could serve, in a stable order. */
export const ALL_MCP_TOOLS: readonly McpTool[] = TOOL_DEFS.map(toMcpTool)

export interface CatalogEnv {
  /** Gitea reachable — otherwise the git_* tools could only ever refuse, so they are hidden. */
  gitAvailable: boolean
}

/** The tools this caller is offered: policy (allow/deny) + what is installed. Deterministic order. */
export function visibleTools(cfg: Pick<McpConfig, 'toolsAllow' | 'toolsDeny'>, e: CatalogEnv): McpTool[] {
  return ALL_MCP_TOOLS.filter((t) => toolPermitted(cfg, t.name) && (e.gitAvailable || !GIT_TOOL_NAMES.includes(t.name)))
}

/* ───────────── argument validation (subset of JSON Schema 2020-12) ───────────── */

const MAX_STRING = 8192

function typeOk(type: unknown, v: unknown): boolean {
  switch (type) {
    case 'string':
      return typeof v === 'string'
    case 'number':
      return typeof v === 'number' && Number.isFinite(v)
    case 'integer':
      return typeof v === 'number' && Number.isInteger(v)
    case 'boolean':
      return typeof v === 'boolean'
    case 'object':
      return !!v && typeof v === 'object' && !Array.isArray(v)
    case 'array':
      return Array.isArray(v)
    default:
      return true
  }
}

/** Validate call arguments against a tool's inputSchema. Returns a model-actionable message, or null. */
export function validateArgs(tool: McpTool, args: unknown): string | null {
  if (args === undefined || args === null) args = {}
  if (!typeOk('object', args)) return 'arguments must be a JSON object'
  const a = args as Record<string, unknown>
  const schema = tool.inputSchema as { properties?: Record<string, Record<string, unknown>>; required?: string[]; additionalProperties?: boolean }
  for (const r of schema.required ?? []) {
    if (a[r] === undefined || a[r] === null || a[r] === '') return `missing required argument "${r}"`
  }
  const props = schema.properties ?? {}
  if (schema.additionalProperties === false && Object.keys(a).length) return 'this tool takes no arguments'
  for (const [k, v] of Object.entries(a)) {
    const p = props[k]
    if (!p || v === undefined || v === null) continue
    if (!typeOk(p.type, v)) return `argument "${k}" must be of type ${p.type}`
    if (typeof v === 'string') {
      if (v.length > MAX_STRING) return `argument "${k}" is too long`
      if (typeof p.pattern === 'string' && v !== '' && !new RegExp(p.pattern).test(v)) {
        return `argument "${k}" is not a valid value (expected ${p.pattern})`
      }
    }
    if (Array.isArray(p.enum) && !p.enum.includes(v)) return `argument "${k}" must be one of ${p.enum.join(', ')}`
    if (p.type === 'array' && Array.isArray(v)) {
      const items = p.items as { type?: string } | undefined
      if (v.length > 100) return `argument "${k}" has too many items`
      if (items?.type && !v.every((x) => typeOk(items.type, x))) return `argument "${k}" items must be of type ${items.type}`
    }
  }
  return null
}

/* ───────────── prompts: the console agents' briefs ───────────── */

export interface McpPrompt {
  name: string
  title: string
  description: string
  arguments: Array<{ name: string; description: string; required: boolean }>
}

const AGENTIC_ONLY = new Set(['update_plan', 'record_finding', 'render_ui', 'suggest_followups'])

/** Console agents that run the console's own tool loop (the delegated Adhar AI runtime is not one). */
const PROMPT_AGENTS = AGENTS.filter((a) => !a.delegateTo)

const promptName = (id: string) => `agent-${id}`

export function listPrompts(): McpPrompt[] {
  return PROMPT_AGENTS.map((a) => ({
    name: promptName(a.id),
    title: `${a.name} agent`,
    description: a.description,
    arguments: [{ name: 'task', description: 'What you want the agent to investigate or do', required: false }],
  }))
}

export function getPrompt(
  name: string,
  args: Record<string, unknown> | undefined,
  tools: McpTool[],
): { description: string; messages: Array<{ role: 'user'; content: { type: 'text'; text: string } }> } | null {
  const agent = PROMPT_AGENTS.find((a) => promptName(a.id) === name)
  if (!agent) return null
  const offered = new Set(tools.map((t) => t.name))
  const usable = agent.tools.filter((t) => offered.has(t))
  const consoleOnly = agent.tools.filter((t) => AGENTIC_ONLY.has(t))
  const task = typeof args?.task === 'string' ? args.task.trim().slice(0, 4000) : ''
  const note = [
    '',
    '---',
    'Running over the Adhar MCP server:',
    `- Tools available to you here: ${usable.length ? usable.join(', ') : '(none — ask the operator to enable them)'}.`,
    consoleOnly.length
      ? `- ${consoleOnly.join(', ')} exist only inside the Adhar Console; present plans, findings and follow-ups as concise prose instead.`
      : '',
    '- Every tool runs with the signed-in user\'s own permissions. Nothing can be applied over MCP: propose_change only returns a proposal for a human.',
  ].filter(Boolean).join('\n')
  const text = `${agent.systemPrompt}\n${note}${task ? `\n\n---\nTask:\n${task}` : ''}`
  return { description: agent.description, messages: [{ role: 'user', content: { type: 'text', text } }] }
}

/* ───────────── resources ───────────── */

export interface McpResource {
  uri: string
  name: string
  title: string
  description: string
  mimeType: string
}

export const RESOURCES: McpResource[] = [
  {
    uri: 'adhar://agents',
    name: 'agents',
    title: 'Adhar AI agent catalog',
    description: 'The console agents (roles, descriptions, the MCP tools each uses, and the prompt that carries its brief).',
    mimeType: 'application/json',
  },
  {
    uri: 'adhar://mcp/policy',
    name: 'policy',
    title: 'MCP server policy',
    description: 'What this server lets you do: identity model, read-only governance, exposed tools and the limits that apply to you.',
    mimeType: 'application/json',
  },
]

export function readResource(uri: string, cfg: McpConfig, tools: McpTool[]): string | null {
  if (uri === 'adhar://agents') {
    const offered = new Set(tools.map((t) => t.name))
    return JSON.stringify({
      agents: PROMPT_AGENTS.map((a) => ({
        id: a.id,
        name: a.name,
        description: a.description,
        prompt: promptName(a.id),
        tools: a.tools.filter((t) => offered.has(t)),
        starters: a.starters,
      })),
    })
  }
  if (uri === 'adhar://mcp/policy') {
    return JSON.stringify({
      identity: 'Every call runs as the user who authorised this client (Kubernetes RBAC via the console gateway; Gitea as that user).',
      writes: 'none — read-only in this release; propose_change returns a proposal for a human to apply',
      tools: tools.map((t) => t.name),
      limits: {
        toolCallsPerUserPerMinute: cfg.rate.userPerMin,
        toolCallsPerClientPerMinute: cfg.rate.clientPerMin,
        requestsPerUserPerMinute: cfg.rate.requestsPerMin,
        concurrentCallsPerUser: cfg.maxConcurrentPerUser,
        toolTimeoutMs: cfg.toolTimeoutMs,
      },
      audit: 'Every tool call is recorded (who, client, tool, argument hash, outcome, latency).',
    })
  }
  return null
}
