import { assert, assertEquals, assertStringIncludes } from 'jsr:@std/assert@^1.0.0'
import { type CanvasDoc, emptyCanvas } from './model.ts'
import { canvasToSvg, escapeXml, wrap } from './svg.ts'

const doc: CanvasDoc = {
  ...emptyCanvas('t'),
  nodes: [
    { id: 'n', kind: 'note', text: 'Rollback <v41> & watch "p99"', color: 'pink', x: 0, y: 0 },
    { id: 'b', kind: 'block', block: { id: 'b', component: 'metrics', title: 'Latency', props: { items: [{ label: 'p99', value: '420ms' }] } }, x: 300, y: 0 },
    { id: 'e', kind: 'event', label: 'OOMKilled', severity: 'critical', at: '10:02', x: 0, y: 300 },
  ],
  edges: [{ id: 'x', from: 'n', to: 'b', label: 'then' }],
}

Deno.test('the SVG export is standalone, escaped, and carries every node and arrow', () => {
  const svg = canvasToSvg(doc, { title: 'Incident <42>' })
  assert(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'))
  assert(!svg.includes('var(--'), 'no CSS variables — the file must render outside the console')
  assertStringIncludes(svg, 'Rollback &lt;v41&gt; &amp; watch')
  assertStringIncludes(svg, '&quot;p99&quot;')
  assertStringIncludes(svg, '<title>Incident &lt;42&gt;</title>')
  assertStringIncludes(svg, 'p99: 420ms')
  assertStringIncludes(svg, 'OOMKilled')
  assertStringIncludes(svg, 'marker-end="url(#arrow)"')
  assertStringIncludes(svg, '>then<')
  assertEquals(svg.includes('<script'), false)
  // Dark export differs only in palette.
  assert(canvasToSvg(doc, { dark: true }).includes('#0b1120'))
})

Deno.test('an empty canvas still exports a valid SVG', () => {
  assertStringIncludes(canvasToSvg(emptyCanvas('t')), '</svg>')
})

Deno.test('wrap respects width and caps lines', () => {
  const lines = wrap('one two three four five six seven eight nine ten', 60, 11, 3)
  assertEquals(lines.length, 3)
  assert(lines[2].endsWith('…'))
  assertEquals(escapeXml(`<a href='x'>`), '&lt;a href=&apos;x&apos;&gt;')
})

Deno.test('the SVG uses measured sizes when the board has them', () => {
  const svg = canvasToSvg(doc, { sizes: new Map([['b', { w: 500, h: 140 }]]) })
  assertStringIncludes(svg, 'width="500" height="140"')
})
