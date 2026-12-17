import type { ChatMessage } from './ai/provider.ts'

/**
 * Platform insights for the "Notifications & Insights" page.
 *
 * The signals are facts read from the cluster with the caller's identity
 * (`collectInsights` in notifications.ts) plus what Adhar AI's operators have
 * recorded. Adhar AI then writes the briefing: which of them matter most, why,
 * and what to do first. The model only ranks and explains — every item it
 * returns must point at signals it was given, so it cannot invent an incident,
 * and links come from the signals, never from the model.
 */

export type InsightArea = 'reliability' | 'delivery' | 'policy' | 'security' | 'capacity' | 'models' | 'ai'

export const AREA_LABEL: Record<InsightArea, string> = {
  reliability: 'Reliability',
  delivery: 'Delivery',
  policy: 'Policy',
  security: 'Security',
  capacity: 'Capacity',
  models: 'Models & agents',
  ai: 'Adhar AI operators',
}

export interface Signal {
  /** Short id the model refers to (`s1`, `s2`, …). */
  id: string
  area: InsightArea
  severity: 'high' | 'medium' | 'low'
  title: string
  description?: string
  href?: string
  /** What "Ask Adhar AI" sends for this signal. */
  prompt?: string
}

export interface BriefItem {
  title: string
  why: string
  action: string
  severity: 'high' | 'medium' | 'low'
  area: InsightArea
  /** The signals this conclusion rests on. */
  refs: string[]
  href?: string
  prompt?: string
}

export interface Brief {
  headline: string
  summary: string
  items: BriefItem[]
}

const RANK = { high: 0, medium: 1, low: 2 } as const

/** Most severe first, then by area so related signals sit together; ids follow that order. */
export function toSignals(raw: Array<Omit<Signal, 'id' | 'severity'> & { severity?: string }>): Signal[] {
  const sev = (s?: string): Signal['severity'] => (s === 'critical' || s === 'high' ? 'high' : s === 'low' ? 'low' : 'medium')
  return raw
    .map((r) => ({ ...r, severity: sev(r.severity) }))
    .sort((a, b) => RANK[a.severity] - RANK[b.severity] || a.area.localeCompare(b.area))
    .map((r, i) => ({ ...r, id: `s${i + 1}` }))
}

const MAX_SIGNALS = 40

export function briefMessages(signals: Signal[]): ChatMessage[] {
  const lines = signals.slice(0, MAX_SIGNALS).map((s) => `${s.id} [${s.area}/${s.severity}] ${s.title}${s.description ? ` — ${s.description.slice(0, 220)}` : ''}`)
  return [
    {
      role: 'system',
      content: [
        'You are Adhar AI, the assistant of an internal developer platform (Kubernetes, Argo CD, Tekton, Kyverno, cert-manager).',
        'You are given the signals the platform currently reports. Write a briefing for the platform team.',
        'Rules: use ONLY the signals given; never invent resources, numbers or causes that are not in them. Merge signals that share a likely cause into one item. At most 6 items, most important first.',
        'Answer with one JSON object and nothing else:',
        '{"headline": string (max 90 chars), "summary": string (2-3 sentences), "items": [{"title": string, "why": string (why it matters, 1-2 sentences), "action": string (the first thing to do, 1 sentence), "refs": [signal ids]}]}',
      ].join('\n'),
    },
    { role: 'user', content: `Signals (${lines.length}):\n${lines.join('\n')}` },
  ]
}

const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '')

/**
 * The model's answer as a briefing, or null when it is not one. Items that
 * cite no known signal are dropped — they would be claims with nothing under
 * them.
 */
export function parseBrief(text: string, signals: Signal[]): Brief | null {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let raw: unknown
  try {
    raw = JSON.parse(text.slice(start, end + 1))
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const byId = new Map(signals.map((s) => [s.id, s]))
  const items: BriefItem[] = []
  for (const it of Array.isArray(o.items) ? o.items : []) {
    if (!it || typeof it !== 'object') continue
    const x = it as Record<string, unknown>
    const refs = (Array.isArray(x.refs) ? x.refs : []).filter((r): r is string => typeof r === 'string' && byId.has(r))
    const title = str(x.title, 140)
    if (!refs.length || !title) continue
    const cited = refs.map((r) => byId.get(r)!)
    // As severe as the worst signal it rests on — the model ranks, it does not grade.
    const worst = cited.reduce<Signal['severity']>((w, s) => (RANK[s.severity] < RANK[w] ? s.severity : w), 'low')
    items.push({
      title,
      why: str(x.why, 400),
      action: str(x.action, 300),
      severity: worst,
      area: cited[0].area,
      refs: [...new Set(refs)],
      href: cited.find((s) => s.href)?.href,
      prompt: `${title}. ${cited.map((s) => s.title).join('; ')}. Investigate this and tell me what to do first.`,
    })
  }
  const headline = str(o.headline, 120)
  if (!headline && !items.length) return null
  return { headline, summary: str(o.summary, 600), items: items.slice(0, 6) }
}
