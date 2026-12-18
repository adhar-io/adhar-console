import { assertEquals } from 'jsr:@std/assert@^1'
import { readmeHtmlToMarkdown as md } from './readme-html.ts'

Deno.test('a centred logo and title become an image and a heading', () => {
  const src = `<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./dark.svg">
  <img alt="Logo" src="./logo.svg" width="300">
</picture>

<h1>Adhar Console</h1>

[![CI](https://x/b.svg)](https://x)

</div>

## Next`
  assertEquals(md(src), '![Logo](./logo.svg#w=300)\n\n# Adhar Console\n\n[![CI](https://x/b.svg)](https://x)\n\n## Next')
})

Deno.test('links, linked images and emphasis keep their meaning', () => {
  assertEquals(md('<a href="https://a.io"><img src="a.png" alt="A"></a>'), '[![A](a.png)](https://a.io)')
  assertEquals(md('See <a href="/docs">the <b>docs</b></a>.'), 'See [the **docs**](/docs).')
  assertEquals(md('Press <kbd>Esc</kbd>'), 'Press `Esc`')
  assertEquals(md('<a name="top"></a>Top'), 'Top')
})

Deno.test('code is never touched', () => {
  const src = '<p>Hi</p>\n\n```html\n<div align="center">\n  <img src="a.png">\n</div>\n```\n\nUse `<br>` here'
  assertEquals(md(src), 'Hi\n\n```html\n<div align="center">\n  <img src="a.png">\n</div>\n```\n\nUse `<br>` here')
})

Deno.test('things that only look like tags stay as they are', () => {
  for (const s of ['A List<String> value', '<https://example.com>', 'if a < b and c > d', 'plain text']) assertEquals(md(s), s)
})

Deno.test('comments and list markup are cleaned up', () => {
  assertEquals(md('<!-- badges\n here -->\n<ul>\n<li>One</li>\n<li>Two</li>\n</ul>').trim(), '- One\n\n- Two')
})
