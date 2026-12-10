import { CATEGORY_LABEL, SCENARIOS } from '../../data/chaos-scenarios.ts'

/**
 * The game-day catalogue — ConfigMap `adhar-system/adhar-gameday-catalogue`
 * (design 0026 §8.4). One source for four readers: the composition, the CLI,
 * the scorer and this palette. Older platforms do not have it; then the
 * console's own `SCENARIOS` stand in, which is what the ConfigMap was
 * generated from in the first place.
 */

export const CATALOGUE_NAMESPACE = 'adhar-system'
export const CATALOGUE_CONFIGMAP = 'adhar-gameday-catalogue'
export const SETTINGS_CONFIGMAP = 'adhar-chaos-settings'

export type Blast = 'low' | 'medium' | 'high'
export const BLAST_WEIGHT: Record<Blast, number> = { low: 1, medium: 2, high: 3 }

export interface CatalogueEntry {
  id: string
  fault: string
  family: string
  blast: Blast
  hypothesis: string
  title?: string
  rationale?: string
  /** Default fault knobs. */
  env?: Record<string, string>
  minReplicas?: number
  nodeLevel?: boolean
  probe?: string
  /** Seconds the fault runs by default. */
  seconds?: number
}

export interface Catalogue {
  entries: CatalogueEntry[]
  /** 'platform' = read from the ConfigMap; 'console' = the built-in fallback. */
  source: 'platform' | 'console'
}

const isBlast = (b: unknown): b is Blast => b === 'low' || b === 'medium' || b === 'high'

function entryOf(raw: unknown): CatalogueEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (typeof r.id !== 'string' || typeof r.fault !== 'string') return null
  const env = r.env && typeof r.env === 'object' && !Array.isArray(r.env)
    ? Object.fromEntries(Object.entries(r.env as Record<string, unknown>).filter(([, v]) => typeof v === 'string')) as Record<string, string>
    : undefined
  const seconds = Number(env?.TOTAL_CHAOS_DURATION)
  return {
    id: r.id,
    fault: r.fault,
    family: typeof r.family === 'string' ? r.family : 'other',
    blast: isBlast(r.blast) ? r.blast : 'medium',
    hypothesis: typeof r.hypothesis === 'string' ? r.hypothesis : '',
    ...(typeof r.title === 'string' ? { title: r.title } : {}),
    ...(typeof r.rationale === 'string' ? { rationale: r.rationale } : {}),
    ...(env ? { env } : {}),
    ...(typeof r.minReplicas === 'number' ? { minReplicas: r.minReplicas } : {}),
    ...(typeof r.nodeLevel === 'boolean' ? { nodeLevel: r.nodeLevel } : {}),
    ...(typeof r.probe === 'string' ? { probe: r.probe } : {}),
    ...(Number.isFinite(seconds) && seconds > 0 ? { seconds } : typeof r.seconds === 'number' ? { seconds: r.seconds } : {}),
  }
}

/**
 * Entries from the ConfigMap's data. Accepts every JSON value in it — one key
 * holding an array (`catalogue.json`) or one key per entry — because the
 * reader must not break on a layout change in the generator.
 */
export function parseCatalogue(data: Record<string, string> | undefined): CatalogueEntry[] {
  const out: CatalogueEntry[] = []
  for (const value of Object.values(data ?? {})) {
    let parsed: unknown
    try {
      parsed = JSON.parse(value)
    } catch {
      continue
    }
    const list = Array.isArray(parsed) ? parsed : Array.isArray((parsed as { scenarios?: unknown })?.scenarios) ? (parsed as { scenarios: unknown[] }).scenarios : [parsed]
    for (const raw of list) {
      const e = entryOf(raw)
      if (e && !out.some((x) => x.id === e.id)) out.push(e)
    }
  }
  return out
}

/** The console's built-in scenarios as catalogue entries. */
export function fallbackCatalogue(): CatalogueEntry[] {
  return SCENARIOS.map((s) => ({
    id: s.id,
    fault: s.fault,
    family: s.category,
    blast: s.blast,
    hypothesis: s.hypothesis,
    title: s.title,
    rationale: s.rationale,
    env: s.env,
    seconds: s.seconds,
    nodeLevel: s.fault.startsWith('node-') || s.fault === 'kubelet-service-kill' || s.fault === 'docker-service-kill' || s.fault === 'disk-loss',
  }))
}

export function catalogueFrom(data: Record<string, string> | undefined): Catalogue {
  const entries = parseCatalogue(data)
  return entries.length ? { entries, source: 'platform' } : { entries: fallbackCatalogue(), source: 'console' }
}

export function familyLabel(family: string): string {
  return (CATEGORY_LABEL as Record<string, string>)[family] ?? family.replace(/(^|-)([a-z])/g, (_, d: string, c: string) => `${d ? ' ' : ''}${c.toUpperCase()}`)
}

export function titleOf(e: CatalogueEntry | undefined, id: string): string {
  return e?.title ?? id.replace(/-/g, ' ')
}

/* ─────────────────────────── chaos settings ─────────────────────────── */

export interface Blackout {
  from: string
  to: string
  reason?: string
}

export interface ChaosSettings {
  lever: 'engaged' | 'released'
  reason?: string
  by?: string
  at?: string
  allowProductionGameDays: boolean
  maxRunMinutes: number
  maxConcurrentGameDays: number
  blackouts: Blackout[]
  /** The ConfigMap exists (false on a platform before G0). */
  present: boolean
}

export function parseSettings(data: Record<string, string> | undefined): ChaosSettings {
  const d = data ?? {}
  let blackouts: Blackout[] = []
  try {
    const raw = JSON.parse(d.blackouts || '[]') as unknown
    if (Array.isArray(raw)) {
      blackouts = raw.filter((b): b is Blackout => !!b && typeof b.from === 'string' && typeof b.to === 'string' && !Number.isNaN(Date.parse(b.from)) && !Number.isNaN(Date.parse(b.to)))
    }
  } catch { /* a malformed list reads as none; the server refuses to write one */ }
  const num = (v: string | undefined, dflt: number) => {
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? n : dflt
  }
  return {
    lever: d.safetyLever === 'engaged' ? 'engaged' : 'released',
    ...(d.reason ? { reason: d.reason } : {}),
    ...(d.by ? { by: d.by } : {}),
    ...(d.at ? { at: d.at } : {}),
    allowProductionGameDays: d.allowProductionGameDays === 'true',
    maxRunMinutes: num(d.maxRunMinutes, 240),
    maxConcurrentGameDays: num(d.maxConcurrentGameDays, 3),
    blackouts,
    present: data !== undefined,
  }
}

/** The blackout covering `atMs`, if any. */
export function activeBlackout(s: Pick<ChaosSettings, 'blackouts'>, atMs: number): Blackout | undefined {
  return s.blackouts.find((b) => Date.parse(b.from) <= atMs && atMs < Date.parse(b.to))
}

/** A blackout overlapping [startMs, endMs). */
export function blackoutOverlapping(s: Pick<ChaosSettings, 'blackouts'>, startMs: number, endMs: number): Blackout | undefined {
  return s.blackouts.find((b) => Date.parse(b.from) < endMs && startMs < Date.parse(b.to))
}
