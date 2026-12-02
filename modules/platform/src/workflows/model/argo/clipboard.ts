import { parse as parseYaml, stringify } from 'yaml'
import type { Path, WfDoc } from '../doc.ts'
import { getIn } from '../doc.ts'
import { addTerm, conjunctionTerms, dependsTerms, renameTask } from '../depends.ts'
import type { Op } from '../ops.ts'
import { OpError, renameTaskTokens } from '../ops.ts'
import type { DesignerGraph, DesignerNode } from '../project.ts'
import { allNodes } from '../project.ts'
import { uidOf } from '../shape.ts'

/**
 * Copy, paste and duplicate of SEVERAL steps (design 0029 §9 #8): the
 * selected tasks, the local templates they run, where they sat, and the
 * connections BETWEEN them. Pasting renames each task (and template) to a
 * free name, rewrites the copies' `depends` and `{{tasks.<name>…}}` reads to
 * the new names, and drops only the dependencies on steps that were not
 * copied — so a copied chain is still a chain.
 *
 * The clipboard is plain YAML a person can read and edit:
 *
 *     steps:
 *       - task: {name: build, template: build, depends: …}
 *         template: {name: build, container: …}
 *         at: [16, 88]
 *
 * The single-step form the designer wrote before (`task:` + `template:` at the
 * top) is still read. Pure: `clipboard_test.ts`.
 */

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => Boolean(v) && typeof v === 'object' && !Array.isArray(v)

export interface ClipEntry {
  task: Obj
  template?: Obj
  at?: { x: number; y: number }
}

/** Where pasted copies land relative to the originals (and how far a duplicate sits from its source). */
export const PASTE_OFFSET = 32

/** The YAML for these cards; null when none of them is a task that can be copied. */
export function copySteps(d: WfDoc, g: DesignerGraph, uids: readonly string[]): string | null {
  const byUid = new Map(allNodes(g, true).map((n) => [n.uid, n]))
  const steps: Array<{ task: Obj; template?: Obj; at: [number, number] }> = []
  for (const uid of uids) {
    const n = byUid.get(uid)
    // A leaf entrypoint drawn as a card is a template, not a task: there is nothing to paste it into.
    if (!n || !n.dag) continue
    const task = getIn<Obj>(d, n.path)
    if (!isObj(task)) continue
    const template = n.templatePath ? getIn<Obj>(d, n.templatePath) : undefined
    steps.push({
      task,
      ...(isObj(template) ? { template } : {}),
      at: [Math.round(n.position.x), Math.round(n.position.y)],
    })
  }
  if (!steps.length) return null
  return stringify({ steps }, { lineWidth: 0 })
}

/** Read a clipboard. Throws `OpError('invalid')` for text that is not steps copied from the designer. */
export function readClip(text: string): ClipEntry[] {
  let raw: unknown
  try {
    raw = parseYaml(text)
  } catch {
    throw new OpError('invalid', 'The clipboard does not hold a step (it is not YAML).')
  }
  const list = isObj(raw) && Array.isArray(raw.steps)
    ? raw.steps
    : isObj(raw) && raw.task !== undefined
    ? [raw]
    : null
  if (!list || !list.length) {
    throw new OpError('invalid', 'The clipboard does not hold a step copied from the designer.')
  }
  return list.map((e) => {
    if (!isObj(e) || !isObj(e.task) || typeof e.task.name !== 'string') {
      throw new OpError('invalid', 'The clipboard does not hold a step copied from the designer.')
    }
    const at = Array.isArray(e.at) && typeof e.at[0] === 'number' && typeof e.at[1] === 'number'
      ? { x: e.at[0], y: e.at[1] }
      : undefined
    return {
      task: structuredClone(e.task),
      ...(isObj(e.template) ? { template: structuredClone(e.template) } : {}),
      ...(at ? { at } : {}),
    }
  })
}

export function uniqueName(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base
  for (let i = 2;; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`
}

/** Apply `fn` to every string inside a plain value (in place for objects and arrays). */
function mapAllStrings(v: unknown, fn: (s: string) => string): unknown {
  if (typeof v === 'string') return fn(v)
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) v[i] = mapAllStrings(v[i], fn)
    return v
  }
  if (isObj(v)) {
    for (const k of Object.keys(v)) v[k] = mapAllStrings(v[k], fn)
    return v
  }
  return v
}

/** `depends` of a copy: only the terms naming other copies, renamed; undefined when none is left. */
export function rewriteDepends(
  depends: string,
  names: ReadonlyMap<string, string>,
): string | undefined {
  const pure = conjunctionTerms(depends)
  if (pure) {
    let out = ''
    for (const t of pure) if (names.has(t.task)) out = addTerm(out, names.get(t.task)!, t.condition)
    return out || undefined
  }
  const terms = dependsTerms(depends)
  // An expression can be kept only whole: dropping a term from `a || b` changes what it means.
  if (!terms.length || !terms.every((t) => names.has(t.task))) return undefined
  // Rename through placeholders, so a new name that equals another copy's old one is not renamed twice.
  let out = depends
  const tmp = [...names.keys()].map((old, i) => [old, `adhar-paste-${i}`] as const)
  for (const [old, t] of tmp) out = renameTask(out, old, t)
  for (const [old, t] of tmp) out = renameTask(out, t, names.get(old)!)
  return out
}

export interface PastePlan {
  ops: Op[]
  /** The uids of the new cards, in clipboard order. */
  uids: string[]
  /** Dependencies that pointed outside what was copied and were dropped. */
  dropped: number
}

/**
 * The operations that paste `entries` into the DAG template `dag`, each copy
 * `offset` from where its original sat (when the clipboard says where).
 */
export function pastePlan(
  g: DesignerGraph,
  dag: string,
  entries: readonly ClipEntry[],
  offset = PASTE_OFFSET,
): PastePlan {
  const t = g.templates.find((x) => x.name === dag)
  if (!g.editable || !t || t.kind !== 'subflow') {
    throw new OpError('not-editable', 'Steps can be pasted only into a DAG.')
  }
  const tasksPath: Path = [...t.path, 'dag', 'tasks']
  const templatesPath: Path = t.path.slice(0, -1)
  // Names in use anywhere: a pasted task name doubles as its template's name.
  const taken = new Set([
    ...allNodes(g, true).map((n: DesignerNode) => n.id),
    ...g.templates.map((x) => x.name),
  ])
  const templateNames = new Set(g.templates.map((x) => x.name))
  const names = new Map<string, string>()
  for (const e of entries) {
    const old = e.task.name as string
    if (names.has(old)) continue
    const fresh = uniqueName(old, taken)
    taken.add(fresh)
    names.set(old, fresh)
  }
  // One copy per distinct template the clipboard carries, named after its first task.
  const templateCopies = new Map<string, string>()
  const ops: Op[] = []
  const uids: string[] = []
  const positions: Record<string, { x: number; y: number }> = {}
  let dropped = 0
  for (const e of entries) {
    const task = e.task
    const old = task.name as string
    const fresh = names.get(old)!
    if (typeof task.depends === 'string') {
      const before = dependsTerms(task.depends).length
      const next = rewriteDepends(task.depends, names)
      dropped += next === undefined ? before : before - dependsTerms(next).length
      if (next === undefined) delete task.depends
      else task.depends = next
    }
    if (Array.isArray(task.dependencies)) {
      const kept = task.dependencies.filter((x): x is string =>
        typeof x === 'string' && names.has(x)
      ).map((x) => names.get(x)!)
      dropped += task.dependencies.length - kept.length
      if (kept.length) task.dependencies = kept
      else delete task.dependencies
    }
    // `{{tasks.<copied>.…}}` reads follow the copy; reads of steps left behind are kept as written (validation names them).
    const tmp = [...names.keys()].map((n, i) => [n, `adhar-paste-${i}`] as const)
    for (const k of Object.keys(task)) {
      if (k === 'name' || k === 'depends' || k === 'dependencies') continue
      task[k] = mapAllStrings(task[k], (s) => {
        let out = s
        for (const [n, p] of tmp) out = renameTaskTokens(out, n, p)
        for (const [n, p] of tmp) out = renameTaskTokens(out, p, names.get(n)!)
        return out
      })
    }
    task.name = fresh
    if (e.template && typeof task.template === 'string' && task.templateRef === undefined) {
      const original = typeof e.template.name === 'string' ? e.template.name : task.template
      let copy = templateCopies.get(original)
      if (!copy) {
        copy = uniqueName(fresh, templateNames)
        templateNames.add(copy)
        templateCopies.set(original, copy)
        ops.push({ op: 'insert', path: templatesPath, value: { ...e.template, name: copy } })
      }
      task.template = copy
    }
    ops.push({ op: 'insert', path: tasksPath, value: task })
    const uid = uidOf(g.entry, dag, fresh)
    uids.push(uid)
    if (e.at) positions[uid] = { x: e.at.x + offset, y: e.at.y + offset }
  }
  if (Object.keys(positions).length) ops.push({ op: 'setPositions', positions })
  return { ops, uids, dropped }
}
