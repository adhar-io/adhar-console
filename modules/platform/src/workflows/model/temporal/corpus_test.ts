import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import type { WfDoc } from '../doc.ts'
import { commentsOf, getIn, parse, print, toJS } from '../doc.ts'
import { adapterFor } from '../engines.ts'
import type { Op } from '../ops.ts'
import { allNodes, findNode } from '../project.ts'
import { platformCatalogue } from '../testdata.ts'
import { temporalAdapter } from './adapter.ts'
import { NOTE, statedDifferences } from './convert.ts'

/**
 * The durable round trip (design 0029 §7.2, INV-T9: the canvas never loses
 * what it does not understand). `corpus/temporal/` holds a case for every
 * "borrowed, with a stated difference" field of §7.2 and one full of fields
 * contract 1 does not know. For each:
 *   - it is the durable engine's, and saving it untouched writes the bytes read;
 *   - the stated difference is reported (Convert shows it) and the case is
 *     otherwise valid — or, for the unknown fields, each one is NAMED;
 *   - drop, connect, rename and remove, each followed by its inverse, restore
 *     the content and every comment — and no edit drops a field it does not
 *     understand.
 */

const opts = { catalogue: platformCatalogue() }
const DIR = new URL('../corpus/temporal/', import.meta.url)
const FILES = [...Deno.readDirSync(DIR)].filter((e) => e.name.endsWith('.yaml')).map((e) => e.name).sort()
const read = (f: string) => Deno.readTextFileSync(new URL(f, DIR))
const sorted = (xs: string[]) => [...xs].sort()

/** Which stated difference each case is about. */
const CASES: Record<string, keyof typeof NOTE | 'unknown'> = {
  'result.yaml': 'result',
  'output-parameters.yaml': 'outputs',
  'retry-limit-expression.yaml': 'limit',
  'delegation.yaml': 'delegation',
  'unknown-fields.yaml': 'unknown',
}

/** Paths the unknown-fields case must keep and have named. */
const UNKNOWN: ReadonlyArray<readonly (string | number)[]> = [
  ['spec', 'futureSetting'],
  ['spec', 'templates', 0, 'dag', 'tasks', 0, 'continueOn'],
  ['spec', 'templates', 0, 'dag', 'tasks', 1, 'priority'],
  ['spec', 'templates', 1, 'container', 'securityContext'],
  ['spec', 'templates', 1, 'volumes'],
]

Deno.test('the durable corpus has a case for every stated difference of §7.2 and one of unknown fields', () => {
  assertEquals(FILES, Object.keys(CASES).sort())
  assertEquals(sorted(Object.values(CASES).filter((c) => c !== 'unknown')), sorted(Object.keys(NOTE)))
})

Deno.test('every durable case opens as the durable engine\'s, untouched it saves the bytes read, and says what differs', () => {
  for (const f of FILES) {
    const text = read(f)
    const doc = parse(text)
    assertEquals(print(doc), text, f)
    assertEquals(adapterFor(doc).id, 'temporal', f)
    const g = temporalAdapter.project(doc, opts)
    assert(g.editable, f)
    const spec = toJS(doc) as { spec: Record<string, unknown> }
    const notes = statedDifferences(spec.spec).map((n) => n.message)
    const errors = g.diagnostics.filter((d) => d.level === 'error')
    if (CASES[f] === 'unknown') {
      for (const p of UNKNOWN) {
        assert(getIn(doc, p) !== undefined, `${f}: ${p.join('.')} is not in the case`)
        assert(errors.some((d) => JSON.stringify(d.path) === JSON.stringify(p)), `${f}: ${p.join('.')} is not named: ${JSON.stringify(errors.map((d) => d.message))}`)
      }
      assertEquals(errors.length, UNKNOWN.length, `${f}: ${JSON.stringify(errors.map((d) => d.message))}`)
    } else {
      assertEquals(errors, [], f)
      assert(notes.includes(NOTE[CASES[f] as keyof typeof NOTE]), `${f}: ${JSON.stringify(notes)}`)
    }
  }
})

function thereAndBack(f: string, doc: WfDoc, op: Op): boolean {
  const label = `${f}: ${JSON.stringify(op)}`
  const r = temporalAdapter.applyOp(doc, op, opts)
  if (!r.inverse?.length) return false
  let back = r.doc
  for (const inv of r.inverse) back = temporalAdapter.applyOp(back, inv, opts).doc
  assertEquals(toJS(back), toJS(doc), `${label}: the inverse did not restore the content`)
  if (op.op === 'disconnect') {
    // Removing a list item may take the comment written on it; nothing may appear.
    assert(commentsOf(back).every((c) => commentsOf(doc).includes(c)), `${label}: a comment appeared`)
  } else {
    assertEquals(sorted(commentsOf(r.doc)), sorted(commentsOf(doc)), `${label}: the edit lost a comment`)
    assertEquals(sorted(commentsOf(back)), sorted(commentsOf(doc)), `${label}: the inverse lost a comment`)
  }
  // INV-T9: what the canvas does not understand survives the edit itself, not only its inverse.
  if (f === 'unknown-fields.yaml') {
    for (const p of UNKNOWN) assertEquals(JSON.stringify(getIn(r.doc, p)), JSON.stringify(getIn(doc, p)), `${label}: ${p.join('.')} changed`)
  }
  return true
}

Deno.test('INV-T9: every canvas edit and its inverse restore every durable case, keeping its comments and what the canvas does not understand', () => {
  let ran = 0
  for (const f of FILES) {
    const doc = parse(read(f))
    const g = temporalAdapter.project(doc, opts)
    const nodes = allNodes(g)
    const ops: Op[] = [
      { op: 'addNode', palette: 'container' },
      { op: 'setPositions', positions: { [nodes[0].uid]: { x: 40, y: 80 } } },
      ...nodes.map((n): Op => ({ op: 'rename', node: n.uid, to: `${n.id}-renamed` })),
    ]
    for (const a of nodes) {
      for (const b of nodes) {
        if (a === b) continue
        const edge = g.edges.some((e) => e.source === a.uid && e.target === b.uid)
        ops.push(edge ? { op: 'disconnect', source: a.uid, target: b.uid } : { op: 'connect', source: a.uid, target: b.uid })
      }
    }
    for (const op of ops) {
      try {
        if (thereAndBack(f, doc, op)) ran++
      } catch (e) {
        // A connection that would close a circle is refused, not applied: that is the rule working.
        if (!(e instanceof Error && e.name === 'OpError')) throw e
      }
    }
    // A drop keeps every unknown field where it was, and adds nothing the validator refuses.
    const dropped = temporalAdapter.applyOp(doc, { op: 'addNode', palette: 'container' }, opts).doc
    const before = temporalAdapter.project(doc, opts).diagnostics.filter((d) => d.level === 'error').length
    const after = temporalAdapter.project(dropped, opts).diagnostics.filter((d) => d.level === 'error').length
    assertEquals(after, before, `${f}: a container drop added errors`)
    assert(findNode(temporalAdapter.project(dropped, opts), 'run'), f)
  }
  assert(ran >= 20, `only ${ran} edits ran`)
})
