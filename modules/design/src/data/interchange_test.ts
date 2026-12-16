import { assert, assertEquals } from 'jsr:@std/assert@1'
import { BUNDLE_FORMAT, bundleSummary, makeBundle, mermaidFromText, parseBundle, relinkJourneys, schemasToErd } from './interchange.ts'
import { detectSyntax } from './mermaid-util.ts'

Deno.test('a Mermaid file is one diagram, named after the file', () => {
  assertEquals(mermaidFromText('flowchart LR\n  a --> b\n', 'order-flow.mmd'), [{ title: 'Order flow', source: 'flowchart LR\n  a --> b' }])
  assertEquals(mermaidFromText('just some notes', 'notes.txt'), [])
  assertEquals(mermaidFromText('   '), [])
})

Deno.test('Markdown gives one diagram per mermaid block, titled by its heading', () => {
  const md = '# Checkout\n\ntext\n\n```mermaid\nsequenceDiagram\n  A->>B: hi\n```\n\n## Data\n\n```mermaid\nerDiagram\n  A ||--o{ B : has\n```\n\n~~~mermaid\nflowchart TD\n  x --> y\n~~~\n\n```js\nflowchart()\n```\n'
  const got = mermaidFromText(md, 'design.md')
  assertEquals(got.map((d) => d.title), ['Checkout', 'Data', 'Data (2)'])
  assertEquals(got[0].source, 'sequenceDiagram\n  A->>B: hi')
  assert(got.every((d) => detectSyntax(d.source)))
})

Deno.test('a bundle round-trips and leaves workspace-only links behind', () => {
  const text = makeBundle({
    persona: [{ id: 'p1', name: 'Priya', goals: ['ship'], planeLinks: [{ id: 'x' }], project: 'shop', _updatedAt: 'now' }],
    journey: [{ id: 'j1', name: 'Checkout', persona: 'p1', stages: [] }],
    diagram: [],
  }, '2026-12-16T00:00:00Z')
  const raw = JSON.parse(text)
  assertEquals([raw.format, Object.keys(raw)], [BUNDLE_FORMAT, ['format', 'exportedAt', 'persona', 'journey']])
  const parsed = parseBundle(text)
  assert(parsed.ok)
  assertEquals(parsed.total, 2)
  assertEquals(parsed.parts.persona, [{ id: 'p1', name: 'Priya', goals: ['ship'] }])
  assertEquals(bundleSummary(parsed.parts), '1 persona, 1 journey map')
  // A page's own import takes only its type.
  const only = parseBundle(text, 'journey')
  assert(only.ok)
  assertEquals(Object.keys(only.parts), ['journey'])
})

Deno.test('a bare array or object is accepted for a single type; anything else is refused with a reason', () => {
  const arr = parseBundle('[{"name":"Ada"},{"nope":1},7]', 'persona')
  assert(arr.ok)
  assertEquals(arr.parts.persona, [{ name: 'Ada' }])
  const one = parseBundle('{"title":"Login flow","source":"flowchart LR"}', 'diagram')
  assert(one.ok)
  assertEquals(parseBundle('[{"name":"Ada"}]'), { ok: false, error: 'This is not an Adhar Design export.' })
  assertEquals(parseBundle('{nope'), { ok: false, error: 'This file is not valid JSON.' })
  assertEquals(parseBundle('{"format":"adhar.design/v9"}'), { ok: false, error: 'This file is in a newer format (adhar.design/v9) than this console reads.' })
  assertEquals(parseBundle(`{"format":"${BUNDLE_FORMAT}","persona":[{"name":"A"}]}`, 'journey'), { ok: false, error: 'No journey maps found in this file.' })
})

Deno.test('imported journeys follow their personas to the new ids', () => {
  const out = relinkJourneys([{ name: 'a', persona: 'p1' }, { name: 'b', persona: 'gone' }, { name: 'c' }], new Map([['p1', 'new-1']]))
  assertEquals(out.map((j) => j.persona), ['new-1', '', ''])
})

Deno.test('schemas become an ER diagram with an edge per reference', () => {
  const erd = schemasToErd({
    components: {
      schemas: {
        Pet: { type: 'object', required: ['id', 'owner'], properties: { id: { type: 'string', format: 'uuid' }, name: { type: 'string' }, owner: { $ref: '#/components/schemas/Owner' }, tags: { type: 'array', items: { $ref: '#/components/schemas/Tag' } } } },
        Owner: { type: 'object', properties: { id: { type: 'integer' } } },
        Tag: { type: 'string' },
        'Bad-Name': { type: 'object', properties: { ref: { $ref: '#/components/schemas/Missing' } } },
      },
    },
  } as never)
  assertEquals(erd.split('\n').filter(Boolean), [
    'erDiagram',
    '  Pet {',
    '    uuid id PK',
    '    string name "optional"',
    '    Owner owner',
    '    Tag_list tags "optional"',
    '  }',
    '  Owner {',
    '    integer id PK',
    '  }',
    '  Tag {',
    '    string value',
    '  }',
    '  Bad_Name {',
    '    Missing ref "optional"',
    '  }',
    '  Pet ||--|| Owner : owner',
    '  Pet |o--o{ Tag : tags',
  ])
  assert(detectSyntax(erd))
  assertEquals(schemasToErd(null), '')
})

Deno.test('an imported item gets the fields its page reads', async () => {
  const { fillDefaults } = await import('./interchange.ts')
  const now = '2026-12-16T00:00:00Z'
  const p = fillDefaults('persona', { name: 'Ada', goals: ['a', 3], extra: 1 }, now)
  assertEquals([p.goals, p.frustrations, p.role, p.extra], [['a'], [], '', 1])
  const j = fillDefaults('journey', { name: 'J', stages: [{ name: 'Find' }, 'junk', { id: 's9', emotion: 'happy' }] }, now)
  assertEquals((j.stages as { id: string; name: string; emotion: string; pains: string[] }[]).map((s) => [s.id, s.name, s.emotion, s.pains]), [['stage-1', 'Find', 'neutral', []], ['s9', 'Stage 2', 'happy', []]])
  const d = fillDefaults('diagram', { name: 'Seq', source: 'sequenceDiagram\n A->>B: x' }, now)
  assertEquals([d.title, d.type, d.tags, d.updated_at], ['Seq', 'sequence', [], now])
})
