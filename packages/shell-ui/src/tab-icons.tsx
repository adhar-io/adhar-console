import type { ReactNode } from 'react'

/**
 * Icons for tabs, chosen from the tab's label.
 *
 * Tab rows are declared in a hundred places as `{ id, label }`. Rather than
 * hand-pick an icon at each one (and drift), `Tabs` asks here: a label that
 * names a familiar thing — Logs, Events, YAML, Members, Pipelines — gets that
 * thing's glyph. A tab that sets its own `icon` always wins.
 *
 * A row is all-or-nothing (`tabIconsFor`): if any tab in it has no icon, none
 * are drawn, because a row with icons on three tabs out of five reads as a
 * mistake. Rows of ranges ("7 days", "30 days") or names therefore stay plain.
 *
 * 14px, stroke 2.25 — the optical weight rule in icons.tsx.
 */

type Glyph =
  | 'grid' | 'code' | 'lines' | 'clock' | 'chart' | 'box' | 'flow' | 'check' | 'zap' | 'sliders'
  | 'users' | 'shield' | 'network' | 'server' | 'layers' | 'database' | 'bell' | 'file' | 'branch'
  | 'graph' | 'terminal' | 'card' | 'plug' | 'tag' | 'rocket' | 'sync' | 'sparkle' | 'calendar'
  | 'gauge' | 'key' | 'play' | 'help' | 'pen' | 'search'

const PATHS: Record<Glyph, ReactNode> = {
  grid: <><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></>,
  code: <><path d="m8 7-5 5 5 5" /><path d="m16 7 5 5-5 5" /></>,
  lines: <><path d="M4 6h16" /><path d="M4 12h16" /><path d="M4 18h10" /></>,
  clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
  chart: <><path d="M4 20V10" /><path d="M10 20V4" /><path d="M16 20v-7" /><path d="M22 20H2" /></>,
  box: <><path d="M21 8 12 3 3 8v8l9 5 9-5V8Z" /><path d="m3 8 9 5 9-5" /><path d="M12 13v8" /></>,
  flow: <><circle cx="5" cy="12" r="2.5" /><circle cx="19" cy="6" r="2.5" /><circle cx="19" cy="18" r="2.5" /><path d="M7.5 12H12" /><path d="M16.5 6H14a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2.5" /></>,
  check: <><path d="m3 6 1.5 1.5L7 5" /><path d="m3 12 1.5 1.5L7 11" /><path d="m3 18 1.5 1.5L7 17" /><path d="M11 6h10" /><path d="M11 12h10" /><path d="M11 18h10" /></>,
  zap: <path d="M13 2 4 14h7l-1 8 9-12h-7l1-8Z" />,
  sliders: <><path d="M4 6h10" /><path d="M18 6h2" /><circle cx="16" cy="6" r="2" /><path d="M4 12h2" /><path d="M10 12h10" /><circle cx="8" cy="12" r="2" /><path d="M4 18h10" /><path d="M18 18h2" /><circle cx="16" cy="18" r="2" /></>,
  users: <><circle cx="9" cy="8" r="3.5" /><path d="M2.5 20a6.5 6.5 0 0 1 13 0" /><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8" /><path d="M18.5 14.5A6.5 6.5 0 0 1 21.5 20" /></>,
  shield: <><path d="M12 3 4 6v6c0 4.5 3.2 7.8 8 9 4.8-1.2 8-4.5 8-9V6l-8-3Z" /><path d="m9 12 2 2 4-4" /></>,
  network: <><circle cx="12" cy="5" r="2.5" /><circle cx="5" cy="19" r="2.5" /><circle cx="19" cy="19" r="2.5" /><path d="M12 7.5V12" /><path d="M12 12 6.5 17" /><path d="m12 12 5.5 5" /></>,
  server: <><rect x="3" y="4" width="18" height="7" rx="2" /><rect x="3" y="13" width="18" height="7" rx="2" /><path d="M7 7.5h.01" /><path d="M7 16.5h.01" /></>,
  layers: <><path d="m12 3 9 5-9 5-9-5 9-5Z" /><path d="m3 13 9 5 9-5" /></>,
  database: <><ellipse cx="12" cy="6" rx="8" ry="3" /><path d="M4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6" /><path d="M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6" /></>,
  bell: <><path d="M6 9a6 6 0 0 1 12 0c0 6 2.5 7 2.5 7h-17S6 15 6 9Z" /><path d="M10 20a2 2 0 0 0 4 0" /></>,
  file: <><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Z" /><path d="M14 3v5h5" /><path d="M9 13h6" /><path d="M9 17h4" /></>,
  branch: <><circle cx="6" cy="5" r="2.5" /><circle cx="6" cy="19" r="2.5" /><circle cx="18" cy="8" r="2.5" /><path d="M6 7.5v9" /><path d="M18 10.5c0 4-6 3-6 6" /></>,
  graph: <><circle cx="5" cy="6" r="2.5" /><circle cx="19" cy="6" r="2.5" /><circle cx="12" cy="18" r="2.5" /><path d="M7.5 6h9" /><path d="m6.3 8.2 4.4 7.6" /><path d="m17.7 8.2-4.4 7.6" /></>,
  terminal: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="m7 10 3 2.5L7 15" /><path d="M13 15h4" /></>,
  card: <><rect x="2.5" y="5" width="19" height="14" rx="2" /><path d="M2.5 10h19" /><path d="M6.5 15h3" /></>,
  plug: <><path d="M9 3v5" /><path d="M15 3v5" /><path d="M6 8h12v3a6 6 0 0 1-12 0V8Z" /><path d="M12 17v4" /></>,
  tag: <><path d="M3 12V4h8l10 10-8 8L3 12Z" /><path d="M7.5 8h.01" /></>,
  rocket: <><path d="M12 15c-1.5-1-3-2.5-3-5 0-4 3-7 6-8 1 3 0 7-3 9.5" /><path d="M9 12 5 13l-1 4 4-1" /><path d="M12 15l1 4 4-1-1-4" /><path d="M5 19l-1 1" /></>,
  sync: <><path d="M21 12a9 9 0 0 1-15.5 6.2L3 16" /><path d="M3 21v-5h5" /><path d="M3 12a9 9 0 0 1 15.5-6.2L21 8" /><path d="M21 3v5h-5" /></>,
  sparkle: <><path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3Z" /><path d="M19 16v4" /><path d="M17 18h4" /></>,
  calendar: <><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M3 10h18" /><path d="M8 3v4" /><path d="M16 3v4" /></>,
  gauge: <><path d="M4 18a9 9 0 1 1 16 0" /><path d="m12 13 4-5" /><circle cx="12" cy="14" r="1.5" /></>,
  key: <><circle cx="8" cy="15" r="4" /><path d="m11 12 9-9" /><path d="m16 7 3 3" /></>,
  play: <><circle cx="12" cy="12" r="9" /><path d="m10 8.5 5 3.5-5 3.5v-7Z" /></>,
  pen: <><path d="m4 20 1-4L16 5l3 3L8 19l-4 1Z" /><path d="m14 7 3 3" /></>,
  search: <><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></>,
  help: <><circle cx="12" cy="12" r="9" /><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.7.4-1 .9-1 1.7" /><path d="M12 17h.01" /></>,
}

/**
 * First match wins, so the specific comes before the general: "Pipeline runs"
 * is a run before it is a pipeline, "Audit log" is history before it is a log.
 */
const RULES: ReadonlyArray<readonly [RegExp, Glyph]> = [
  [/\b(yaml|manifest|raw|schema|json|code|source|definition)s?\b/, 'code'],
  [/\b(shell|terminal|exec)\b/, 'terminal'],
  [/\b(audit|history|timeline|events?|activity|recent)\b/, 'clock'],
  [/\b(logs?|console|output)\b/, 'lines'],
  [/\b(overview|summary|dashboards?|general|home|details|info|profile)\b/, 'grid'],
  [/\b(triggers?|webhooks?|automation|hooks)\b/, 'zap'],
  [/\b(schedules?|scheduled|cron ?jobs?|calendar|cycles?|sprints?)\b/, 'calendar'],
  [/\b(pipeline ?runs?|runs?|executions?|jobs?|batch|invoke)\b/, 'play'],
  [/\b(pipelines?|workflows?|stages|rollouts?|delivery|promotions?|freight|flows?)\b/, 'flow'],
  [/\b(tasks?|work items|issues|backlog|rules|conditions|steps|checks|approvals)\b/, 'check'],
  [/\b(alerts?|firing|notifications?|silences?|silenced|incidents?|warnings?|errors?|problems|violations|findings|exceptions)\b/, 'bell'],
  [/\b(secrets?|tokens?|keys?|certificates?|sso)\b/, 'key'],
  [/\b(security|polic(y|ies)|vulnerabilit(y|ies)|compliance|access|waivers?|permissions?|scans?|sbom|licenses|misconfigurations)\b/, 'shield'],
  [/\b(members?|people|teams?|users?|participants|assignee|owner|roles?|role ?bindings?|cluster ?roles?|cluster ?role ?bindings?|service ?accounts?|invitations)\b/, 'users'],
  [/\b(metrics|usage|analytics|insights|trends?|latency|rate|charts?|reports?|velocity|burn(up|down)|observability|signals?)\b/, 'chart'],
  [/\b(quotas?|limits?|limit ranges|capacity|autoscaling|scale)\b/, 'gauge'],
  [/\b(settings|configuration|preferences|parameters|properties|config ?maps?|environment|inputs?|arguments|options)\b/, 'sliders'],
  [/\b(services?|ingress(es)?|routes?|gateways?|gateway classes|endpoints?|traffic|connectivity|routing|network( policies)?)\b/, 'network'],
  [/\b(nodes?|clusters?|infrastructure|compute|workers)\b/, 'server'],
  [/\b(storage ?class(es)?|persistent ?volume(s| ?claims?)?|volumes?|databases?|data|backups?|postgres.*)\b/, 'database'],
  [/\b(namespaces?|projects?|environments|tenancy|organi[sz]ations?|workspace|layers|compositions)\b/, 'layers'],
  [/\b(commits?|branches|prs|pull requests?|repositor(y|ies)|git(ea|ops)?)\b/, 'branch'],
  [/\b(graph|map|diagram|topology|depends on|dependencies|impacted by)\b/, 'graph'],
  [/\b(releases?|deploy(ments?)?|deployed)\b/, 'rocket'],
  [/\b(pods?|workloads?|stateful ?sets?|daemon ?sets?|replica ?sets?|containers?|images?|builds?|resources?|components?|artifacts?|applications?|apps?|catalog)\b/, 'box'],
  [/\b(sync|argo( cd)?)\b/, 'sync'],
  [/\b(billing|invoices|cost.*|budgets|plans?|payment.*)\b/, 'card'],
  [/\b(integrations?|connections?|sources|destinations|plugins?|tools|mcp|connectors?)\b/, 'plug'],
  [/\b(labels?|tags?|annotations?|taints)\b/, 'tag'],
  [/\b(ai|assistant|agents?)\b/, 'sparkle'],
  [/\b(files?( changed)?|pages|documentation|docs|notes|runbooks?|templates?|adrs?|knowledge)\b/, 'file'],
  [/\b(designer|design|canvas|builder|branding|theme|theming|appearance|edit|wireframes?)\b/, 'pen'],
  [/\b(review|tests?|verification|readiness|gates?|coverage)\b/, 'check'],
  [/\b(results?|status|health|healthy|grade|scorecards?|availability)\b/, 'gauge'],
  [/\b(engines?|platform|system|operations|runtime)\b/, 'server'],
  [/\b(explore|explorer|search|discover|quer(y|ies))\b/, 'search'],
  [/\b(program|plan|roadmap|okrs?|modules|epics?)\b/, 'calendar'],
  [/\b(help)\b/, 'help'],
]

function glyphFor(label: string): Glyph | null {
  // "PipelineRuns" → "pipeline runs"; counts and punctuation are not part of the name.
  const text = label.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
  for (const [re, glyph] of RULES) if (re.test(text)) return glyph
  return null
}

function draw(glyph: Glyph): ReactNode {
  return (
    <svg
      data-slot="tab-icon"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.25"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className="shrink-0 opacity-75"
    >
      {PATHS[glyph]}
    </svg>
  )
}

/** The icon a label suggests, or null when it names nothing recognisable. */
export function tabIconFor(label: unknown): ReactNode {
  if (typeof label !== 'string') return null
  const glyph = glyphFor(label)
  return glyph ? draw(glyph) : null
}

/**
 * Icons for one row of tabs: each tab's own `icon`, else the one its label
 * suggests. All-or-nothing — one tab without an icon and the row stays plain
 * (tabs that brought their own icon keep it either way).
 */
export function tabIconsFor(tabs: ReadonlyArray<{ id: string; label: unknown; icon?: ReactNode }>): Map<string, ReactNode> {
  const out = new Map<string, ReactNode>()
  if (tabs.length < 2) {
    for (const t of tabs) if (t.icon) out.set(t.id, t.icon)
    return out
  }
  const resolved = tabs.map((t) => t.icon ?? tabIconFor(t.label))
  const complete = resolved.every(Boolean)
  tabs.forEach((t, i) => {
    const icon = complete ? resolved[i] : t.icon
    if (icon) out.set(t.id, icon)
  })
  return out
}
