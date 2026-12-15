import { assert, assertEquals, assertStringIncludes } from 'jsr:@std/assert@^1.0.0'
import { renderToStaticMarkup as renderToString } from 'npm:react-dom@^19.2.0/server'
import { Tabs, TabsContent, TabsList, TabsTrigger } from './tabs.tsx'
import { segmentClass, tabClass, tabRowClass, tabStripClass } from './ui-styles.ts'

const TABS = [
  { id: 'logs', label: 'Logs' },
  { id: 'yaml', label: 'YAML' },
  { id: 'gone', label: 'Gone', hidden: true },
  { id: 'off', label: 'Off', disabled: true },
] as const

const count = (html: string, needle: string) => html.split(needle).length - 1

Deno.test('Tabs shorthand: one tablist, one selected tab, one panel wired to it', () => {
  const html = renderToString(
    <Tabs tabs={TABS} value="yaml" ariaLabel="Run">{(id) => <p>panel:{id}</p>}</Tabs>,
  )
  assertEquals(count(html, 'role="tablist"'), 1)
  assertEquals(count(html, 'role="tab"'), 3, 'hidden tabs are not rendered')
  assertEquals(count(html, 'aria-selected="true"'), 1)
  assertEquals(count(html, 'data-state="active"'), 2, 'the active trigger and its panel')
  assertStringIncludes(html, 'aria-label="Run"')
  assert(/panel:(<!-- -->)?yaml/.test(html))
  // The panel is labelled by the active trigger, and the trigger controls it.
  const tabId = /id="(tab-[^"]*-yaml)"/.exec(html)?.[1]
  const panelId = /id="(panel-[^"]*-yaml)"/.exec(html)?.[1]
  assert(tabId && panelId)
  assertStringIncludes(html, `aria-labelledby="${tabId}"`)
  assertStringIncludes(html, `aria-controls="${panelId}"`)
  // Roving tabindex: only the active tab is in the tab order.
  assertEquals(count(html, 'tabindex="0"'), 1)
  assertEquals(count(html, 'tabindex="-1"'), 2)
  assert(/<button[^>]*disabled=""[^>]*data-value="off"/.test(html))
})

Deno.test('Tabs shorthand: uncontrolled starts on the first enabled, visible tab', () => {
  const html = renderToString(
    <Tabs tabs={[{ id: 'a', label: 'A', disabled: true }, { id: 'b', label: 'B' }]}>{(id) => <p>panel:{id}</p>}</Tabs>,
  )
  assert(/panel:(<!-- -->)?b/.test(html))
})

Deno.test('Tabs compound: only the active content is mounted unless forceMount', () => {
  const html = renderToString(
    <Tabs value="b">
      <TabsList aria-label="Parts">
        <TabsTrigger value="a">A</TabsTrigger>
        <TabsTrigger value="b">B</TabsTrigger>
        <TabsTrigger value="c">C</TabsTrigger>
      </TabsList>
      <TabsContent value="a">alpha</TabsContent>
      <TabsContent value="b">bravo</TabsContent>
      <TabsContent value="c" forceMount>charlie</TabsContent>
    </Tabs>,
  )
  assert(!html.includes('alpha'))
  assertStringIncludes(html, 'bravo')
  assertStringIncludes(html, 'charlie')
  assertEquals(count(html, 'role="tabpanel"'), 2)
  assertEquals(count(html, 'hidden=""'), 1, 'the force-mounted inactive panel is hidden')
})

Deno.test('Tabs: the active tab paints its own highlight before the sliding one is measured', () => {
  // On the server (and with no layout) there is no measured indicator, so the
  // active state must not depend on it.
  const page = renderToString(<Tabs tabs={TABS} value="logs" />)
  assert(!page.includes('data-slot="tabs-indicator"'))
  assert(/<button[^>]*data-state="active"[^>]*class="[^"]*bg-surface-raised/.test(page), 'the active tab is the white pill')
  assert(/role="tablist"[^>]*class="[^"]*bg-surface-hover\/60/.test(page), 'the list is the grey track')
  const seg = renderToString(<Tabs tabs={TABS} value="logs" variant="pills" />)
  assertStringIncludes(seg, 'data-variant="segmented"')
  assert(/<button[^>]*data-state="active"[^>]*class="[^"]*bg-surface-raised/.test(seg))
})

Deno.test('Tabs are borderless: no rule, ring or underline in any tab style', () => {
  const html = renderToString(<Tabs tabs={TABS} value="logs" />) + renderToString(<Tabs tabs={TABS} value="logs" variant="segmented" />)
  const classes = [...html.matchAll(/class="([^"]*)"/g)].map((m) => m[1]).join(' ')
  const all = [classes, tabStripClass, tabRowClass, tabClass(true), tabClass(false), tabClass(true, { tone: 'danger' }), segmentClass(true), segmentClass(false)].join(' ')
  for (const token of all.split(/\s+/)) {
    // The focus ring is the one outline a tab may draw.
    if (token.startsWith('focus-visible:')) continue
    assert(!/^(?:[a-z-]+:)*(?:border(?:-|$)|ring-|after:|shadow-\[inset)/.test(token), `unexpected border-like class: ${token}`)
  }
})
