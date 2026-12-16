import type { ReactNode } from 'react'

/**
 * Icons for tabs, chosen from the tab's label.
 *
 * Tab rows are declared in a hundred places as `{ id, label }`. Rather than
 * hand-pick an icon at each one (and drift), `Tabs` asks here. Two promises:
 *
 *   • every tab with a text label gets an icon — a label that names a familiar
 *     thing (Logs, Events, YAML, Members, Pipelines) gets that thing's glyph,
 *     and anything else gets one from a neutral pool, picked by the label so
 *     it is the same on every render;
 *   • no two tabs in one row share an icon — each tab takes the first of its
 *     candidates nobody before it took.
 *
 * A tab that sets its own `icon` always wins. Rows of ranges ("7 days",
 * "30 days", "1h") are options of one thing, not different things, and stay
 * plain.
 *
 * 14px, stroke 2.25 — the optical weight rule in icons.tsx.
 */

type Glyph =
  | 'grid' | 'code' | 'lines' | 'clock' | 'chart' | 'box' | 'flow' | 'check' | 'zap' | 'sliders'
  | 'users' | 'shield' | 'network' | 'server' | 'layers' | 'database' | 'bell' | 'file' | 'branch'
  | 'graph' | 'terminal' | 'card' | 'plug' | 'tag' | 'rocket' | 'sync' | 'sparkle' | 'calendar'
  | 'gauge' | 'key' | 'play' | 'help' | 'pen' | 'search' | 'cluster'
  | 'user' | 'link' | 'lock' | 'alert' | 'flag' | 'globe' | 'target' | 'drive' | 'copies' | 'timer' | 'package'
  | 'expand' | 'eye' | 'star' | 'folder' | 'table' | 'pulse' | 'bug' | 'mail' | 'book' | 'image' | 'cloud' | 'cpu' | 'filter' | 'chat'

const PATHS: Record<Glyph, ReactNode> = {
  chat: <path d="M4 5h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1h-8l-5 4v-4H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z" />,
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
  cluster: <><path d="M12 2.5 3.8 7.2v9.6L12 21.5l8.2-4.7V7.2L12 2.5Z" /><circle cx="12" cy="12" r="2.6" /><path d="M12 5v4.4" /><path d="M12 14.6V19" /><path d="m5.9 8.5 3.8 2.2" /><path d="m14.3 13.3 3.8 2.2" /><path d="m18.1 8.5-3.8 2.2" /><path d="m9.7 13.3-3.8 2.2" /></>,
  user: <><circle cx="12" cy="8" r="4" /><path d="M4 21a8 8 0 0 1 16 0" /></>,
  link: <><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" /><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" /></>,
  lock: <><rect x="4.5" y="10.5" width="15" height="10" rx="2" /><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3" /></>,
  alert: <><path d="M12 3.5 2.5 20h19L12 3.5Z" /><path d="M12 10v4.5" /><path d="M12 17.2h.01" /></>,
  flag: <><path d="M5 21V4" /><path d="M5 4h12l-2 4 2 4H5" /></>,
  globe: <><circle cx="12" cy="12" r="9" /><path d="M3 12h18" /><path d="M12 3c2.5 2.5 3.5 5.5 3.5 9s-1 6.5-3.5 9c-2.5-2.5-3.5-5.5-3.5-9S9.5 5.5 12 3Z" /></>,
  target: <><circle cx="12" cy="12" r="9" /><circle cx="12" cy="12" r="4.5" /><path d="M12 12h.01" /></>,
  drive: <><path d="M4 14 6.5 5h11L20 14" /><rect x="3" y="14" width="18" height="6" rx="2" /><path d="M7 17h.01" /><path d="M11 17h.01" /></>,
  copies: <><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" /></>,
  timer: <><circle cx="12" cy="13.5" r="7.5" /><path d="M12 9.5v4l2.5 1.5" /><path d="M9.5 3h5" /></>,
  package: <><path d="M21 8 12 3 3 8v8l9 5 9-5V8Z" /><path d="m7.5 5.5 9 5" /><path d="m3 8 9 5 9-5" /><path d="M12 13v8" /></>,
  expand: <><path d="M14 4h6v6" /><path d="M20 4l-7 7" /><path d="M10 20H4v-6" /><path d="m4 20 7-7" /></>,
  eye: <><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z" /><circle cx="12" cy="12" r="3" /></>,
  star: <path d="m12 3 2.7 5.6 6.1.8-4.5 4.3 1.1 6.1L12 16.9l-5.4 2.9 1.1-6.1-4.5-4.3 6.1-.8L12 3Z" />,
  folder: <path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />,
  table: <><rect x="3" y="4.5" width="18" height="15" rx="2" /><path d="M3 10h18" /><path d="M9.5 10v9.5" /></>,
  pulse: <path d="M2.5 12h4l2.5-6 4 12 2.5-6h6" />,
  bug: <><rect x="8" y="8" width="8" height="11" rx="4" /><path d="M9.5 8a2.5 2.5 0 0 1 5 0" /><path d="M4 13h4" /><path d="M16 13h4" /><path d="m5 19 3-2" /><path d="m19 19-3-2" /><path d="m5 7.5 3 2" /><path d="m19 7.5-3 2" /></>,
  mail: <><rect x="3" y="5" width="18" height="14" rx="2" /><path d="m3.5 7 8.5 6 8.5-6" /></>,
  book: <><path d="M5 4.5h11a3 3 0 0 1 3 3V20H8a3 3 0 0 1-3-3V4.5Z" /><path d="M5 17a3 3 0 0 1 3-3h11" /></>,
  image: <><rect x="3" y="4.5" width="18" height="15" rx="2" /><circle cx="8.5" cy="9.5" r="1.5" /><path d="m4 18 5.5-5 4 3.5 2.5-2 4 3.5" /></>,
  cloud: <path d="M7 18.5a4.5 4.5 0 0 1-.5-9 6 6 0 0 1 11.6 1.6A3.8 3.8 0 0 1 17.5 18.5H7Z" />,
  cpu: <><rect x="6.5" y="6.5" width="11" height="11" rx="2" /><path d="M10 10h4v4h-4z" /><path d="M9.5 3v3.5" /><path d="M14.5 3v3.5" /><path d="M9.5 17.5V21" /><path d="M14.5 17.5V21" /><path d="M3 9.5h3.5" /><path d="M3 14.5h3.5" /><path d="M17.5 9.5H21" /><path d="M17.5 14.5H21" /></>,
  filter: <path d="M3.5 5h17l-6.5 8v5.5l-4 1.5v-7L3.5 5Z" />,
  help: <><circle cx="12" cy="12" r="9" /><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.7.4-1 .9-1 1.7" /><path d="M12 17h.01" /></>,
}

/**
 * Label → glyph, most specific first. A label may match several rules; all of
 * them are its candidates, in this order, so a row can still give every tab a
 * different icon when two labels share their first choice ("Pods" and
 * "ReplicaSets" both start as a box; the second moves on to its next match).
 */
const RULES: ReadonlyArray<readonly [RegExp, Glyph]> = [
  // Kubernetes kinds that sit side by side in one row — one glyph each.
  [/\bcluster ?role ?bindings?\b/, 'lock'],
  [/\brole ?bindings?\b/, 'link'],
  [/\bcluster ?roles?\b/, 'shield'],
  [/\bservice ?accounts?\b/, 'user'],
  [/\broles?\b/, 'key'],
  [/\bstateful ?sets?\b/, 'database'],
  [/\bdaemon ?sets?\b/, 'server'],
  [/\breplica ?sets?\b/, 'copies'],
  [/\bcron ?jobs?\b/, 'timer'],
  [/\b(helm|charts?|packages?|marketplace)\b/, 'package'],
  [/\b(autoscal\w*|scal(e|ing)|hpa|keda)\b/, 'expand'],
  [/\bpersistent ?volume ?claims?\b/, 'link'],
  [/\b(persistent ?volumes?|volumes?|disks?)\b/, 'drive'],
  [/\bstorage ?class(es)?\b/, 'layers'],
  [/\bconfig ?maps?\b/, 'sliders'],
  [/\bnetwork polic(y|ies)\b/, 'shield'],
  [/\bgateway class(es)?\b/, 'layers'],
  [/\bgateways?\b/, 'plug'],
  [/\b(ingress(es)?|domains?|hosts?|dns|url|public)\b/, 'globe'],
  [/\b(endpoints?|targets?|destinations?|slos?|objectives?|goals?)\b/, 'target'],
  [/\bclusters?\b/, 'cluster'],
  [/\b(violations?|warnings?|problems|incidents?|degraded|unhealthy|failed|failures?)\b/, 'alert'],
  [/\b(exceptions?|waivers?|flags?|feature ?(flags|previews))\b/, 'flag'],
  [/\b(work ?logs?|time ?tracking|time spent|time logged)\b/, 'timer'],
  [/\b(comments?|discussions?|chat|conversations?|threads?|feedback)\b/, 'chat'],
  [/\brun reports?\b/, 'chart'],
  [/\b(game ?days?|tonight|today|upcoming)\b/, 'calendar'],
  [/\b(experiments?|faults?|chaos)\b/, 'target'],
  [/\b(no ?sql|documents?)\b/, 'copies'],
  [/\b(vectors?|embeddings?)\b/, 'sparkle'],
  [/\b(caches?|redis|valkey)\b/, 'zap'],
  [/\b(buckets?|objects?|blobs?)\b/, 'package'],
  [/\b(functions?|lambdas?|serverless)\b/, 'code'],
  [/\b(silences?|muted|snoozed)\b/, 'timer'],
  [/\b(attributes?|fields?)\b/, 'tag'],
  [/\blinks?\b/, 'link'],
  [/\b(waterfall|spans?|gantt)\b/, 'lines'],
  [/\b(reported|reporter)\b/, 'flag'],
  [/\b(assigned|assignee)\b/, 'user'],
  [/\b(due|deadlines?)\b/, 'calendar'],
  [/\b(mentioned|mentions?)\b/, 'chat'],
  [/\b(watching|watched|following)\b/, 'eye'],
  [/\b(recently|viewed)\b/, 'clock'],
  // General vocabulary.
  [/\b(yaml|manifest|raw|schema|json|code|source|definitions?|snippets?)\b/, 'code'],
  [/\b(shell|terminal|exec|console|command)\b/, 'terminal'],
  [/\b(audit|history|timeline|activity|recent)\b/, 'clock'],
  [/\bevents?\b/, 'pulse'],
  [/\b(logs?|output|lines?)\b/, 'lines'],
  [/\b(overview|summary|dashboards?|general|home|details|info)\b/, 'grid'],
  [/\b(profile|account|identity|me|mine|you)\b/, 'user'],
  [/\b(triggers?|webhooks?|automation|hooks|actions?)\b/, 'zap'],
  [/\b(schedules?|scheduled|calendar|cycles?|sprints?)\b/, 'calendar'],
  [/\b(pipeline ?runs?|runs?|executions?|jobs?|batch|invoke|launch|start)\b/, 'play'],
  [/\b(pipelines?|workflows?|stages|rollouts?|delivery|promotions?|freight|flows?)\b/, 'flow'],
  [/\b(tasks?|work items|issues|backlog|rules|conditions|steps|checks|approvals)\b/, 'check'],
  [/\b(alerts?|firing|notifications?|silences?|silenced)\b/, 'bell'],
  [/\b(errors?|bugs?|findings|vulnerabilit(y|ies)|misconfigurations)\b/, 'bug'],
  [/\b(secrets?|tokens?|keys?|certificates?|sso|credentials?)\b/, 'key'],
  [/\b(security|polic(y|ies)|compliance|access|permissions?|scans?|sbom|licenses|mfa|sessions?)\b/, 'shield'],
  [/\b(members?|people|teams?|users?|participants|assignee|owner|invitations)\b/, 'users'],
  [/\b(metrics|usage|analytics|insights|trends?|latency|rate|charts?|reports?|velocity|burn(up|down)|observability|signals?)\b/, 'chart'],
  [/\b(quotas?|limits?|limit ranges|capacity|budgets?)\b/, 'gauge'],
  [/\b(settings|configuration|preferences|parameters|properties|environment|inputs?|arguments|options|config|custom)\b/, 'sliders'],
  [/\b(services?|routes?|traffic|connectivity|routing|network(ing)?)\b/, 'network'],
  [/\b(nodes?|infrastructure|compute|workers|engines?|platform|system|operations|runtime)\b/, 'server'],
  [/\b(cpu|memory|resources?)\b/, 'cpu'],
  [/\b(storage|databases?|data|backups?|postgres\w*|queues?|streams?)\b/, 'database'],
  [/\b(namespaces?|projects?|environments|tenancy|organi[sz]ations?|workspace|layers|compositions)\b/, 'layers'],
  [/\b(commits?|branches|prs|pull requests?|repositor(y|ies)|git(ea|ops)?)\b/, 'branch'],
  [/\b(graph|map|diagrams?|topology|depends on|dependencies|impacted by)\b/, 'graph'],
  [/\b(releases?|deploy(ments?)?|deployed|ship)\b/, 'rocket'],
  [/\b(images?|screenshots?|artifacts?)\b/, 'image'],
  [/\b(pods?|workloads?|containers?|builds?|components?|applications?|apps?)\b/, 'box'],
  [/\b(catalog|library|knowledge|documentation|docs|guides?|runbooks?|help)\b/, 'book'],
  [/\b(sync|argo( cd)?|refresh)\b/, 'sync'],
  [/\b(billing|invoices|cost\w*|plans?|payment\w*|pricing)\b/, 'card'],
  [/\b(integrations?|connections?|sources|plugins?|tools|mcp|connectors?)\b/, 'plug'],
  [/\b(labels?|tags?|annotations?|taints)\b/, 'tag'],
  [/\b(ai|assistant|agents?|suggest)\b/, 'sparkle'],
  [/\b(files?( changed)?|pages|notes|templates?|adrs?|text|body|content)\b/, 'file'],
  [/\b(designer|design|canvas|builder|branding|theme|theming|appearance|edit|wireframes?)\b/, 'pen'],
  [/\b(review|tests?|verification|readiness|gates?|coverage)\b/, 'check'],
  [/\b(results?|status|health|healthy|grade|scorecards?|availability)\b/, 'gauge'],
  [/\b(explore|explorer|search|discover|quer(y|ies))\b/, 'search'],
  [/\b(filters?|views?|cohorts?|segments?)\b/, 'filter'],
  [/\b(program|roadmap|okrs?|modules|epics?)\b/, 'calendar'],
  [/\b(starred|favou?rites?|pinned)\b/, 'star'],
  [/\b(preview|watch|sessions?|recordings?|observed)\b/, 'eye'],
  [/\b(email|mail|comms|messages?|messaging)\b/, 'mail'],
  [/\b(folders?|collections?|groups?)\b/, 'folder'],
  [/\b(tables?|lists?|rows?|columns?)\b/, 'table'],
  [/\b(cloud|providers?|saas)\b/, 'cloud'],
  // Second choices, for rows where the first is already taken.
  [/\b(specs?|specifications?)\b/, 'code'],
  [/\b(summary|summaries|totals?)\b/, 'table'],
  [/\breports?\b/, 'file'],
  [/\b(readiness|ready)\b/, 'shield'],
  [/\bpolic(y|ies)\b/, 'check'],
  [/\bpolic(y|ies)\b/, 'sliders'],
  [/\b(runs?|executions?)\b/, 'pulse'],
  [/\brepositor(y|ies)\b/, 'folder'],
  [/\bstorage\b/, 'drive'],
]

/** Neutral glyphs for a label no rule names, and for breaking ties in a row. */
const POOL: readonly Glyph[] = ['grid', 'folder', 'file', 'tag', 'star', 'flag', 'table', 'eye', 'target', 'book', 'layers', 'box', 'filter', 'pulse', 'link', 'package', 'cloud', 'globe', 'image', 'mail']

/** "7 days", "Last 24 hours", "1h", "p95" — options of one thing, not things. */
const RANGE_LIKE = /^\s*((last|past|next)\s+)?\d+\s*\w*(\s+\w+)?\s*$|^\s*p\d+\s*$/i

function words(label: string): string {
  // "PipelineRuns" → "pipeline runs".
  return label.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
}

function hash(s: string): number {
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0
  return h
}

/** Every glyph that could stand for this label, best first; never empty. */
function candidates(label: string): Glyph[] {
  const text = words(label)
  const out: Glyph[] = []
  for (const [re, glyph] of RULES) if (re.test(text) && !out.includes(glyph)) out.push(glyph)
  // The pool, rotated by the label so unrelated tabs do not all start at 'grid'.
  const start = hash(text) % POOL.length
  for (let i = 0; i < POOL.length; i++) {
    const g = POOL[(start + i) % POOL.length]
    if (!out.includes(g)) out.push(g)
  }
  return out
}

function draw(glyph: Glyph): ReactNode {
  return (
    <svg
      data-slot="tab-icon"
      data-glyph={glyph}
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

/** The glyph names one row of labels resolves to — null where a tab gets none. */
export function tabGlyphsFor(labels: ReadonlyArray<unknown>): Array<string | null> {
  const texts = labels.map((l) => (typeof l === 'string' && l.trim() ? l : null))
  const named = texts.filter((t): t is string => t !== null)
  // A row of ranges stays plain; so does a row with nothing to read.
  if (named.length === 0 || named.every((t) => RANGE_LIKE.test(t))) return labels.map(() => null)
  const taken = new Set<Glyph>()
  return texts.map((t) => {
    if (t === null) return null
    const pick = candidates(t).find((g) => !taken.has(g)) ?? null
    if (pick) taken.add(pick)
    return pick
  })
}

/** The icon a label suggests on its own. */
export function tabIconFor(label: unknown): ReactNode {
  const [glyph] = tabGlyphsFor([label])
  return glyph ? draw(glyph as Glyph) : null
}

/**
 * Icons for one row of tabs: each tab's own `icon`, else one chosen from its
 * label — every text-labelled tab gets one, and no two in the row are alike.
 */
export function tabIconsFor(tabs: ReadonlyArray<{ id: string; label: unknown; icon?: ReactNode }>): Map<string, ReactNode> {
  const out = new Map<string, ReactNode>()
  // Tabs that bring their own icon are not asked; the rest share the glyphs.
  const auto = tabs.filter((t) => !t.icon)
  const glyphs = tabGlyphsFor(auto.map((t) => t.label))
  for (const t of tabs) if (t.icon) out.set(t.id, t.icon)
  auto.forEach((t, i) => {
    const g = glyphs[i]
    if (g) out.set(t.id, draw(g as Glyph))
  })
  return out
}
