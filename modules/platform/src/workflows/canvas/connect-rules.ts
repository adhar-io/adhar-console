import type { DesignerNode } from '../model/project.ts'
import { adjacency, edgeKey, lineage, type View } from './selection.ts'

/**
 * Which connections the canvas accepts, and why it refuses the others
 * (design 0029 §9 #11, #12). The same rules the model enforces in `ops.ts`
 * `connect`, asked BEFORE the gesture ends: while an edge is being drawn the
 * canvas highlights every card it may land on, dims the rest, and says why
 * the card under the pointer is refused — instead of the drop silently doing
 * nothing or an error after the fact.
 *
 * `validTargets` is one walk of the source's ancestors (O(cards + edges)) per
 * gesture; each hover after that is a set lookup. Pure: `connect-rules_test.ts`.
 */

/** What a connection check takes: whether the YAML is frozen, and the engine's own rule (`EngineAdapter.connectionRule`). */
export interface ConnectOptions {
  frozen?: boolean
  rule?: (source: DesignerNode, target: DesignerNode) => string | null
}

function nameOf(n: DesignerNode | undefined, uid: string): string {
  return n?.id ?? uid
}

/** Why `source → target` cannot be drawn here, or null when it can. */
export function connectionRefusal(
  v: View,
  source: string,
  target: string,
  opts: ConnectOptions = {},
): string | null {
  if (opts.frozen) return 'The YAML has errors: fix it before drawing connections.'
  if (!v.editable) return 'This graph is read-only on the canvas.'
  const a = adjacency(v)
  const s = a.byUid.get(source)
  const t = a.byUid.get(target)
  if (!s || !t) return 'That step is not on this canvas.'
  if (source === target) return 'A step cannot depend on itself.'
  if (s.lane !== t.lane || s.dag !== t.dag) {
    return 'Steps in different graphs cannot depend on each other (the exit lane runs on its own).'
  }
  if (t.badges.expression) {
    return `"${t.id}" waits on an expression: edit its Depends on field as text.`
  }
  if (a.edgeKeys.has(edgeKey(source, target))) return `"${t.id}" already runs after "${s.id}".`
  if (lineage(v, source).up.has(target)) {
    return `"${s.id}" already runs after "${
      nameOf(t, target)
    }": connecting them this way round would make a circle.`
  }
  return opts.rule?.(s, t) ?? null
}

/** Every card `source` may be connected to (one ancestor walk). */
export function validTargets(
  v: View,
  source: string,
  opts: ConnectOptions = {},
): Set<string> {
  const out = new Set<string>()
  if (opts.frozen || !v.editable) return out
  const a = adjacency(v)
  const s = a.byUid.get(source)
  if (!s) return out
  const up = lineage(v, source).up
  for (const t of v.nodes) {
    if (t.uid === source || t.lane !== s.lane || t.dag !== s.dag || t.badges.expression) continue
    if (up.has(t.uid) || a.edgeKeys.has(edgeKey(source, t.uid))) continue
    if (opts.rule?.(s, t)) continue
    out.add(t.uid)
  }
  return out
}

/** Every card that may be connected INTO `target` (a connection drawn backwards, from an input handle): one walk of its descendants. */
export function validSources(
  v: View,
  target: string,
  opts: ConnectOptions = {},
): Set<string> {
  const out = new Set<string>()
  if (opts.frozen || !v.editable) return out
  const a = adjacency(v)
  const t = a.byUid.get(target)
  if (!t || t.badges.expression) return out
  const down = lineage(v, target).down
  for (const s of v.nodes) {
    if (s.uid === target || s.lane !== t.lane || s.dag !== t.dag) continue
    if (down.has(s.uid) || a.edgeKeys.has(edgeKey(s.uid, target))) continue
    if (opts.rule?.(s, t)) continue
    out.add(s.uid)
  }
  return out
}
