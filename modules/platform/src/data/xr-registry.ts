import {
  dynamicXrSectionId,
  XR_SECTIONS,
  xrFamilyFromHints,
  type XrFamily,
  type XrSection,
} from '@adhar/shell-ui'
import { humanizeWords, type PrinterColumn } from './xrds.ts'

/**
 * Where every Adhar Resource kind is shown, and with which columns.
 *
 * The kinds themselves come from the cluster (`useXrds` lists every XRD), so a
 * new XRD appears without a console change. What is hand-kept is presentation
 * only — label, category, description — in shell-ui's `XR_SECTIONS`, the same
 * registry the sidebar is built from. A kind that registry does not name still
 * gets a page: `xrd-<plural>`, in the category its XRD's `names.categories` (or
 * its kind's name) points at. `xr-registry_test.ts` fails when the platform
 * repo defines an XRD the registry does not curate, so the derived fallback is
 * a safety net, not the plan.
 */

/** The fields of a discovered kind the registry reads (an `XrdInfo` satisfies it). */
export interface XrdHints {
  kind: string
  plural: string
  humanPlural?: string
  categories?: readonly string[]
  description?: string
  printerColumns?: readonly PrinterColumn[]
}

const SECTION_BY_PLURAL = new Map(XR_SECTIONS.map((s) => [s.plural, s]))

/** The curated page of a kind, when shell-ui's registry names it. */
export function curatedSection(plural: string): XrSection | undefined {
  return SECTION_BY_PLURAL.get(plural)
}

/** The page a kind is shown on: curated, else derived from the XRD itself. */
export function sectionForXrd(x: XrdHints): XrSection {
  const curated = curatedSection(x.plural)
  if (curated) return curated
  const label = x.humanPlural || humanizeWords(x.plural)
  return {
    id: dynamicXrSectionId(x.plural),
    plural: x.plural,
    label,
    family: xrFamilyFromHints({ kind: x.kind, categories: x.categories }),
    description: x.description?.trim() || `${label} — defined by the ${x.kind} XRD on this cluster.`,
  }
}

/**
 * A category's pages, in tab order: the curated ones first (registry order,
 * installed or not — a missing one renders "not installed"), then every kind
 * the cluster defines that the registry does not, alphabetically.
 */
export function sectionsOfFamily(family: XrFamily, xrds: readonly XrdHints[]): XrSection[] {
  const curated = XR_SECTIONS.filter((s) => s.family === family)
  const derived = xrds
    .filter((x) => !curatedSection(x.plural))
    .map(sectionForXrd)
    .filter((s) => s.family === family)
    .sort((a, b) => a.label.localeCompare(b.label))
  return [...curated, ...derived]
}

/* ───── list columns ───── */

/**
 * One kind-specific list column: the first of `paths` that holds a value is
 * shown. Paths are kubectl JSONPath (`.status.engine`,
 * `.status.conditions[?(@.type=='Ready')].status`).
 */
export interface XrColumn {
  key: string
  header: string
  paths: string[]
  type?: 'string' | 'date' | 'boolean' | 'number' | 'integer'
  mono?: boolean
}

/**
 * Columns a kind's printer columns do not give, or give too thinly. A Model's
 * printer columns are ENGINE and SERVES, both read from status alone — so a
 * Model still starting showed two blanks, when its spec already says what it
 * will serve and on which engine.
 */
export const XR_COLUMNS: Record<string, XrColumn[]> = {
  Model: [
    { key: 'served', header: 'Served names', paths: ['.status.servedNames', '.spec.parameters.servedNames'], mono: true },
    { key: 'engine', header: 'Engine', paths: ['.status.engine', '.spec.parameters.engine'] },
    { key: 'task', header: 'Task', paths: ['.spec.parameters.task'] },
    { key: 'phase', header: 'Phase', paths: ['.status.phase'] },
    { key: 'node', header: 'Node', paths: ['.status.node'], mono: true },
    { key: 'gateway', header: 'Gateway', paths: ['.status.gateway'] },
  ],
}

/**
 * Printer columns the generic list already shows: the Ready condition is its
 * Status column and creation time its age.
 */
function duplicatesBuiltIn(c: PrinterColumn): boolean {
  if (/\.conditions\[/.test(c.jsonPath)) return true
  if (c.jsonPath === '.metadata.creationTimestamp') return true
  return /^(ready|synced|age|status)$/i.test(c.name.trim()) && /\.(ready|conditions)/.test(c.jsonPath)
}

/** A printer column's header as a person writes it: `Last-Success` → `Last Success`. */
export function columnHeader(name: string): string {
  const words = name.replace(/[-_]+/g, ' ').trim()
  if (words !== words.toUpperCase()) return humanizeWords(words)
  // SHOUTED, as kubectl prints it: keep short acronyms (URL), soften the rest.
  return words
    .split(/\s+/)
    .map((w) => (w.length <= 3 ? w : w.charAt(0) + w.slice(1).toLowerCase()))
    .join(' ')
}

/** The extra list columns of a kind: curated ones, else its default printer columns. */
export function columnsFor(x: XrdHints): XrColumn[] {
  const curated = XR_COLUMNS[x.kind]
  if (curated) return curated
  return (x.printerColumns ?? [])
    .filter((c) => !c.priority && c.jsonPath && !duplicatesBuiltIn(c))
    .map((c, i) => ({
      key: `pc-${i}-${c.name}`,
      header: columnHeader(c.name),
      paths: [c.jsonPath],
      type: (c.type as XrColumn['type']) ?? 'string',
    }))
}

/* ───── a small kubectl-JSONPath reader ───── */

type Step = { field: string } | { index: number } | { filter: { key: string; value: string } }

function parsePath(path: string): Step[] | null {
  const steps: Step[] = []
  let rest = path.trim().replace(/^\{|\}$/g, '').replace(/^\$/, '')
  while (rest.length) {
    let m: RegExpMatchArray | null
    if ((m = rest.match(/^\.([A-Za-z0-9_-]+)/))) steps.push({ field: m[1] })
    else if ((m = rest.match(/^\[(\d+)\]/))) steps.push({ index: Number(m[1]) })
    else if ((m = rest.match(/^\['([^']+)'\]/))) steps.push({ field: m[1] })
    else if ((m = rest.match(/^\[\?\(@\.([A-Za-z0-9_-]+)\s*==\s*['"]([^'"]*)['"]\)\]/))) {
      steps.push({ filter: { key: m[1], value: m[2] } })
    } else return null
    rest = rest.slice(m[0].length)
  }
  return steps
}

/**
 * Evaluate a kubectl printer-column JSONPath against an object. Covers the
 * forms XRDs use — fields, indexes and `[?(@.k=='v')]` filters; a filter
 * yields every match, as kubectl does. Unsupported syntax reads as absent.
 */
export function readJsonPath(obj: unknown, path: string): unknown {
  const steps = parsePath(path)
  if (!steps) return undefined
  let cur: unknown[] = [obj]
  let multi = false
  for (const s of steps) {
    const next: unknown[] = []
    for (const v of cur) {
      if (v === null || v === undefined) continue
      if ('field' in s) {
        if (typeof v === 'object' && !Array.isArray(v)) next.push((v as Record<string, unknown>)[s.field])
      } else if ('index' in s) {
        if (Array.isArray(v)) next.push(v[s.index])
      } else if (Array.isArray(v)) {
        multi = true
        for (const el of v) {
          if (el && typeof el === 'object' && String((el as Record<string, unknown>)[s.filter.key]) === s.filter.value) {
            next.push(el)
          }
        }
      }
    }
    cur = next.filter((v) => v !== undefined)
  }
  if (!cur.length) return undefined
  return multi ? (cur.length === 1 ? cur[0] : cur) : cur[0]
}

function isEmpty(v: unknown): boolean {
  return v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0)
}

/** A column's value: the first path that holds one. */
export function columnValue(obj: unknown, col: Pick<XrColumn, 'paths'>): unknown {
  for (const p of col.paths) {
    const v = readJsonPath(obj, p)
    if (!isEmpty(v)) return v
  }
  return undefined
}

/** A value as one line of text — arrays joined, objects as compact JSON. */
export function formatColumnValue(v: unknown): string {
  if (isEmpty(v)) return ''
  if (Array.isArray(v)) return v.map(formatColumnValue).filter(Boolean).join(', ')
  if (typeof v === 'boolean') return v ? 'Yes' : 'No'
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}
