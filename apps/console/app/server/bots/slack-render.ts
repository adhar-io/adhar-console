import type { AgentOutcome } from './agent.ts'
import type { BotReply } from './pipeline.ts'

/**
 * Slack rendering: Markdown → mrkdwn, and one reply → Block Kit.
 *
 * Model output is untrusted text. `&`, `<` and `>` are escaped before any
 * conversion, so an answer can never contain a live `<!channel>`,
 * `<!everyone>` or `<@U…>` mention, and the only links in a reply are the
 * ones the converter itself writes for Markdown links with http(s) targets.
 */

export interface SlackMessage {
  text: string
  blocks: Array<Record<string, unknown>>
}

const SECTION_MAX = 2_900
const MAX_ANSWER_SECTIONS = 6
const MAX_FINDINGS = 8

const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function inlineMd(line: string): string {
  return line
    // Markdown links with a web target → Slack links. Anything else stays text.
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) => `<${url.replace(/\|/g, '%7C')}|${label.replace(/\|/g, '/')}>`)
    .replace(/\*\*([^*\n]+)\*\*/g, '*$1*')
    .replace(/__([^_\n]+)__/g, '_$1_')
    .replace(/~~([^~\n]+)~~/g, '~$1~')
}

/** CommonMark-ish Markdown → Slack mrkdwn (escaping first). */
export function toMrkdwn(md: string): string {
  const parts = escape(md.replace(/\r\n/g, '\n')).split(/(```[\s\S]*?```)/g)
  return parts
    .map((part) => {
      if (part.startsWith('```')) return part.replace(/^```[\w+-]*\n?/, '```\n')
      return part
        .split('\n')
        .map((line) => {
          const h = line.match(/^\s{0,3}#{1,6}\s+(.*)$/)
          if (h) return `*${inlineMd(h[1]).replace(/\*/g, '')}*`
          const b = line.match(/^(\s*)[-*+]\s+(.*)$/)
          if (b) return `${b[1]}• ${inlineMd(b[2])}`
          return inlineMd(line)
        })
        .join('\n')
    })
    .join('')
}

/** Split text into ≤max chunks, preferring line boundaries. */
export function chunk(text: string, max = SECTION_MAX): string[] {
  const out: string[] = []
  let rest = text
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max)
    if (cut < max / 2) cut = max
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^\n/, '')
  }
  if (rest.trim()) out.push(rest)
  return out
}

const SEVERITY_EMOJI: Record<string, string> = {
  critical: ':red_circle:',
  warning: ':large_orange_circle:',
  info: ':large_blue_circle:',
  ok: ':large_green_circle:',
}

function plainShort(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

function consoleButton(url: string): Record<string, unknown> {
  return {
    type: 'actions',
    elements: [{
      type: 'button',
      action_id: 'adhar_open_console',
      text: { type: 'plain_text', text: 'Continue in Adhar Console', emoji: false },
      url,
      style: 'primary',
    }],
  }
}

function section(text: string): Record<string, unknown> {
  return { type: 'section', text: { type: 'mrkdwn', text } }
}

function context(text: string): Record<string, unknown> {
  return { type: 'context', elements: [{ type: 'mrkdwn', text }] }
}

export function renderAnswer(o: AgentOutcome, meta: { agent: string; runAs: string; consoleUrl: string }): SlackMessage {
  const blocks: Array<Record<string, unknown>> = []
  const answer = toMrkdwn(o.text.trim())
  let chunks = chunk(answer)
  if (chunks.length > MAX_ANSWER_SECTIONS) {
    chunks = chunks.slice(0, MAX_ANSWER_SECTIONS)
    chunks[chunks.length - 1] += '\n_…answer truncated — the full answer is in the console._'
  }
  for (const c of chunks) blocks.push(section(c))

  if (o.error) {
    blocks.push(section(`:warning: Adhar AI could not finish: ${escape(plainShort(o.error, 400))}`))
  } else if (!chunks.length && !o.findings.length) {
    blocks.push(section('_The agent finished without an answer._'))
  }

  if (o.findings.length) {
    const lines = o.findings.slice(0, MAX_FINDINGS).map((f) => {
      const emoji = SEVERITY_EMOJI[f.severity] ?? SEVERITY_EMOJI.info
      const detail = f.detail ? ` — ${escape(plainShort(f.detail, 220))}` : ''
      return `${emoji} *${escape(plainShort(f.title, 160))}*${detail}`
    })
    if (o.findings.length > MAX_FINDINGS) lines.push(`_+${o.findings.length - MAX_FINDINGS} more in the console_`)
    blocks.push({ type: 'divider' })
    blocks.push(section(`*Findings*\n${lines.join('\n')}`.slice(0, SECTION_MAX)))
  }

  for (const p of o.proposals.slice(0, 3)) {
    blocks.push(section(
      `:memo: *Proposed change* — ${escape(plainShort(p.summary, 300))}\n` +
        `_Chat never applies changes. Review the manifest and apply it in Adhar Console._`,
    ))
  }

  if (o.needsConsole) {
    blocks.push(section(
      `:arrow_upper_right: The next step needs the console (the agent asked for \`${escape(plainShort(o.needsConsole.tool, 60))}\`, which only runs there).`,
    ))
  }

  if (o.followups.length) {
    blocks.push(context(`Try next: ${o.followups.map((f) => `“${escape(plainShort(f, 100))}”`).join(' · ')}`))
  }

  const bits = [
    `Answered by *${escape(o.agentName ?? meta.agent)}*`,
    `read-only as ${escape(meta.runAs)}`,
    o.tools.length ? `tools: ${o.tools.slice(0, 8).map((t) => `\`${escape(t)}\``).join(', ')}` : 'no cluster tools used',
    o.visuals.length ? `${o.visuals.length} view${o.visuals.length === 1 ? '' : 's'} in the console` : '',
  ].filter(Boolean)
  blocks.push(context(bits.join(' · ')))
  if (meta.consoleUrl) blocks.push(consoleButton(meta.consoleUrl))

  const fallback = o.text.trim() || o.error || 'Adhar AI answered.'
  return { text: plainShort(escape(fallback), 2_900), blocks: blocks.slice(0, 50) }
}

export function renderNotice(text: string, consoleUrl?: string): SlackMessage {
  // Notices are our own fixed wording (may carry mrkdwn), never model output.
  const blocks: Array<Record<string, unknown>> = [section(text)]
  if (consoleUrl) blocks.push(consoleButton(consoleUrl))
  return { text: text.replace(/[*_`]/g, ''), blocks }
}

export function renderReply(r: BotReply): SlackMessage {
  return r.kind === 'answer'
    ? renderAnswer(r.outcome, { agent: r.agent, runAs: r.runAs, consoleUrl: r.consoleUrl })
    : renderNotice(r.text, r.consoleUrl)
}
