import type { Finding, UiBlock } from '../agui/store.ts'
import { type CanvasDoc, type CanvasEdge, type CanvasNode, type EntityNode, type EventNode, type FrameNode, type Severity, sizeOf } from './model.ts'

/**
 * Where things go on the canvas. Pure functions of the document, so the board,
 * the agent's actions and the tests all get the same answer.
 *
 *   • `placeNew`        — a free spot for one new node (beside `near`, or after
 *                         everything else), never on top of an existing node;
 *   • `incidentLayout`  — the incident map: a TIMELINE lane (timeline items,
 *                         warning-event groups and the agent's findings, in time
 *                         order) above a TOPOLOGY lane (the topology blocks'
 *                         graphs plus every resource a finding names), with each
 *                         finding linked to the thing it affects. Idempotent: it
 *                         replaces what it generated last time and never moves
 *                         what the operator placed;
 *   • `arrangeLayout`   — tidy the operator's own nodes into rows.
 */

interface Rect { x: number; y: number; w: number; h: number }

const GAP = 32

function rectOf(n: CanvasNode): Rect {
  const { w, h } = sizeOf(n)
  return { x: n.x, y: n.y, w, h }
}

const overlaps = (a: Rect, b: Rect, pad = 12) =>
  a.x < b.x + b.w + pad && a.x + a.w + pad > b.x && a.y < b.y + b.h + pad && a.y + a.h + pad > b.y

export function bounds(nodes: CanvasNode[], size: (n: CanvasNode) => { w: number; h: number } = sizeOf): Rect | null {
  if (!nodes.length) return null
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity
  for (const n of nodes) {
    const r = { x: n.x, y: n.y, ...size(n) }
    x1 = Math.min(x1, r.x); y1 = Math.min(y1, r.y)
    x2 = Math.max(x2, r.x + r.w); y2 = Math.max(y2, r.y + r.h)
  }
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 }
}

/** A free top-left for a node of `size`: right of `nearId` when given, else after the existing content. */
export function placeNew(doc: CanvasDoc, size: { w: number; h: number }, nearId?: string): { x: number; y: number } {
  // Frames are backdrops; a note dropped inside a lane is fine.
  const solid = doc.nodes.filter((n) => n.kind !== 'frame')
  const near = nearId ? solid.find((n) => n.id === nearId) : undefined
  const box = bounds(solid)
  let x: number, y: number
  if (near) {
    const r = rectOf(near)
    x = r.x + r.w + GAP
    y = r.y
  } else if (!box) {
    return { x: 0, y: 0 }
  } else if (box.w + size.w + GAP <= 1800) {
    x = box.x + box.w + GAP
    y = box.y
  } else {
    x = box.x
    y = box.y + box.h + GAP
  }
  const rects = solid.map(rectOf)
  for (let i = 0; i < 200 && rects.some((r) => overlaps({ x, y, w: size.w, h: size.h }, r)); i++) y += 40
  return { x: Math.round(x), y: Math.round(y) }
}

/* ─────────────────────────────── time ─────────────────────────────── */

/**
 * When something happened, as epoch ms — from whatever the agent wrote: an ISO
 * stamp, `5m ago` / `-2h`, or a bare `14:05[:30]` (today, relative to `now`).
 * Undefined when it cannot tell; such items keep their given order.
 */
export function parseWhen(s: string | undefined, now: number): number | undefined {
  if (!s) return undefined
  const v = s.trim().toLowerCase()
  const rel = /^-?(\d+(?:\.\d+)?)\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|day|days)\b(?:\s*ago)?$/.exec(v)
  if (rel) {
    const n = Number(rel[1])
    const unit = rel[2][0] === 's' ? 1_000 : rel[2][0] === 'm' ? 60_000 : rel[2][0] === 'h' ? 3_600_000 : 86_400_000
    return now - n * unit
  }
  const hm = /^(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(?:utc|z))?$/.exec(v)
  if (hm) {
    const d = new Date(now)
    const utc = /utc|z$/.test(v)
    if (utc) d.setUTCHours(Number(hm[1]), Number(hm[2]), Number(hm[3] ?? 0), 0)
    else d.setHours(Number(hm[1]), Number(hm[2]), Number(hm[3] ?? 0), 0)
    return d.getTime()
  }
  // Only things that look like dates: Date.parse accepts far too much ("1").
  if (/\d{4}-\d{2}-\d{2}|\d{1,2}\s+[a-z]{3}|[a-z]{3}\s+\d{1,2}/.test(v)) {
    const t = Date.parse(s)
    if (Number.isFinite(t)) return t
  }
  return undefined
}

/* ───────────────────────────── incident map ───────────────────────────── */

const str = (v: unknown) => (typeof v === 'string' ? v : v == null ? '' : String(v))
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') as Record<string, unknown>[] : [])
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'x'

function severityOf(v: unknown): Severity {
  const s = str(v).toLowerCase()
  if (/crit|bad|error|fail|danger/.test(s)) return 'critical'
  if (/warn/.test(s)) return 'warning'
  if (/^ok$|success|pass|healthy|resolved/.test(s)) return 'ok'
  return 'info'
}

function statusSeverity(status: string): Severity | undefined {
  const v = status.toLowerCase()
  if (!v) return undefined
  if (/fail|error|crash|backoff|unhealthy|degraded|evict|oom|lost|denied|missing|down/.test(v)) return 'critical'
  if (/pending|progress|updating|creating|waiting|outofsync|unknown/.test(v)) return 'warning'
  if (/running|ready|healthy|succeed|active|bound|synced|complete|up/.test(v)) return 'ok'
  return undefined
}

export interface IncidentInput {
  findings: Finding[]
  /** Every visual in the conversation; timeline, events-scan and topology blocks feed the map. */
  blocks: UiBlock[]
}

interface EventSeed { key: string; label: string; at?: string; detail?: string; severity: Severity; source: EventNode['source']; t?: number; order: number; resource?: string }
interface EntitySeed { key: string; label: string; sub?: string; status?: string; aliases: string[] }

/** What the incident map is made of, before it is placed. Exported for tests. */
export function collectIncident(input: IncidentInput, now = Date.now()) {
  const events: EventSeed[] = []
  const seenEvent = new Set<string>()
  const addEvent = (e: Omit<EventSeed, 'key' | 'order' | 't'>) => {
    const k = slug(e.label)
    if (seenEvent.has(k)) return
    seenEvent.add(k)
    events.push({ ...e, key: k, order: events.length, t: parseWhen(e.at, now) })
  }
  for (const b of input.blocks) {
    if (b.component === 'timeline') {
      for (const it of list(b.props?.items)) {
        const label = str(it.label).trim()
        if (label) addEvent({ label, at: str(it.at) || undefined, detail: str(it.detail) || undefined, severity: severityOf(it.tone), source: 'timeline' })
      }
    } else if (b.component === 'events-scan') {
      for (const g of list(b.props?.groups)) {
        const reason = str(g.reason).trim()
        if (!reason) continue
        const count = typeof g.count === 'number' ? g.count : 1
        addEvent({
          label: `${reason}${count > 1 ? ` ×${count}` : ''}${g.object ? ` · ${str(g.object)}` : ''}`,
          at: str(g.lastSeen ?? g.last ?? g.at) || undefined,
          detail: str(g.message) || undefined,
          severity: 'warning',
          source: 'events',
        })
      }
    }
  }
  for (const f of input.findings) {
    const label = str(f.title).trim()
    if (!label) continue
    addEvent({ label, detail: f.detail, severity: f.severity, source: 'finding', resource: f.resource?.name })
  }
  // Timed events in time order; untimed ones after them, as given.
  events.sort((a, b) => (a.t !== undefined && b.t !== undefined ? a.t - b.t : a.t !== undefined ? -1 : b.t !== undefined ? 1 : a.order - b.order))

  const entities = new Map<string, EntitySeed>()
  const links: Array<{ from: string; to: string; label?: string }> = []
  for (const b of input.blocks) {
    if (b.component !== 'topology') continue
    for (const [i, n] of list(b.props?.nodes).entries()) {
      const id = str(n.id ?? n.name ?? `n${i}`)
      const label = str(n.label ?? n.name ?? n.id) || id
      const key = slug(id)
      const prev = entities.get(key)
      entities.set(key, {
        key,
        label: prev?.label ?? label,
        sub: prev?.sub ?? (str(n.kind) || undefined),
        status: str(n.status) || prev?.status,
        aliases: [...new Set([...(prev?.aliases ?? []), id.toLowerCase(), label.toLowerCase()])],
      })
    }
    for (const e of list(b.props?.edges)) {
      const from = slug(str(e.from ?? e.source))
      const to = slug(str(e.to ?? e.target))
      if (from && to && from !== to && entities.has(from) && entities.has(to) && !links.some((l) => l.from === from && l.to === to)) {
        links.push({ from, to, label: str(e.label) || undefined })
      }
    }
  }
  // Every resource a finding names is on the map, merged with a topology node of the same name.
  const affects: Array<{ event: string; entity: string }> = []
  for (const f of input.findings) {
    const r = f.resource
    if (!r?.name || !str(f.title).trim()) continue
    const name = r.name.toLowerCase()
    let hit = [...entities.values()].find((e) => e.aliases.includes(name))
    if (!hit) {
      const key = slug(`${r.kind ?? 'res'}-${r.namespace ?? ''}-${r.name}`)
      hit = entities.get(key) ?? { key, label: r.name, sub: [r.kind, r.namespace].filter(Boolean).join(' · ') || undefined, aliases: [name] }
      entities.set(key, hit)
    }
    const ev = events.find((e) => e.key === slug(str(f.title).trim()))
    if (ev && !affects.some((a) => a.event === ev.key && a.entity === hit!.key)) affects.push({ event: ev.key, entity: hit.key })
  }
  return { events, entities: [...entities.values()], links, affects }
}

const EVENT_W = 210
const EVENT_H = 92
const ENTITY_W = 180
const ENTITY_H = 52
const LANE_PAD = 24
const LANE_HEAD = 40
const PER_ROW = 8

/**
 * Lay the incident map out and merge it into `doc`. Returns the new node and
 * edge lists (for a `replace` op) and what went into it.
 */
export function incidentLayout(doc: CanvasDoc, input: IncidentInput, now = Date.now()): { nodes: CanvasNode[]; edges: CanvasEdge[]; events: number; entities: number } {
  const { events, entities, links, affects } = collectIncident(input, now)
  const keptNodes = doc.nodes.filter((n) => n.gen !== 'incident')
  const keptIds = new Set(keptNodes.map((n) => n.id))
  // An operator's arrow to a generated node survives a re-layout when that node comes back (stable ids).
  const keptEdges = doc.edges.filter((e) => e.gen !== 'incident')
  if (!events.length && !entities.length) return { nodes: keptNodes, edges: keptEdges.filter((e) => keptIds.has(e.from) && keptIds.has(e.to)), events: 0, entities: 0 }

  const gen: CanvasNode[] = []
  const edges: CanvasEdge[] = []
  const evId = (k: string) => `inc-ev-${k}`
  const enId = (k: string) => `inc-en-${k}`

  // Timeline lane, wrapped every PER_ROW events.
  const evRows = Math.ceil(events.length / PER_ROW)
  const timelineH = events.length ? LANE_HEAD + evRows * (EVENT_H + GAP) - GAP + LANE_PAD : 0
  const timelineW = events.length ? LANE_PAD * 2 + Math.min(events.length, PER_ROW) * (EVENT_W + GAP) - GAP : 0

  // Topology lane: a node sits one column right of everything pointing at it.
  const layer = new Map(entities.map((e) => [e.key, 0]))
  for (let pass = 0; pass < Math.min(entities.length, 8); pass++) {
    for (const l of links) layer.set(l.to, Math.max(layer.get(l.to) ?? 0, (layer.get(l.from) ?? 0) + 1))
  }
  const columns: EntitySeed[][] = []
  for (const e of entities) (columns[Math.min(8, layer.get(e.key) ?? 0)] ??= []).push(e)
  const cols = columns.filter(Boolean)
  const tallest = Math.max(0, ...cols.map((c) => c.length))
  const COL_W = ENTITY_W + 64
  const topoH = entities.length ? LANE_HEAD + tallest * (ENTITY_H + 24) - 24 + LANE_PAD : 0
  const topoW = entities.length ? LANE_PAD * 2 + cols.length * COL_W - 64 : 0

  const regionH = timelineH + (timelineH && topoH ? GAP * 2 : 0) + topoH
  const box = bounds(keptNodes)
  const ox = box ? box.x : 0
  const oy = box ? box.y - regionH - GAP * 3 : 0
  const laneW = Math.max(timelineW, topoW)

  if (events.length) {
    gen.push({ id: 'inc-frame-timeline', kind: 'frame', label: `Timeline · ${events.length}`, x: ox, y: oy, w: laneW, h: timelineH, gen: 'incident', by: 'agent' } satisfies FrameNode)
    events.forEach((e, i) => {
      const row = Math.floor(i / PER_ROW)
      const col = i % PER_ROW
      gen.push({
        id: evId(e.key),
        kind: 'event',
        label: e.label,
        ...(e.at ? { at: e.at } : {}),
        ...(e.detail ? { detail: e.detail } : {}),
        severity: e.severity,
        source: e.source,
        x: ox + LANE_PAD + col * (EVENT_W + GAP),
        y: oy + LANE_HEAD + row * (EVENT_H + GAP),
        w: EVENT_W,
        gen: 'incident',
        by: 'agent',
      } satisfies EventNode)
      if (i > 0) edges.push({ id: `inc-seq-${events[i - 1].key}-${e.key}`, from: evId(events[i - 1].key), to: evId(e.key), dashed: true, gen: 'incident' })
    })
  }
  if (entities.length) {
    const ty = oy + timelineH + (timelineH ? GAP * 2 : 0)
    gen.push({ id: 'inc-frame-topology', kind: 'frame', label: `Topology · ${entities.length}`, x: ox, y: ty, w: laneW, h: topoH, gen: 'incident', by: 'agent' } satisfies FrameNode)
    cols.forEach((col, ci) => {
      const colH = col.length * (ENTITY_H + 24) - 24
      const top = ty + LANE_HEAD + ((tallest * (ENTITY_H + 24) - 24) - colH) / 2
      col.forEach((e, ri) => {
        gen.push({
          id: enId(e.key),
          kind: 'entity',
          label: e.label,
          ...(e.sub ? { sub: e.sub } : {}),
          ...(e.status ? { status: e.status } : {}),
          ...(e.status && statusSeverity(e.status) ? { severity: statusSeverity(e.status) } : {}),
          x: ox + LANE_PAD + ci * COL_W,
          y: Math.round(top + ri * (ENTITY_H + 24)),
          w: ENTITY_W,
          gen: 'incident',
          by: 'agent',
        } satisfies EntityNode)
      })
    })
    for (const l of links) edges.push({ id: `inc-link-${l.from}-${l.to}`, from: enId(l.from), to: enId(l.to), ...(l.label ? { label: l.label } : {}), gen: 'incident' })
  }
  for (const a of affects) edges.push({ id: `inc-affects-${a.event}-${a.entity}`, from: evId(a.event), to: enId(a.entity), label: 'affects', gen: 'incident' })

  const all = [...keptNodes, ...gen]
  const ids = new Set(all.map((n) => n.id))
  return { nodes: all, edges: [...keptEdges.filter((e) => ids.has(e.from) && ids.has(e.to)), ...edges], events: events.length, entities: entities.length }
}

/**
 * Tidy the operator's nodes (visuals first, then notes) into rows under the
 * incident map, keeping their reading order. Returns moves for a `move` op.
 */
export function arrangeLayout(doc: CanvasDoc, maxRowWidth = 1400): Array<{ id: string; x: number; y: number }> {
  const genBox = bounds(doc.nodes.filter((n) => n.gen === 'incident'))
  const items = doc.nodes
    .filter((n) => n.gen !== 'incident' && n.kind !== 'frame')
    .sort((a, b) => (a.kind === 'note' ? 1 : 0) - (b.kind === 'note' ? 1 : 0) || a.y - b.y || a.x - b.x)
  const x0 = genBox ? genBox.x : 0
  let y = genBox ? genBox.y + genBox.h + GAP * 3 : 0
  let x = x0
  let rowH = 0
  const moves: Array<{ id: string; x: number; y: number }> = []
  for (const n of items) {
    const { w, h } = sizeOf(n)
    if (x > x0 && x - x0 + w > maxRowWidth) {
      x = x0
      y += rowH + GAP
      rowH = 0
    }
    moves.push({ id: n.id, x, y })
    x += w + GAP
    rowH = Math.max(rowH, h)
  }
  return moves
}
