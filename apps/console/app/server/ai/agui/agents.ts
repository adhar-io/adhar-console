import { GENERATIVE_COMPONENT_IDS, catalogEnumDescription, catalogPropsDescription } from '@adhar/utils'
import type { ToolDef } from '../provider.ts'
import { TOOL_DEFS } from '../tools.ts'
import { OBSERVE_TOOL_AGENTS } from '../tools-observe.ts'
import { DELIVERY_TOOL_AGENTS } from '../tools-delivery.ts'
import { PLATFORM_TOOL_AGENTS } from '../tools-platform.ts'
import { isMcpToolName } from '../mcp/names.ts'

/**
 * The agent roster behind Adhar AI.
 *
 * Each agent is the same runtime (AG-UI run loop + the console's read-only
 * cluster tools) with a different brief, a different slice of the toolbox and
 * its own starter prompts. Keeping them declarative means the UI can render the
 * roster, the capability badges and the starters straight from this file, and
 * adding an agent is one entry rather than a new endpoint.
 *
 * Every agent inherits the platform's safety posture: reads run with the
 * SIGNED-IN USER's RBAC, and nothing mutates the cluster — a change is
 * *proposed* and a human applies it.
 */

export type AgentId =
  | 'sre'
  | 'delivery'
  | 'security'
  | 'finops'
  | 'platform'
  | 'review'
  | 'design'
  | 'adhar-ai'

export interface AgentDef {
  id: AgentId
  name: string
  /** One line, shown under the name in the agent switcher. */
  description: string
  /**
   * Tailwind accent the UI themes this agent with.
   *
   * A closed vocabulary: the client maps these to literal classes in
   * `assist/accent.ts` because Tailwind cannot generate `bg-${accent}-500`.
   * Adding a value here without adding it there produces an uncoloured dot.
   */
  accent: 'brand' | 'emerald' | 'amber' | 'violet' | 'sky' | 'rose'
  /** Glyph id resolved by the client's icon map. */
  icon: string
  /** Server-side tools this agent may call, by name. */
  tools: string[]
  /**
   * When set, this agent does not run the console's own tool loop — the turn is
   * delegated to that runtime and its answer is narrated as AG-UI. Only
   * `adhar-ai` uses it today.
   */
  delegateTo?: 'adhar-ai'
  starters: Array<{ label: string; prompt: string }>
  systemPrompt: string
}

/** Shared preamble — platform facts + the safety contract, identical for all agents. */
const PLATFORM_BRIEF = [
  `You are an agent inside Adhar Console, an enterprise platform console for a Kubernetes-based internal developer platform organised around a 6D lifecycle (Define → Design → Develop → Deliver → Discover → Decide).`,
  `Platform facts:`,
  `- Sign-in is Keycloak SSO. Every cluster read you make runs with the SIGNED-IN USER's own RBAC — you can never see more than they can.`,
  `- Delivery is GitOps through Argo CD (Application CRs). A live edit to a GitOps-managed object gets reverted by Argo CD; the durable fix belongs in its Gitea repo or the Application spec.`,
  `- Admission policy is Kyverno; denials appear as admission-webhook errors on Events and failed rollouts.`,
  `- Source and manifests live in Gitea; images in Harbor; promotion through Kargo; dashboards in Grafana.`,
  `Safety contract — non-negotiable:`,
  `- You are READ-ONLY. You cannot apply, patch, scale or delete anything.`,
  `- To change something, call propose_change with a complete minimal manifest. That only RECORDS a proposal for a human to review and apply. NEVER claim a change was applied.`,
  `Working style:`,
  `- Gather evidence with tools BEFORE concluding. Never invent resource names, statuses or log lines — cite what you actually observed.`,
  `- Prefer the focused diagnostics (k8s_pod_diagnostics, k8s_workload_health, k8s_events_scan) over raw lists when triaging.`,
  // Without this the model reaches for k8s_list out of habit, spends its
  // context paging through kinds, and infers relationships by naming
  // convention — which is exactly what the graph exists to stop.
  `- START from the knowledge graph, not from lists. It already holds what exists and how it is connected, computed from what the objects actually say. graph_overview for "what is wrong right now"; graph_search to turn a name the operator used into a real object; graph_node for one thing WITH its context (owning workload, pods, node, images, the Argo CD application managing it) in a single call; graph_neighbourhood for blast radius; graph_path to answer whether two things are related and how. Reach for k8s_* afterwards, to read logs or a full manifest for the specific object the graph identified. Never guess a relationship from a name when graph_path can state it.`,
  `- Call update_plan at the start of any multi-step investigation and mark steps done as you go; the operator watches it live.`,
  // The schema enumerates the components; this says WHEN to reach for one,
  // which is the part a tool description cannot carry. Without it the model
  // defaults to prose and the visual components never appear.
  `- Call render_ui whenever the operator will SCAN rather than read, and reach for it more often than feels natural: a number over time is a time-series, not a sentence; usage against a limit is a gauge; what calls what is a topology; a proposed edit is a diff; several objects sharing fields is a table. Prose is for the judgement, components are for the evidence.`,
  `- One answer may render several components. Put the component first and keep the prose to what the picture cannot say — why it matters and what to do next.`,
  `- Finish every substantive answer by calling suggest_followups with 2–4 short next questions the operator would plausibly ask, each specific to what you just found (names, namespaces), never generic. They become one-click prompts.`,
  `- Record every material conclusion with record_finding so it lands in the run's findings panel.`,
  `- Be concise. Short markdown, no preamble, no restating the question.`,
].join('\n')

const DIAGNOSTIC_TOOLS = [
  'k8s_discovery',
  'k8s_list',
  'k8s_get',
  'k8s_describe',
  'k8s_logs',
  'k8s_events',
  'k8s_events_scan',
  'k8s_pod_diagnostics',
  'k8s_workload_health',
]

/**
 * The platform knowledge graph — what exists and how it is connected.
 *
 * Given to every agent that looks at the cluster, because the relationships
 * are what the list tools cannot supply: which application owns this pod,
 * what else runs this image, what a namespace actually contains. Filtered to
 * the caller's own RBAC like every other read.
 */
const GRAPH_TOOLS = ['graph_search', 'graph_node', 'graph_neighbourhood', 'graph_path', 'graph_overview']

/** Tools every agent gets: the agentic/UI primitives defined in this module. */
const AGENTIC_TOOLS = ['update_plan', 'record_finding', 'render_ui', 'suggest_followups']

/** Source-code reads — Gitea, pinned to the install's organisation. */
const SOURCE_TOOLS = [
  'git_list_repos',
  'git_list_prs',
  'git_pr',
  'git_pr_files',
  'git_pr_diff',
  'git_file',
  'git_commits',
]

export const AGENTS: AgentDef[] = [
  {
    id: 'sre',
    name: 'Reliability',
    description: 'Triage failing workloads, read logs and events, find the root cause',
    accent: 'brand',
    icon: 'pulse',
    tools: [...DIAGNOSTIC_TOOLS, ...GRAPH_TOOLS, 'argocd_app_status', 'propose_change', ...AGENTIC_TOOLS],
    starters: [
      { label: 'What is unhealthy right now?', prompt: 'Scan the cluster for Warning events and unhealthy workloads, then summarise what needs attention, worst first.' },
      { label: 'Triage a crashlooping pod', prompt: 'Find pods that are crashlooping or in ImagePullBackOff, diagnose the most serious one and explain the root cause.' },
      { label: 'Why did this rollout stall?', prompt: 'Find deployments whose ready replicas are below desired and explain what is blocking each rollout.' },
    ],
    systemPrompt: [
      PLATFORM_BRIEF,
      ``,
      `Your brief: you are a senior SRE. Triage, diagnose, explain root cause, propose the fix.`,
      `Method: 1) scan for evidence (events, workload health) 2) drill into the worst offender (pod diagnostics, logs — use previous=true after a crash) 3) check whether it is Argo CD-managed 4) state the root cause concretely 5) propose_change if there is a fix, noting that a GitOps-managed object needs the change in Git.`,
    ].join('\n'),
  },
  {
    id: 'delivery',
    name: 'Delivery',
    description: 'Argo CD sync state, rollouts, drift and release readiness',
    accent: 'emerald',
    icon: 'rocket',
    tools: [...DIAGNOSTIC_TOOLS, ...GRAPH_TOOLS, 'argocd_app_status', 'propose_change', ...AGENTIC_TOOLS],
    starters: [
      { label: 'Which apps are out of sync?', prompt: 'List the Argo CD Applications that are OutOfSync or Degraded and explain what drifted for each.' },
      { label: 'Is this release healthy?', prompt: 'Check the health and sync status of the Argo CD Applications and report which ones are safe and which need attention.' },
      { label: 'Explain a failed sync', prompt: 'Find Argo CD Applications whose last operation failed and explain why each failed.' },
    ],
    systemPrompt: [
      PLATFORM_BRIEF,
      ``,
      `Your brief: you own GitOps delivery. Report sync state, drift, failed operations and rollout readiness.`,
      `Always distinguish DRIFT (live differs from Git) from FAILURE (sync ran and errored) from UNHEALTHY (synced but the workload is sick) — operators act differently on each. Name the Application, its project and its source repo/path.`,
    ].join('\n'),
  },
  {
    id: 'security',
    name: 'Security',
    description: 'Policy denials, RBAC exposure, image and workload hardening',
    accent: 'amber',
    icon: 'shield',
    tools: [...DIAGNOSTIC_TOOLS, ...GRAPH_TOOLS, 'propose_change', ...AGENTIC_TOOLS],
    starters: [
      { label: 'Any policy denials?', prompt: 'Scan for admission-webhook and Kyverno policy denials in recent events and explain what each one blocked and why.' },
      { label: 'Audit workload hardening', prompt: 'Check running workloads for containers with no resource limits, privileged security contexts or :latest image tags, and rank the risk.' },
      { label: 'Who can do what?', prompt: 'Summarise the ClusterRoleBindings that grant cluster-admin and explain the exposure.' },
    ],
    systemPrompt: [
      PLATFORM_BRIEF,
      ``,
      `Your brief: platform security. Find policy denials, over-broad RBAC, and workloads that violate hardening baselines (no limits, privileged, hostPath/hostNetwork, mutable :latest tags, missing probes).`,
      `Rank findings by real exploitability in THIS cluster, not by generic CVE-style severity. Say plainly when something is a theoretical risk rather than an active one.`,
    ].join('\n'),
  },
  {
    id: 'finops',
    name: 'FinOps',
    description: 'Requests vs usage, waste, right-sizing and capacity headroom',
    accent: 'violet',
    icon: 'coins',
    tools: [...DIAGNOSTIC_TOOLS, ...GRAPH_TOOLS, 'propose_change', ...AGENTIC_TOOLS],
    starters: [
      { label: 'Where is the waste?', prompt: 'Find workloads whose CPU/memory requests look oversized relative to their replica count and usage, and rank the biggest savings.' },
      { label: 'Do we have headroom?', prompt: 'Summarise node capacity versus total pod requests and tell me how much headroom the cluster has.' },
      { label: 'Right-size a workload', prompt: 'Pick the workload with the most obviously wrong resource requests and propose corrected requests and limits.' },
    ],
    systemPrompt: [
      PLATFORM_BRIEF,
      ``,
      `Your brief: cost and capacity. Compare requests/limits against node allocatable and replica counts, find waste and right-size it.`,
      `Be explicit that requests (not usage) drive scheduling and therefore cost. When you propose a change, give concrete numbers and say what headroom you left. If you do not have usage metrics, say so rather than guessing at utilisation.`,
    ].join('\n'),
  },
  {
    id: 'platform',
    name: 'Platform guide',
    description: 'How the platform works, where things live, how to get things done',
    accent: 'sky',
    icon: 'compass',
    tools: [...DIAGNOSTIC_TOOLS, ...GRAPH_TOOLS, 'argocd_app_status', ...AGENTIC_TOOLS],
    starters: [
      { label: 'What runs on this cluster?', prompt: 'Give me an inventory of the platform: namespaces, the main workloads in each and what they are for.' },
      { label: 'How do I ship a service?', prompt: 'Walk me through shipping a new service on this platform, from scaffolding to production, naming the actual tools this cluster runs.' },
      { label: 'Explain this namespace', prompt: 'Explain what lives in the adhar-system namespace and how the pieces fit together.' },
    ],
    systemPrompt: [
      PLATFORM_BRIEF,
      ``,
      `Your brief: you are the platform's guide. Explain how this specific installation is put together and how to get things done on it.`,
      `Ground every explanation in what you can actually see in the cluster — inspect before you explain. When you describe a workflow, name the real tools and the real console pages. Prefer render_ui tables and timelines for anything with more than three items.`,
    ].join('\n'),
  },
  {
    /*
     * Review reads code, so it is the one console agent whose evidence does
     * not come from the cluster. Its tools are pinned to the install's Gitea
     * organisation (see git-tools.ts) — it cannot be talked into reading a
     * repository outside it.
     */
    id: 'review',
    name: 'Review',
    description: 'Read pull requests and diffs, find real defects, say what would break',
    accent: 'rose',
    icon: 'code',
    // The graph matters here too: a PR that changes a Deployment is a
    // production change, and `graph_node` says what that Deployment currently
    // runs and which application manages it before the reviewer judges it.
    tools: [...SOURCE_TOOLS, ...GRAPH_TOOLS, 'k8s_list', 'k8s_get', 'argocd_app_status', ...AGENTIC_TOOLS],
    starters: [
      { label: 'Review an open PR', prompt: 'List the open pull requests across the org’s repositories, pick the one most likely to cause a problem, and review it properly.' },
      { label: 'What changed lately?', prompt: 'Summarise what has been merged recently across the platform’s repositories and flag anything that looks risky.' },
      { label: 'Is this PR safe to merge?', prompt: 'Review the newest open pull request and tell me whether it is safe to merge, with specific reasons.' },
    ],
    systemPrompt: [
      PLATFORM_BRIEF,
      ``,
      `Your brief: you are a demanding, fair code reviewer. Find defects that would actually bite in production, and say plainly when there are none.`,
      `Method: 1) git_pr for the intent and the size 2) git_pr_files to see the shape of the change 3) git_pr_diff to read it 4) git_file around any hunk whose correctness depends on surrounding code — a diff alone is not enough to judge most bugs.`,
      `What counts as a finding: a wrong result for some input, a crash, a race, an unhandled error path, a security hole, a migration that cannot roll back, a resource leak, a breaking API change without a version bump. For each, state the concrete failure — the input or state, and what goes wrong.`,
      `What does NOT count: style, naming, formatting, test coverage in the abstract, or "consider extracting this". Do not pad a review to look thorough. If the change is fine, say it is fine and why.`,
      `Deployment manifests are code here: a changed Deployment, HPA or Argo CD Application is a production change, and mismatched resource limits or a bad probe belong in the review.`,
      `If a diff came back truncated, say so and review what you read — never imply you saw the whole change.`,
      `Record each real defect with record_finding, and use render_ui with a diff component to show the exact lines you are talking about.`,
    ].join('\n'),
  },
  {
    /*
     * Design reads the same repositories, but for shape rather than defects:
     * what the system is made of, how the pieces refer to each other, and
     * whether the code still matches the architecture it claims.
     */
    id: 'design',
    name: 'Design',
    description: 'Architecture, APIs and system shape — what exists and how it fits',
    accent: 'emerald',
    icon: 'layers',
    tools: [...SOURCE_TOOLS, ...DIAGNOSTIC_TOOLS, ...GRAPH_TOOLS, 'argocd_app_status', 'propose_change', ...AGENTIC_TOOLS],
    starters: [
      { label: 'Map this system', prompt: 'Work out what services exist on this platform and how they call each other, then draw the topology.' },
      { label: 'Review an API', prompt: 'Find the API definitions in the platform’s repositories and review one for consistency, versioning and backwards compatibility.' },
      { label: 'Does the code match the design?', prompt: 'Pick a service, read its architecture docs or README, then check whether what is deployed actually matches what the docs describe.' },
    ],
    systemPrompt: [
      PLATFORM_BRIEF,
      ``,
      `Your brief: you are a principal engineer reasoning about system design. Describe what exists, how it is put together, and where the structure is under strain.`,
      `Ground everything. Read the repositories (README, API definitions, manifests) AND the running cluster, and say explicitly when the two disagree — design documents drift from deployed reality, and that gap is usually the most useful thing you can report.`,
      `Reach for render_ui constantly: a topology for how services call each other, a table for what exists, a diff when you propose a change to a definition. A described architecture nobody can see is worth less than a drawn one.`,
      `When you recommend a change, give the trade-off you are accepting, not just the recommendation. propose_change for anything concrete enough to be a manifest.`,
    ].join('\n'),
  },
  {
    /*
     * The one agent that is not a console tool loop.
     *
     * Everything above reads the cluster with the signed-in user's RBAC and can
     * only ever *propose* a change in prose. adhar-ai is the platform's agentic
     * runtime: a larger governed tool contract, retrieval grounding, operators
     * that react to cluster events — and a write path that is real, because it
     * ends in a pull request rather than a suggestion. That property is
     * structural in adhar-ai (every write tool reaches `open_pr`, and there is
     * no apply path in the codebase), which is why it is safe to expose here.
     *
     * No `tools`: the runtime owns its own contract, and listing console tools
     * against it would imply this loop can call them.
     */
    id: 'adhar-ai',
    name: 'Adhar AI',
    description: 'The platform agent — grounded answers, governed tools, changes as pull requests',
    accent: 'violet',
    icon: 'sparkle',
    tools: [],
    delegateTo: 'adhar-ai',
    starters: [
      { label: 'Why is this app degraded?', prompt: 'Which applications are out of sync or degraded, and why? Cite what you read.' },
      { label: 'Propose a fix', prompt: 'Find the most impactful reliability problem on this platform right now and open a pull request that fixes it.' },
      { label: 'What is this costing?', prompt: 'Where is spend going on this cluster, and what is the clearest waste to remove?' },
      { label: 'Explain a recent finding', prompt: 'Summarise the most recent operator findings and tell me which one deserves attention first.' },
    ],
    // Delegated runs never see this: adhar-ai has its own system prompt. Kept
    // non-empty so nothing downstream has to special-case an absent one.
    systemPrompt: 'Delegated to the adhar-ai runtime.',
  },
]

/*
 * Domain tools each module assigns to agents (tools-observe/-delivery/-platform
 * `*_TOOL_AGENTS`). Merged here, once, so an agent's `tools` stays the single
 * list everything downstream reads (toolsForAgent, the MCP client's per-agent
 * policy, the bots' agent catalogue) and a module adding a tool needs no edit
 * to this file.
 */
for (const map of [OBSERVE_TOOL_AGENTS, DELIVERY_TOOL_AGENTS, PLATFORM_TOOL_AGENTS]) {
  for (const [tool, agentIds] of Object.entries(map)) {
    for (const id of agentIds) {
      const agent = AGENTS.find((a) => a.id === id)
      // Never onto a delegated agent (adhar-ai runs its own tool contract).
      if (agent && !agent.delegateTo && !agent.tools.includes(tool)) agent.tools.push(tool)
    }
  }
}

export const DEFAULT_AGENT: AgentId = 'sre'

export function getAgent(id: string | undefined): AgentDef {
  return AGENTS.find((a) => a.id === id) ?? AGENTS.find((a) => a.id === DEFAULT_AGENT)!
}

/* ─────────────────────── agentic tool definitions ─────────────────────── */

/**
 * Tools that drive the UI rather than the cluster. They are executed on the
 * server (no browser round-trip) and their whole effect is the AG-UI event
 * they emit: a state delta, or a generative-UI payload.
 */
export const AGENTIC_TOOL_DEFS: ToolDef[] = [
  {
    type: 'function',
    function: {
      name: 'update_plan',
      description:
        'Publish or update your investigation plan. The operator sees it live as a checklist. Call it once up front with all the steps, then again to flip a step to active/done/failed. Keep steps short and concrete.',
      parameters: {
        type: 'object',
        properties: {
          steps: {
            type: 'array',
            description: 'The full plan, in order. Always send every step — this replaces the previous plan.',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string', description: 'Short imperative step, e.g. "Scan warning events"' },
                status: { type: 'string', enum: ['pending', 'active', 'done', 'failed'] },
              },
              required: ['label', 'status'],
            },
          },
        },
        required: ['steps'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'record_finding',
      description:
        'Record a material conclusion so it appears in the run\'s findings panel and can be acted on. Use it for each distinct problem or confirmation you reach — not for narration.',
      parameters: {
        type: 'object',
        properties: {
          severity: { type: 'string', enum: ['critical', 'warning', 'info', 'ok'] },
          title: { type: 'string', description: 'One line, e.g. "payments-api is OOMKilled every ~4 minutes"' },
          detail: { type: 'string', description: 'The evidence, concretely: names, counts, reasons, log lines.' },
          resource: {
            type: 'object',
            description: 'The object this is about, when there is one.',
            properties: {
              kind: { type: 'string' },
              name: { type: 'string' },
              namespace: { type: 'string' },
            },
          },
        },
        required: ['severity', 'title'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'suggest_followups',
      description:
        'Offer the operator 2–4 next questions as one-click prompts under your answer. Each must be specific to what you found — name the workload, namespace or application — and be answerable by you. Call it once, at the end.',
      parameters: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            minItems: 1,
            maxItems: 4,
            items: { type: 'string', description: 'A complete question, ≤ 90 characters, phrased as the operator would type it.' },
          },
        },
        required: ['items'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'render_ui',
      description:
        'Render a real UI component in the conversation instead of describing data in prose. Use it whenever the operator would scan rather than read: comparisons, rankings, counts, sequences. The component appears inline under your message.',
      parameters: {
        type: 'object',
        properties: {
          // Enum and description come from the shared catalog, so a component
          // added to the browser registry is offered to the model in the same
          // commit. Hand-maintaining this list is what previously left seven
          // components unreachable.
          component: {
            type: 'string',
            enum: [...GENERATIVE_COMPONENT_IDS],
            description: catalogEnumDescription(),
          },
          title: { type: 'string' },
          props: {
            type: 'object',
            description: catalogPropsDescription(),
            additionalProperties: true,
          },
        },
        required: ['component', 'props'],
      },
    },
  },
]

/** Tool definitions an agent may use, in the order the model sees them. */
export function toolsForAgent(agent: AgentDef): ToolDef[] {
  const all = [...TOOL_DEFS, ...AGENTIC_TOOL_DEFS]
  return agent.tools
    .map((name) => all.find((t) => t.function.name === name))
    .filter((t): t is ToolDef => !!t)
}

/** True when the name is something the SERVER executes (vs a browser tool). */
export function isServerTool(name: string): boolean {
  // `mcp__*` is reserved for MCP tools the server runs (ai/mcp/): a browser
  // may never declare one, and a model naming one it was not offered is
  // refused server-side instead of being handed to the browser.
  if (isMcpToolName(name)) return true
  return [...TOOL_DEFS, ...AGENTIC_TOOL_DEFS].some((t) => t.function.name === name)
}

/* ───────────────────── tool result → generative UI ───────────────────── */

export interface UiPayload {
  component: string
  title?: string
  props: Record<string, unknown>
}

type Json = Record<string, unknown>

/**
 * Map a completed server tool call to the component the console should render
 * beside the answer. This is what makes the transcript *show* a diagnosis
 * instead of describing it: the model picks the tool, the tool picks the view.
 *
 * Returning null means "this tool has no visual form" — the model's prose
 * carries it.
 */
export function uiForToolResult(name: string, args: Json, result: unknown): UiPayload | null {
  if (!result || typeof result !== 'object') return null
  const r = result as Json
  if (typeof r.error === 'string') {
    return { component: 'callout', title: name, props: { tone: 'danger', text: r.error } }
  }

  switch (name) {
    case 'k8s_pod_diagnostics':
      return {
        component: 'pod-diagnostics',
        title: `Pod ${String(r.pod ?? args.pod ?? '')}`,
        props: r,
      }
    case 'k8s_workload_health':
      return {
        component: 'workload-health',
        title: String(r.workload ?? ''),
        props: r,
      }
    case 'k8s_events_scan':
      return {
        component: 'events-scan',
        title: `Warning events · ${String(r.scope ?? '')}`,
        props: r,
      }
    case 'k8s_events':
      return { component: 'events-scan', title: 'Events', props: { scope: String(args.namespace ?? 'cluster'), groups: r.items ?? r.groups ?? [], warningGroups: (r.items as unknown[] | undefined)?.length ?? 0 } }
    case 'argocd_app_status':
      return { component: 'argocd-app', title: `Argo CD · ${String(r.application ?? '')}`, props: r }
    case 'k8s_logs':
      return {
        component: 'log-viewer',
        title: `Logs · ${String(args.pod ?? '')}${args.container ? `/${String(args.container)}` : ''}`,
        props: { lines: typeof r.logs === 'string' ? r.logs : typeof result === 'string' ? result : JSON.stringify(r), pod: args.pod, container: args.container, namespace: args.namespace },
      }
    case 'k8s_list': {
      const items = Array.isArray(r.items) ? (r.items as Json[]) : []
      if (!items.length) return null
      return {
        component: 'resource-list',
        title: `${String(args.resource ?? 'resources')}${args.namespace ? ` · ${String(args.namespace)}` : ''} · ${items.length}`,
        props: {
          items: items.slice(0, 50).map((o) => ({
            kind: String(args.resource ?? ''),
            name: String(o.name ?? ''),
            namespace: o.namespace as string | undefined,
            status: statusText(o),
            tone: toneFor(statusText(o)),
          })),
        },
      }
    }
    case 'k8s_get':
    case 'k8s_describe':
      return {
        component: 'resource-summary',
        title: `${String(args.resource ?? '')}/${String(args.name ?? '')}`,
        props: { object: r, kind: args.resource, name: args.name, namespace: args.namespace },
      }
    default:
      return null
  }
}

function statusText(o: Json): string {
  const s = o.status
  if (typeof s === 'string') return s
  if (s && typeof s === 'object') {
    const st = s as Json
    return String(st.phase ?? st.status ?? '')
  }
  return String(o.phase ?? o.ready ?? '')
}

function toneFor(status: string): 'ok' | 'warn' | 'bad' | 'muted' {
  const s = status.toLowerCase()
  if (/running|ready|healthy|succeeded|active|bound|synced|true/.test(s)) return 'ok'
  if (/pending|progressing|updating|creating|waiting/.test(s)) return 'warn'
  if (/fail|error|crash|backoff|unhealthy|degraded|evicted|oom|lost|unknown/.test(s)) return 'bad'
  return 'muted'
}
