import { cn } from '@adhar/utils'
import type { AgentInfo } from '../agui/store.ts'
import type { RuntimeInfo } from '../agui/client.ts'
import type { CommandItem } from './nav.ts'
import { AdharAiMark } from './mark.tsx'

/**
 * The empty state — the one moment the operator looks at Adhar AI with
 * nothing else in the way, and the moment most worth keeping quiet.
 *
 * It is the mark, one line about how it works, and one line of what the
 * runtime is made of right now. Nothing else.
 *
 * It used to carry five more blocks — a card per agent, that agent's starter
 * prompts, the conversations you had recently, what the platform operators
 * had noticed, and your unread notifications. Every one of them duplicated a
 * control already on screen: the composer has the agent switcher and
 * @mentions, ⌘[ opens the conversation rail, and findings and notifications
 * both have a page of their own behind the bell. What they added here was
 * height and repetition on a page whose whole job is to get out of the way of
 * the composer underneath it.
 *
 * Container queries, not viewport breakpoints: the same component renders in
 * the ⌘K overlay and on the /ai page, and the overlay is narrow on a wide
 * screen.
 */
export function Welcome({
  configured,
  agent,
  agents,
  navHint,
  runtime,
  notConfiguredReason,
  onPick,
}: {
  configured: boolean
  /** The server's (or the client's) reason AI is off; replaces the generic hint. */
  notConfiguredReason?: string
  agent?: AgentInfo
  agents: AgentInfo[]
  navHint?: CommandItem
  runtime: RuntimeInfo | null
  /** Send a starter straight to the composer. */
  onPick(prompt: string): void
}) {
  return (
    <div className="relative flex w-full flex-1 flex-col">
      <div className="@container relative mx-auto w-full max-w-5xl">
        <Hero configured={configured} agents={agents} agent={agent} runtime={runtime} navHint={navHint} notConfiguredReason={notConfiguredReason} onPick={onPick} />
      </div>
    </div>
  )
}

/* ─────────────────────────────── hero ─────────────────────────────── */

/**
 * The landing.
 *
 * There is no panel. The composition sits directly on the surface over an
 * ambient field — a blueprint grid that dissolves before it reaches an edge,
 * two slow colour washes, and a sweep circling the mark. The version before
 * this one put the same content inside a glass card with every fact in its
 * own bordered tile, which turned an empty state into a dashboard: six boxes
 * competing for attention with the composer that is the only thing on this
 * screen you are meant to use.
 *
 * What is left is the mark, one line of type, one sentence, and a status bar.
 * Nothing in the status bar is decorative data — every value is the runtime's
 * own, and when the runtime is unreachable it says so and reports what the
 * console's agents can still do instead of showing empty counters.
 */
function Hero({ configured, agents, agent, runtime, navHint, notConfiguredReason, onPick }: { configured: boolean; agents: AgentInfo[]; agent?: AgentInfo; runtime: RuntimeInfo | null; navHint?: CommandItem; notConfiguredReason?: string; onPick(prompt: string): void }) {
  return (
    <section
      aria-labelledby="adhar-ai-landing-heading"
      className="relative flex flex-col items-center px-4 pb-10 pt-6 text-center @md:pb-14 @md:pt-10"
    >
      <Sigil />

      {/* Clipped to a gradient rather than a flat colour: the headline is the
          largest thing here, and a top-to-bottom fade keeps it from sitting
          on the page as a slab of solid ink. `pb-1` because `bg-clip-text`
          crops descenders that overrun the line box. */}
      <h2
        id="adhar-ai-landing-heading"
        className="rise-in mt-6 text-balance bg-linear-to-b from-content to-content-muted bg-clip-text pb-1 text-[24px] font-semibold leading-[1.1] tracking-[-0.03em] text-transparent @md:mt-7 @md:text-[32px] @2xl:text-[36px]"
        style={rise(60)}
      >
        {configured ? 'Ask, investigate, propose.' : 'How may I help you?'}
      </h2>

      <p
        className="rise-in mt-3 max-w-[48ch] text-pretty text-[13px] leading-relaxed text-content-muted @md:mt-4 @md:text-[14px]"
        style={rise(120)}
      >
        {configured
          ? `${agents.length || 'Specialist'} agents read your cluster, delivery, policies and cost with your permissions, cite the platform’s own knowledge, and turn any change into a pull request for you to review.`
          : `${notConfiguredReason ?? 'AI isn’t configured on this cluster yet (set AI_BASE_URL / AI_MODEL).'} Type any page, app or setting to jump straight to it.`}
      </p>

      {!configured && navHint ? (
        <div className="rise-in mt-6 text-[12px] text-content-muted" style={rise(180)}>
          Press <kbd className="rounded border border-edge-default bg-surface-sunken px-1 font-mono">⏎</kbd> to open{' '}
          <span className="font-medium text-content">{navHint.label}</span>
        </div>
      ) : null}

      {configured ? <Starters agent={agent} onPick={onPick} /> : null}

    </section>
  )
}

/**
 * The current agent's opening moves.
 *
 * The one thing an empty state owes the reader is a way out of it, and until
 * now this page had none: it described what the agents could do and then left
 * you to phrase the first question yourself. These are the runtime's own
 * `starters` for the selected agent, so they change with the agent and are
 * never invented here.
 *
 * Deliberately a row of lines, not a grid of cards. The version of this that
 * got removed was four tiles with a heading, an icon and a description each —
 * a block of furniture above the composer. A starter only has to be readable
 * and clickable, and at that size the text is the control. The arrow is the
 * only decoration and it only appears under the cursor.
 */
function Starters({ agent, onPick }: { agent?: AgentInfo; onPick(prompt: string): void }) {
  const starters = (agent?.starters ?? []).slice(0, 4)
  if (!starters.length) return null
  return (
    <ul
      className="rise-in mt-6 flex w-full max-w-3xl flex-wrap justify-center gap-2 @md:mt-7"
      style={rise(240)}
    >
      {starters.map((st) => (
        <li key={st.prompt}>
          <button
            type="button"
            onClick={() => onPick(st.prompt)}
            title={st.prompt}
            className={cn(
              'group inline-flex items-center gap-1.5 rounded-full border border-edge-default bg-surface-raised/80 px-3.5 py-2',
              'text-[12px] font-medium text-content-muted shadow-xs backdrop-blur-sm',
              'transition-colors duration-150',
              'hover:text-content hover:bg-surface-hover/50',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40',
            )}
          >
            {st.label}
            <span
              aria-hidden
              className="-ml-0.5 w-0 overflow-hidden text-brand-600 opacity-0 transition-all duration-150 group-hover:ml-0 group-hover:w-3 group-hover:opacity-100 dark:text-brand-300"
            >
              →
            </span>
          </button>
        </li>
      ))}
    </ul>
  )
}

/**
 * The entrance stagger.
 *
 * The hero used to carry one `rise-in` on the section, so four things arrived
 * as a single slab. Dealing them out in reading order — mark, headline,
 * sentence, then the facts — is what makes the page feel composed rather than
 * merely loaded. The total is under a quarter of a second: any longer and the
 * operator is waiting on an empty state, which is the opposite of the point.
 *
 * Only `animation-delay` is set here. `.rise-in` already declares `both`, so a
 * delayed element holds the `from` frame instead of flashing in at full
 * opacity first, and the reduced-motion block kills the animation outright —
 * which means these delays cannot strand anything invisible.
 */
function rise(ms: number): React.CSSProperties {
  return { animationDelay: `${ms}ms` }
}


/**
 * The mark: a bloom under it, a hairline ring around it, and one arc of brand
 * colour travelling that ring.
 *
 * The span is sized to the ring, not to the mark. It used to be an
 * `inline-flex` that the mark sized — 56px — while the ring it draws is 92px,
 * so the element's layout box was 36px smaller than the thing on screen. The
 * margin under it was therefore measured from the wrong edge, and by a
 * different amount at each breakpoint, which is why the gap below the mark
 * never matched the number in the class. It also made the span report as
 * overflowing in every layout check.
 *
 * One mark at one size, rather than a pair with `@md:hidden` on each: two
 * marks means two SVGs mounted and two `useId` gradient sets for one glyph,
 * and the ring around it is what should grow with the container anyway.
 *
 * The bloom is wider than this box and is meant to be. A glow that stopped at
 * a boundary would have an edge, and the whole point of it is that it does
 * not; only the ring is a real boundary, so only the ring sets the size that
 * the margin below is measured from.
 */
function Sigil() {
  return (
    <span className="rise-in relative flex h-[76px] w-[76px] items-center justify-center @md:h-[88px] @md:w-[88px]">
      <span aria-hidden className="absolute h-28 w-28 rounded-full bg-brand-500/14 blur-[36px] dark:bg-brand-500/25 @md:h-36 @md:w-36" />
      <span aria-hidden className="absolute inset-0 rounded-full border border-edge-subtle" />
      <span aria-hidden className="ai-sweep absolute inset-0 rounded-full" />
      <AdharAiMark size={48} className="relative" />
    </span>
  )
}


/** Markdown → one line of plain text: drop heading/emphasis/code marks and list bullets, keep hyphens inside words. */
export function plainText(md: string, max = 160): string {
  return md
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^\s{0,3}(?:[-*+]|\d+\.)\s+/gm, '')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/[*_`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
}

