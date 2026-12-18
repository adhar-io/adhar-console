/**
 * The HTML people put in a README, as Markdown.
 *
 * A README often opens with a centred logo and title written in HTML, because
 * Markdown cannot centre. The console's renderer draws Markdown only — it never
 * injects HTML — so those tags used to appear on the page as text. This turns
 * the handful that carry content (images, links, headings, emphasis) into their
 * Markdown form and drops the ones that only lay things out. Nothing is ever
 * rendered as HTML: the result goes through the same renderer as before.
 *
 * Code is left exactly as written, and so is anything that merely looks like a
 * tag (`List<String>`, `<https://example.com>`).
 *
 * JSX-free so it can be unit-tested — the Deno test runner has no React.
 */

const attr = (tag: string, name: string): string => {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'))
  return (m?.[1] ?? m?.[2] ?? m?.[3] ?? '').trim()
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim()

/** Fenced blocks and inline code, which must survive untouched. */
const CODE = /(?<![^\n])([ \t]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n[ \t]*\2[^\n]*(?=\n|$)|`+[^`\n]+`+/g

export function readmeHtmlToMarkdown(src: string): string {
  if (!/<[a-z!/]/i.test(src)) return src

  const kept: string[] = []
  let s = src.replace(/\r\n/g, '\n').replace(CODE, (m) => `\uE000${kept.push(m) - 1}\uE000`)

  s = s
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<source\b[^>]*>/gi, '')
    .replace(/<img\b[^>]*>/gi, (tag) => {
      const url = attr(tag, 'src')
      const alt = attr(tag, 'alt').replace(/[[\]]/g, '')
      // The renderer reads a pixel width back off `#w=`; a logo drawn at its
      // natural size would fill the page.
      const width = attr(tag, 'width').match(/^(\d{1,4})(?:px)?$/)?.[1]
      return url ? `![${alt}](${url.replace(/ /g, '%20')}${width && !url.includes('#') ? `#w=${width}` : ''})` : alt
    })
    .replace(/<\/?(?:picture|span|font|small|big|sub|sup|u|ins|mark|abbr)\b[^>]*>/gi, '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<hr\s*\/?>/gi, '\n\n---\n\n')
    .replace(/<(code|kbd|tt|samp)\b[^>]*>([^<`]*)<\/\1>/gi, (_m, _t, t: string) => `\`${oneLine(t)}\``)
    .replace(/<(b|strong)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t, t: string) => (t.trim() ? `**${oneLine(t)}**` : ''))
    .replace(/<(i|em)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t, t: string) => (t.trim() ? `*${oneLine(t)}*` : ''))
    .replace(/<a\b[^>]*>([\s\S]*?)<\/a>/gi, (m, t: string) => {
      const href = attr(m.slice(0, m.indexOf('>') + 1), 'href')
      const text = oneLine(t)
      // An `<a name>` anchor has no target, and an empty link has nothing to click.
      return href && text ? `[${text}](${href})` : text
    })
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, n: string, t: string) => (t.trim() ? `\n\n${'#'.repeat(Number(n))} ${oneLine(t)}\n\n` : ''))
    .replace(/<summary\b[^>]*>([\s\S]*?)<\/summary>/gi, (_m, t: string) => `\n\n**${oneLine(t).replace(/\*\*/g, '')}**\n\n`)
    .replace(/<li\b[^>]*>\s*/gi, '\n- ')
    .replace(/<\/li>/gi, '')
    .replace(/<\/?t[dh]\b[^>]*>/gi, ' ')
    .replace(/<\/?(?:div|p|center|details|section|article|header|footer|figure|figcaption|ul|ol|dl|dt|dd|table|thead|tbody|tr)\b[^>]*>/gi, '\n\n')
    // Content that was indented inside a wrapper starts at the margin again.
    .replace(/^[ \t]+(?=!\[|\[!\[|\[)/gm, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')

  return s.replace(/\uE000(\d+)\uE000/g, (_m, i: string) => kept[Number(i)]).replace(/^\n+/, '')
}
