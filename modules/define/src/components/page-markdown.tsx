import { Fragment, type ReactNode, useMemo, useState } from 'react'
import { cn } from '@adhar/utils'
import { type Block, type CalloutKind, type Inline, inlineText, parseMarkdown, taskOrdinal } from '../data/pages-model.ts'
import type { Group } from '../data/insights-math.ts'
import { StateChip } from './insights-ui.tsx'
import { AppLink } from './app-link.tsx'

/**
 * Renders a page's markdown from the safe AST in `pages-model.ts` — every
 * construct becomes a React element (no HTML string is ever injected; links
 * are limited to http(s), mailto and in-app paths). Issue keys become live
 * chips with their current Plane state, `@mentions` and `[[wiki links]]`
 * become chips too. Documentation blocks (callouts, collapsible sections, the
 * table of contents and the sub-page list) render here as well.
 */

export interface IssueChipInfo {
  name: string
  group: Group
  stateName?: string
}

export interface MarkdownHooks {
  issueKeys?: Set<string>
  resolveIssue?(key: string): IssueChipInfo | undefined
  onIssue?(key: string): void
  onWiki?(title: string): void
  wikiExists?(title: string): boolean
  /** Called with the task's ordinal among all tasks (see `toggleTaskAt`). */
  onToggleTask?(ordinal: number): void
  /** Sub-pages, for `[[children]]`. */
  childPages?: Array<{ id: string; title: string; icon?: string; excerpt?: string }>
  onOpenPage?(id: string): void
  /** Heading anchors get a copy-link control (reading view only). */
  anchors?: boolean
}

export function PageMarkdown({ text, className, hooks = {} }: { text: string; className?: string; hooks?: MarkdownHooks }) {
  const blocks = useMemo(() => parseMarkdown(text, hooks.issueKeys), [text, hooks.issueKeys])
  if (!blocks.length) return <p className={cn('text-[13px] text-content-subtle', className)}>This page is empty.</p>
  return <div className={cn('space-y-3 text-[14px] leading-relaxed text-content', className)}>{blocks.map((b, i) => <BlockView key={i} b={b} index={i} hooks={hooks} blocks={blocks} />)}</div>
}

/** Nested blocks (callout / expand bodies): tasks there are read-only, ordinals are top-level only. */
function Nested({ blocks, hooks }: { blocks: Block[]; hooks: MarkdownHooks }) {
  const inner = { ...hooks, onToggleTask: undefined }
  return <div className="space-y-2">{blocks.map((b, i) => <BlockView key={i} b={b} index={i} hooks={inner} blocks={blocks} />)}</div>
}

const CALLOUT: Record<CalloutKind, { label: string; box: string; icon: string; path: ReactNode }> = {
  note: { label: 'Note', box: 'bg-sky-50 dark:bg-sky-500/10', icon: 'text-sky-600 dark:text-sky-300', path: <><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></> },
  tip: { label: 'Tip', box: 'bg-emerald-50 dark:bg-emerald-500/10', icon: 'text-emerald-600 dark:text-emerald-300', path: <><path d="M9 18h6M10 21h4" /><path d="M12 3a6 6 0 0 0-3.6 10.8c.6.5 1 1.2 1.1 2.2h5c.1-1 .5-1.7 1.1-2.2A6 6 0 0 0 12 3z" /></> },
  important: { label: 'Important', box: 'bg-violet-50 dark:bg-violet-500/10', icon: 'text-violet-600 dark:text-violet-300', path: <><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /><path d="M12 7v4M12 14h.01" /></> },
  warning: { label: 'Warning', box: 'bg-amber-50 dark:bg-amber-500/10', icon: 'text-amber-600 dark:text-amber-300', path: <><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" /><path d="M12 9v4M12 17h.01" /></> },
  caution: { label: 'Caution', box: 'bg-rose-50 dark:bg-rose-500/10', icon: 'text-rose-600 dark:text-rose-300', path: <><path d="M7.9 2h8.2L22 7.9v8.2L16.1 22H7.9L2 16.1V7.9z" /><path d="M12 8v4M12 16h.01" /></> },
}

function CodeBlock({ lang, v }: { lang: string; v: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="group/code relative">
      <pre className="max-h-112 overflow-auto rounded-lg bg-code p-3 pr-16 font-mono text-[12px] leading-relaxed text-code-fg">{v}</pre>
      <div className="absolute right-2 top-1.5 flex items-center gap-2">
        {lang ? <span className="text-[10px] uppercase text-code-fg/50">{lang}</span> : null}
        <button
          type="button"
          onClick={() => void navigator.clipboard?.writeText(v).then(() => {
            setCopied(true)
            setTimeout(() => setCopied(false), 1200)
          })}
          className="rounded px-1.5 py-0.5 text-[10px] font-medium text-code-fg/70 opacity-0 transition-opacity hover:bg-white/10 hover:text-code-fg focus-visible:opacity-100 group-hover/code:opacity-100"
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
    </div>
  )
}

function Toc({ blocks, onJump }: { blocks: Block[]; onJump(id: string): void }) {
  const items: Array<{ id: string; level: number; text: string }> = []
  const walk = (xs: Block[]) => {
    for (const b of xs) {
      if (b.t === 'h' && b.level <= 3) items.push({ id: b.id, level: b.level, text: inlineText(b.c) })
      else if (b.t === 'callout' || b.t === 'expand') walk(b.blocks)
    }
  }
  walk(blocks)
  const min = Math.min(...items.map((i) => i.level))
  if (!items.length) return null
  return (
    <nav aria-label="Contents" className="rounded-lg bg-surface-sunken/60 px-4 py-3">
      <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-content-subtle">Contents</div>
      <ol className="space-y-1 text-[13px]">
        {items.map((h) => (
          <li key={h.id} style={{ paddingLeft: (h.level - min) * 14 }}>
            <a href={`#${h.id}`} onClick={(e) => { e.preventDefault(); onJump(h.id) }} className="text-content-muted hover:text-brand-700 hover:underline dark:hover:text-brand-300">{h.text}</a>
          </li>
        ))}
      </ol>
    </nav>
  )
}

/** Scroll a heading into view (the page scrolls inside the shell's main element). */
export function jumpToHeading(id: string) {
  const el = typeof document !== 'undefined' ? document.getElementById(id) : null
  if (!el) return
  el.scrollIntoView({ behavior: 'smooth', block: 'start' })
  history.replaceState(history.state, '', `${location.pathname}${location.search}#${id}`)
}

function BlockView({ b, index, hooks, blocks }: { b: Block; index: number; hooks: MarkdownHooks; blocks: Block[] }) {
  const r = (xs: Inline[]) => renderInline(xs, hooks)
  switch (b.t) {
    case 'h': {
      const H = `h${Math.min(6, b.level)}` as 'h1'
      return (
        <H id={b.id || undefined} className={cn('group/h scroll-mt-20 font-semibold tracking-tight text-content', b.level === 1 ? 'pt-2 text-[24px]' : b.level === 2 ? 'pt-3 text-[19px]' : b.level === 3 ? 'pt-1 text-[16px]' : 'text-[14px]')}>
          {r(b.c)}
          {hooks.anchors && b.id
            ? (
              <a
                href={`#${b.id}`}
                aria-label="Link to this section"
                onClick={(e) => {
                  e.preventDefault()
                  jumpToHeading(b.id)
                  void navigator.clipboard?.writeText(location.href)
                }}
                className="ml-2 align-middle text-[0.7em] font-normal text-content-subtle opacity-0 transition-opacity hover:text-brand-600 focus-visible:opacity-100 group-hover/h:opacity-100"
              >
                #
              </a>
            )
            : null}
        </H>
      )
    }
    case 'callout': {
      const c = CALLOUT[b.kind]
      return (
        <aside className={cn('flex gap-3 rounded-lg px-4 py-3', c.box)} role="note">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden className={cn('mt-0.5 shrink-0', c.icon)}>{c.path}</svg>
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className={cn('text-[13px] font-semibold', c.icon)}>{b.title ? r(b.title) : c.label}</div>
            {b.blocks.length ? <Nested blocks={b.blocks} hooks={hooks} /> : null}
          </div>
        </aside>
      )
    }
    case 'expand':
      return (
        <details className="group/x rounded-lg bg-surface-sunken/50 [&[open]]:bg-surface-sunken/30">
          <summary className="flex cursor-pointer list-none items-center gap-2 rounded-lg px-3 py-2 text-[13px] font-medium text-content hover:bg-surface-sunken/70 [&::-webkit-details-marker]:hidden">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden className="shrink-0 text-content-subtle transition-transform group-open/x:rotate-90"><path d="m9 6 6 6-6 6" /></svg>
            {r(b.title)}
          </summary>
          <div className="px-3 pb-3 pl-8 pt-1"><Nested blocks={b.blocks} hooks={hooks} /></div>
        </details>
      )
    case 'toc':
      return <Toc blocks={blocks} onJump={jumpToHeading} />
    case 'children': {
      const kids = hooks.childPages ?? []
      if (!kids.length) return <p className="rounded-lg bg-surface-sunken/50 px-3 py-2 text-[12px] text-content-subtle">No sub-pages yet.</p>
      return (
        <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {kids.map((k) => (
            <li key={k.id}>
              <button type="button" onClick={() => hooks.onOpenPage?.(k.id)} className="card-hover block w-full rounded-lg border border-edge-default bg-surface-raised px-3 py-2.5 text-left">
                <div className="truncate text-[13px] font-medium text-content">{k.icon ? `${k.icon} ` : '📄 '}{k.title}</div>
                {k.excerpt ? <div className="mt-0.5 line-clamp-1 text-[12px] text-content-muted">{k.excerpt}</div> : null}
              </button>
            </li>
          ))}
        </ul>
      )
    }
    case 'p':
      return <p>{r(b.c)}</p>
    case 'quote':
      return <blockquote className="border-l-2 border-edge-default pl-3 text-content-muted">{r(b.c)}</blockquote>
    case 'ul':
      return (
        <ul className={cn('space-y-1', b.items.some((it) => it.checked !== undefined) ? 'pl-1' : 'list-disc pl-5 marker:text-content-subtle')}>
          {b.items.map((it, j) => (
            <li key={j} className={cn(it.checked !== undefined && 'flex list-none items-start gap-2')}>
              {it.checked !== undefined
                ? (
                  <input
                    type="checkbox"
                    checked={it.checked}
                    readOnly={!hooks.onToggleTask}
                    onChange={() => hooks.onToggleTask?.(taskOrdinal(blocks, index, j))}
                    className="mt-1 accent-brand-600"
                    aria-label="Task"
                  />
                )
                : null}
              <span className={cn(it.checked && 'text-content-subtle line-through')}>{r(it.c)}</span>
            </li>
          ))}
        </ul>
      )
    case 'ol':
      return <ol className="list-decimal space-y-1 pl-5 marker:text-content-subtle">{b.items.map((it, j) => <li key={j}>{r(it.c)}</li>)}</ol>
    case 'code':
      return <CodeBlock lang={b.lang} v={b.v} />
    case 'table':
      return (
        <div className="overflow-x-auto rounded-lg border border-edge-subtle">
          <table className="w-full text-[13px]">
            <thead className="bg-surface-sunken/60 text-left text-[11px] font-semibold uppercase tracking-wider text-content-subtle">
              <tr>{b.head.map((h, j) => <th key={j} className="px-3 py-2">{r(h)}</th>)}</tr>
            </thead>
            <tbody className="divide-y divide-edge-subtle">
              {b.rows.map((row, j) => <tr key={j}>{row.map((cell, k) => <td key={k} className="px-3 py-2 align-top">{r(cell)}</td>)}</tr>)}
            </tbody>
          </table>
        </div>
      )
    case 'hr':
      return <hr className="border-edge-default" />
  }
}

function renderInline(xs: Inline[], hooks: MarkdownHooks): ReactNode {
  return xs.map((x, i) => <Fragment key={i}>{inlineNode(x, hooks)}</Fragment>)
}

function inlineNode(x: Inline, hooks: MarkdownHooks): ReactNode {
  switch (x.t) {
    case 'text':
      return x.v
    case 'b':
      return <strong className="font-semibold">{renderInline(x.c, hooks)}</strong>
    case 'i':
      return <em>{renderInline(x.c, hooks)}</em>
    case 's':
      return <s className="text-content-muted">{renderInline(x.c, hooks)}</s>
    case 'code':
      return <code className="rounded bg-surface-sunken px-1 py-0.5 font-mono text-[12px]">{x.v}</code>
    case 'img':
      // referrerPolicy: a page's readers must not leak the console URL to image hosts.
      return <img src={x.src} alt={x.alt} loading="lazy" referrerPolicy="no-referrer" className="my-1 inline-block max-h-[32rem] max-w-full rounded-lg border border-edge-subtle align-middle" />
    case 'link': {
      const external = /^(https?:|mailto:)/i.test(x.href)
      // A console path (`/define?section=…`) routes in-app instead of reloading.
      if (x.href.startsWith('/')) {
        return (
          <AppLink href={x.href} className="text-brand-700 underline underline-offset-2 hover:text-brand-800 dark:text-brand-300">
            {renderInline(x.c, hooks)}
          </AppLink>
        )
      }
      return (
        <a href={x.href} target={external ? '_blank' : undefined} rel={external ? 'noreferrer noopener' : undefined} className="text-brand-700 underline underline-offset-2 hover:text-brand-800 dark:text-brand-300">
          {renderInline(x.c, hooks)}
        </a>
      )
    }
    case 'mention':
      return <span className="rounded bg-brand-50 px-1 font-medium text-brand-700 dark:bg-brand-500/15 dark:text-brand-200">@{x.v}</span>
    case 'wiki': {
      const exists = hooks.wikiExists?.(x.v) ?? true
      return (
        <button type="button" onClick={() => hooks.onWiki?.(x.v)} className={cn('rounded px-0.5 font-medium underline decoration-dotted underline-offset-2', exists ? 'text-brand-700 dark:text-brand-300' : 'text-content-subtle')} title={exists ? `Open “${x.v}”` : `No page called “${x.v}” — click to create it`}>
          {x.v}
        </button>
      )
    }
    case 'issue': {
      const info = hooks.resolveIssue?.(x.v)
      return (
        <button
          type="button"
          onClick={() => hooks.onIssue?.(x.v)}
          className="mx-0.5 inline-flex max-w-full items-center gap-1.5 rounded-md border border-edge-default bg-surface-raised px-1.5 py-0.5 align-baseline text-[12px] hover:border-edge-strong"
          title={info ? `${x.v}: ${info.name}` : `${x.v} — not found in loaded projects`}
        >
          <span className="font-mono text-[11px] font-semibold text-content-muted">{x.v}</span>
          {info
            ? (
              <>
                <span className="max-w-64 truncate text-content">{info.name}</span>
                <StateChip group={info.group} name={info.stateName} />
              </>
            )
            : null}
        </button>
      )
    }
  }
}
