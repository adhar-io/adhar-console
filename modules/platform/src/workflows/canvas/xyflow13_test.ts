/**
 * React Flow 13 changed two defaults without changing a single type that would
 * catch a stale call site (0029 T6-6):
 *
 * - `fitView({ padding })`: a bare number used to be a FRACTION of the graph
 *   (0.2 → the graph fills 1/1.2 of the view) and is now PIXELS — `padding: 0.2`
 *   still type-checks and fits the graph flush against the edges of the canvas.
 *   A margin is spelled with a unit ('8%') now.
 * - The colour mode: 12 drew its light variables unless told otherwise, 13
 *   follows the OS. The console themes itself from a `.dark` class on <html>,
 *   not the OS, so a canvas left on the default turns dark on a dark-mode Mac
 *   while the console around it is light. Every canvas says `forceColorMode`.
 *
 * This walks every file that imports `@xyflow/react` in the members pinned to 13
 * (modules/platform, packages/builder, packages/shell-ui; modules/design and
 * modules/develop import none) and holds both. They move together: a module's
 * bundle compiles packages/shell-ui's canvas against the module's own copy.
 */
import { assert, assertEquals } from 'jsr:@std/assert@^1'
import { fromFileUrl, join, relative } from 'jsr:@std/path@^1'

const ROOT = fromFileUrl(new URL('../../../../../', import.meta.url))
const MEMBERS = ['modules/platform/src', 'packages/builder/src', 'modules/design/src', 'modules/develop/src', 'packages/shell-ui/src']

async function* walk(dir: string): AsyncGenerator<string> {
  for await (const e of Deno.readDir(dir)) {
    const p = join(dir, e.name)
    if (e.isDirectory && e.name !== 'node_modules') yield* walk(p)
    else if (e.isFile && /\.tsx?$/.test(e.name) && !/_test\.tsx?$/.test(e.name)) yield p
  }
}

async function flowFiles(): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  for (const m of MEMBERS) {
    for await (const f of walk(join(ROOT, m))) {
      const src = await Deno.readTextFile(f)
      if (/from ['"]@xyflow\/react['"]/.test(src)) out.set(relative(ROOT, f), src)
    }
  }
  return out
}

/** Every `padding: <bare number>` inside a fitView call or fitViewOptions. */
export function barePaddings(src: string): string[] {
  const found: string[] = []
  for (const m of src.matchAll(/fitView(?:Options=\{\{|\(\{)([^}]*)\}/g)) {
    const p = /padding:\s*(?:(-?[\d.]+)\b|([A-Za-z_$][\w$]*))/.exec(m[1])
    if (!p) continue
    // A named margin counts by what it is bound to: `const FIT_PADDING = 0.2` is the same mistake.
    if (p[1] !== undefined || new RegExp(`\\b(?:const|let)\\s+${p[2]}\\s*(?::[^=]+)?=\\s*-?[\\d.]+\\b`).test(src)) found.push(m[0])
  }
  return found
}

/** Every `<ReactFlow …>` opening element that does not set forceColorMode. */
export function unthemedFlows(src: string): number {
  let n = 0
  for (const m of src.matchAll(/<ReactFlow\b[\s\S]*?\n\s*>\n/g)) if (!/forceColorMode=/.test(m[0])) n++
  return n
}

Deno.test('the walker sees the canvases it is meant to hold (positive control)', async () => {
  const files = [...(await flowFiles()).keys()]
  for (const f of ['modules/platform/src/workflows/canvas/designer-canvas.tsx', 'modules/platform/src/workflows/canvas/workflow-canvas.tsx', 'modules/platform/src/views/graph-canvas.tsx', 'packages/builder/src/components/flow-canvas.tsx', 'packages/shell-ui/src/canvas/board.tsx']) {
    assert(files.includes(f), `${f} should import @xyflow/react — if not, this test proves nothing`)
  }
  assertEquals(barePaddings('flow.fitView({ padding: 0.2, maxZoom: 1.1 })').length, 1)
  assertEquals(barePaddings("fitViewOptions={{ padding: '8%' }}").length, 0)
  assertEquals(barePaddings("const PAD = 0.2\nflow.fitView({ padding: PAD })").length, 1)
  assertEquals(barePaddings("const PAD = '8%'\nflow.fitView({ padding: PAD })").length, 0)
  assertEquals(unthemedFlows('<ReactFlow\n  nodes={n}\n>\n'), 1)
})

Deno.test('React Flow 13: no fitView padding is a bare number (it means pixels now)', async () => {
  for (const [f, src] of await flowFiles()) assertEquals(barePaddings(src), [], `${f}: write the margin with a unit, e.g. '8%'`)
})

Deno.test('React Flow 13: every canvas forces its colour mode instead of following the OS', async () => {
  for (const [f, src] of await flowFiles()) {
    assert(/<ReactFlow\b/.test(src) ? unthemedFlows(src) === 0 : true, `${f}: a <ReactFlow> without forceColorMode turns dark on a dark-mode OS inside a light console`)
  }
})
