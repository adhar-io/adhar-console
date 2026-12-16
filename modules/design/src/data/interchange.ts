/**
 * Moving Design artefacts in and out: Mermaid from files and Markdown, a
 * portable JSON bundle for every artefact type, and API schemas as an ER
 * diagram. Pure — the views do the file picking and the store writes.
 */

import { componentSchemas, type OpenApiDoc, type RawSchema, refName } from './openapi.ts'
import { detectSyntax, SYNTAX_LABEL } from './mermaid-util.ts'

/* ───────────────────────── Mermaid import ───────────────────────── */

export interface ImportedDiagram {
  title: string
  source: string
}

const titleFromFile = (name: string) =>
  name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^./, (c) => c.toUpperCase()) || 'Imported diagram'

/**
 * Diagrams in a file or pasted text. Markdown gives one diagram per
 * ```mermaid block, titled by the nearest heading above it; anything else is
 * taken whole when it starts like Mermaid.
 */
export function mermaidFromText(text: string, fileName = ''): ImportedDiagram[] {
  const src = text.replace(/\r\n?/g, '\n')
  const base = fileName ? titleFromFile(fileName) : 'Imported diagram'
  const out: ImportedDiagram[] = []
  const fence = /^[ \t]*(```|~~~)[ \t]*mermaid[^\n]*\n([\s\S]*?)\n[ \t]*\1[ \t]*$/gm
  let m: RegExpExecArray | null
  while ((m = fence.exec(src))) {
    const body = m[2].trim()
    if (!body) continue
    const heading = [...src.slice(0, m.index).matchAll(/^#{1,6}[ \t]+(.+?)[ \t]*#*$/gm)].at(-1)?.[1]
    out.push({ title: heading?.trim() || base, source: body })
  }
  if (out.length) {
    // Two blocks under one heading must not share a name.
    const seen = new Map<string, number>()
    return out.map((d) => {
      const n = (seen.get(d.title) ?? 0) + 1
      seen.set(d.title, n)
      return n === 1 ? d : { ...d, title: `${d.title} (${n})` }
    })
  }
  const whole = src.trim()
  const syntax = whole ? detectSyntax(whole) : null
  // Any first word passes `detectSyntax`; only a diagram type Mermaid has counts here.
  return syntax && (syntax.type || syntax.keyword in SYNTAX_LABEL) ? [{ title: base, source: whole }] : []
}

/* ───────────────────────── JSON bundle ───────────────────────── */

export const BUNDLE_FORMAT = 'adhar.design/v1'

export const BUNDLE_KINDS = ['adr', 'diagram', 'board', 'persona', 'journey', 'wireframe', 'api-spec', 'doc'] as const
export type BundleKind = (typeof BUNDLE_KINDS)[number]

export const BUNDLE_LABEL: Record<BundleKind, [one: string, many: string]> = {
  adr: ['ADR', 'ADRs'],
  diagram: ['diagram', 'diagrams'],
  board: ['whiteboard', 'whiteboards'],
  persona: ['persona', 'personas'],
  journey: ['journey map', 'journey maps'],
  wireframe: ['wireframe', 'wireframes'],
  'api-spec': ['API spec', 'API specs'],
  doc: ['spec document', 'spec documents'],
}

type Item = Record<string, unknown> & { id?: string }
export type BundleParts = Partial<Record<BundleKind, Item[]>>

/**
 * Left out of a bundle: store envelope fields, and links that only mean
 * something in the workspace they were made in (work items, pull requests,
 * review state, analytics cohorts).
 */
const LOCAL_KEYS = ['_createdAt', '_updatedAt', '_updatedBy', 'planeLinks', 'pulls', 'pull', 'review', 'evidence', 'repo', 'published', 'project', 'team', 'prs', 'component', 'generator']

function portable(item: Item): Item {
  const out: Item = { ...item }
  for (const k of LOCAL_KEYS) delete out[k]
  return out
}

export function makeBundle(parts: BundleParts, exportedAt: string): string {
  const body: Record<string, unknown> = { format: BUNDLE_FORMAT, exportedAt }
  for (const k of BUNDLE_KINDS) {
    const items = parts[k]
    if (items?.length) body[k] = items.map(portable)
  }
  return JSON.stringify(body, null, 2) + '\n'
}

export type ParsedBundle = { ok: true; parts: BundleParts; total: number } | { ok: false; error: string }

const MAX_ITEMS = 500
const nameOf = (i: Item) => [i.name, i.title].find((v): v is string => typeof v === 'string' && !!v.trim())

/**
 * Read a bundle. `only` narrows it to one type (a page's own Import); a bare
 * array, or one bare object, is accepted as items of that type so a hand-made
 * file works too.
 */
export function parseBundle(text: string, only?: BundleKind): ParsedBundle {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, error: 'This file is not valid JSON.' }
  }
  const isObj = (v: unknown): v is Item => !!v && typeof v === 'object' && !Array.isArray(v)
  let parts: BundleParts = {}
  if (isObj(raw) && raw.format === BUNDLE_FORMAT) {
    for (const k of BUNDLE_KINDS) if (Array.isArray(raw[k])) parts[k] = (raw[k] as unknown[]).filter(isObj)
  } else if (isObj(raw) && typeof raw.format === 'string' && raw.format.startsWith('adhar.design/')) {
    return { ok: false, error: `This file is in a newer format (${raw.format}) than this console reads.` }
  } else if (only && Array.isArray(raw)) {
    parts[only] = raw.filter(isObj)
  } else if (only && isObj(raw) && nameOf(raw)) {
    parts[only] = [raw]
  } else {
    return { ok: false, error: 'This is not an Adhar Design export.' }
  }
  if (only) parts = parts[only]?.length ? { [only]: parts[only] } : {}
  for (const k of BUNDLE_KINDS) {
    const items = parts[k]
    if (!items) continue
    const good = items.filter((i) => nameOf(i))
    if (good.length) parts[k] = good.map(portable)
    else delete parts[k]
  }
  const total = BUNDLE_KINDS.reduce((n, k) => n + (parts[k]?.length ?? 0), 0)
  if (!total) return { ok: false, error: only ? `No ${BUNDLE_LABEL[only][1]} found in this file.` : 'Nothing to import in this file.' }
  if (total > MAX_ITEMS) return { ok: false, error: `This file holds ${total} items; import at most ${MAX_ITEMS} at a time.` }
  return { ok: true, parts, total }
}

/** "3 personas, 1 journey map" */
export function bundleSummary(parts: BundleParts): string {
  return BUNDLE_KINDS.filter((k) => parts[k]?.length)
    .map((k) => `${parts[k]!.length} ${BUNDLE_LABEL[k][parts[k]!.length === 1 ? 0 : 1]}`)
    .join(', ')
}

/**
 * Journeys name their persona by id. Imported personas get new ids, so the
 * journeys are re-pointed; one whose persona did not come along keeps no
 * persona rather than pointing at a stranger's.
 */
export function relinkJourneys(journeys: Item[], idMap: Map<string, string>): Item[] {
  return journeys.map((j) => ({ ...j, persona: typeof j.persona === 'string' ? idMap.get(j.persona) ?? '' : '' }))
}

const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
const str = (v: unknown, d = ''): string => (typeof v === 'string' ? v : d)

/**
 * Give an imported item the fields its page expects, so a hand-written or
 * older file opens instead of breaking the page. Unknown fields are kept.
 */
export function fillDefaults(kind: BundleKind, item: Item, now: string): Item {
  const stamp = { created_at: str(item.created_at, now), updated_at: now }
  switch (kind) {
    case 'persona':
      return { ...item, name: str(item.name), avatar: str(item.avatar), role: str(item.role), bio: str(item.bio), goals: list(item.goals), frustrations: list(item.frustrations), behaviors: list(item.behaviors), needs: list(item.needs), tech: list(item.tech) }
    case 'journey':
      return {
        ...item,
        name: str(item.name),
        persona: str(item.persona),
        summary: str(item.summary),
        stages: (Array.isArray(item.stages) ? item.stages : []).filter((s): s is Item => !!s && typeof s === 'object').map((s, i) => ({
          ...s,
          id: str(s.id, `stage-${i + 1}`),
          name: str(s.name, `Stage ${i + 1}`),
          emotion: str(s.emotion, 'neutral'),
          actions: list(s.actions),
          thoughts: list(s.thoughts),
          pains: list(s.pains),
          opportunities: list(s.opportunities),
        })),
      }
    case 'diagram': {
      const source = str(item.source)
      return { ...item, title: str(item.title, str(item.name, 'Imported diagram')), source, type: str(item.type, detectSyntax(source)?.type ?? 'flowchart'), tags: list(item.tags), description: str(item.description), ...stamp }
    }
    case 'board':
      return { ...item, name: str(item.name, str(item.title, 'Imported board')), elements: Array.isArray(item.elements) ? item.elements : [], ...stamp }
    case 'adr':
      return { ...item, title: str(item.title), status: str(item.status, 'proposed'), authors: list(item.authors), context: str(item.context), decision: str(item.decision), consequences: str(item.consequences), tags: list(item.tags), repo: '', updated_at: now }
    case 'wireframe':
      return { ...item, name: str(item.name), flow: str(item.flow, 'Imported'), order: typeof item.order === 'number' ? item.order : 0, blocks: Array.isArray(item.blocks) ? item.blocks : [] }
    case 'api-spec':
      return { ...item, name: str(item.name), version: str(item.version, '1.0.0'), description: str(item.description), document: str(item.document), ...stamp }
    case 'doc':
      return { ...item, title: str(item.title, str(item.name, 'Imported document')), template: str(item.template, 'blank'), status: str(item.status, 'draft'), body: str(item.body), tags: list(item.tags), ...stamp }
  }
}

/* ───────────────────────── schemas → ER diagram ───────────────────────── */

const erName = (s: string) => s.replace(/[^A-Za-z0-9_]/g, '_').replace(/^(\d)/, '_$1') || 'Schema'

function erType(s: RawSchema | undefined): string {
  if (!s) return 'any'
  if (s.$ref) return erName(refName(s.$ref))
  if (s.type === 'array') return `${erType(s.items)}_list`
  const t = Array.isArray(s.type) ? s.type.find((x) => x !== 'null') : s.type
  return erName(String(s.format || t || (s.enum ? 'enum' : s.properties ? 'object' : 'any')))
}

/** Component schemas as a Mermaid `erDiagram`: one entity per object schema, one edge per reference. */
export function schemasToErd(doc: OpenApiDoc | null): string {
  const schemas = componentSchemas(doc)
  const names = Object.keys(schemas)
  if (!names.length) return ''
  const lines = ['erDiagram']
  const edges: string[] = []
  for (const name of names) {
    const s = schemas[name]
    const props = Object.entries(s.properties ?? {})
    const required = new Set(s.required ?? [])
    if (!props.length) {
      lines.push(`  ${erName(name)} {`, `    ${erType(s)} value`, '  }')
      continue
    }
    lines.push(`  ${erName(name)} {`)
    for (const [field, p] of props) {
      const key = /^(id|uuid)$/i.test(field) ? ' PK' : ''
      lines.push(`    ${erType(p)} ${erName(field)}${key}${required.has(field) || key ? '' : ' "optional"'}`)
      const many = p.type === 'array'
      const ref = (many ? p.items : p)?.$ref
      if (ref && schemas[refName(ref)]) {
        const left = required.has(field) ? '||' : '|o'
        edges.push(`  ${erName(name)} ${left}--${many ? 'o{' : '||'} ${erName(refName(ref))} : ${erName(field)}`)
      }
    }
    lines.push('  }')
  }
  return [...lines, ...edges].join('\n') + '\n'
}
