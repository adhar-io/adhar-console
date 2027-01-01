import { type ReactNode, useEffect, useRef, useState } from 'react'
import { cn } from '@adhar/utils'
import { type Heading, normaliseLabel, PAGE_STATUS, type PageStatus } from '../data/pages-model.ts'
import { jumpToHeading } from './page-markdown.tsx'
import { IconCheck, IconClose, Popover } from './work-ui.tsx'

/**
 * Small pieces of the Pages documentation suite: the status lozenge and its
 * menu, the label editor, the page icon picker, the page actions menu and the
 * "On this page" outline with scroll spy. Flat: tinted fills, no coloured
 * borders, no lifts.
 */

/** A page's emoji, or a quiet document glyph when it has none. */
export function PageGlyph({ icon, className }: { icon?: string; className?: string }) {
  if (icon) return <span aria-hidden className={cn('w-4 shrink-0 text-center text-[13px] leading-5', className)}>{icon}</span>
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden className={cn('mx-px mt-[3px] shrink-0 text-content-subtle', className)}>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5M9 13h6M9 17h4" />
    </svg>
  )
}

export const IconLock = ({ size = 13 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><rect x="4" y="11" width="16" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg>
)

const TONE: Record<string, string> = {
  neutral: 'bg-surface-sunken text-content-muted',
  info: 'bg-sky-100 text-sky-800 dark:bg-sky-500/15 dark:text-sky-200',
  warn: 'bg-amber-100 text-amber-900 dark:bg-amber-500/15 dark:text-amber-200',
  good: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-200',
  bad: 'bg-rose-100 text-rose-800 dark:bg-rose-500/15 dark:text-rose-200',
}

export function StatusLozenge({ status, className }: { status?: PageStatus; className?: string }) {
  // An unknown stored status (older or imported pages) reads as in progress
  // rather than crashing every view that lists the page.
  const s = PAGE_STATUS[status ?? 'in-progress'] ?? PAGE_STATUS['in-progress']
  return <span className={cn('inline-flex items-center whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide', TONE[s.tone], className)}>{s.label}</span>
}

export function StatusMenu({ status, onChange, disabled }: { status?: PageStatus; onChange(s: PageStatus): void; disabled?: boolean }) {
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  if (disabled) return <StatusLozenge status={status} />
  return (
    <>
      <button ref={anchor} type="button" onClick={() => setOpen((o) => !o)} aria-haspopup="menu" aria-expanded={open} aria-label="Page status" className="rounded focus-visible:ring-2 focus-visible:ring-brand-500">
        <StatusLozenge status={status} className="cursor-pointer hover:opacity-80" />
      </button>
      <Popover anchor={anchor} open={open} onClose={() => setOpen(false)} width={260}>
        <ul role="menu" className="p-1">
          {(Object.keys(PAGE_STATUS) as PageStatus[]).map((k) => (
            <li key={k}>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={(status ?? 'in-progress') === k}
                onClick={() => {
                  setOpen(false)
                  if (k !== status) onChange(k)
                }}
                className="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left hover:bg-surface-sunken"
              >
                <span className="w-24 shrink-0 pt-0.5"><StatusLozenge status={k} /></span>
                <span className="min-w-0 flex-1 text-[12px] text-content-muted">{PAGE_STATUS[k].hint}</span>
                <span className={cn('pt-0.5 text-brand-600', (status ?? 'in-progress') === k ? 'visible' : 'invisible')}><IconCheck /></span>
              </button>
            </li>
          ))}
        </ul>
      </Popover>
    </>
  )
}

export function LabelChip({ label, onClick, onRemove }: { label: string; onClick?(): void; onRemove?(): void }) {
  return (
    <span className="inline-flex items-center gap-0.5 rounded-md bg-surface-sunken text-[11px] font-medium text-content-muted">
      {onClick
        ? <button type="button" onClick={onClick} className="rounded-md px-1.5 py-0.5 hover:text-content">#{label}</button>
        : <span className="px-1.5 py-0.5">#{label}</span>}
      {onRemove
        ? <button type="button" aria-label={`Remove label ${label}`} onClick={onRemove} className="mr-0.5 rounded p-0.5 text-content-subtle hover:bg-surface-raised hover:text-content"><IconClose size={10} /></button>
        : null}
    </span>
  )
}

/** Labels with inline add / remove. `known` feeds the suggestions. */
export function LabelEditor({ labels, known, onChange, onOpen, readOnly }: { labels: string[]; known: string[]; onChange(next: string[]): void; onOpen?(label: string): void; readOnly?: boolean }) {
  const [adding, setAdding] = useState(false)
  const [text, setText] = useState('')
  const listId = useRef(`page-labels-${Math.random().toString(36).slice(2, 8)}`).current
  const add = () => {
    const l = normaliseLabel(text)
    setText('')
    setAdding(false)
    if (l && !labels.includes(l)) onChange([...labels, l])
  }
  if (readOnly && !labels.length) return null
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {labels.map((l) => <LabelChip key={l} label={l} onClick={onOpen ? () => onOpen(l) : undefined} onRemove={readOnly ? undefined : () => onChange(labels.filter((x) => x !== l))} />)}
      {readOnly ? null : adding
        ? (
          <>
            <input
              autoFocus
              list={listId}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ',') {
                  e.preventDefault()
                  add()
                } else if (e.key === 'Escape') {
                  setText('')
                  setAdding(false)
                }
              }}
              onBlur={add}
              placeholder="label"
              aria-label="New label"
              className="h-6 w-28 rounded-md border border-edge-default bg-surface-raised px-1.5 text-[11px] text-content focus:outline-none focus:ring-2 focus:ring-brand-500/40"
            />
            <datalist id={listId}>{known.filter((k) => !labels.includes(k)).map((k) => <option key={k} value={k} />)}</datalist>
          </>
        )
        : (
          <button type="button" onClick={() => setAdding(true)} className="rounded-md px-1.5 py-0.5 text-[11px] font-medium text-content-subtle hover:bg-surface-sunken hover:text-content">
            + Label
          </button>
        )}
    </div>
  )
}

const PAGE_ICONS = ['📄', '📘', '📗', '📙', '📕', '📝', '📋', '📌', '🎯', '🧩', '🧭', '🛠️', '⚙️', '🚀', '🔐', '🧪', '📊', '💡', '🗂️', '📣', '🧱', '🐞', '🚨', '✅', '⭐', '🌱', '🔭', '📚', '🤝', '🗺️']

export function IconPicker({ value, onChange, children, disabled }: { value?: string; onChange(v: string | undefined): void; children: ReactNode; disabled?: boolean }) {
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  if (disabled) return <>{children}</>
  return (
    <>
      <button ref={anchor} type="button" onClick={() => setOpen((o) => !o)} aria-label="Change page icon" title="Change icon" className="rounded-lg hover:bg-surface-sunken">
        {children}
      </button>
      <Popover anchor={anchor} open={open} onClose={() => setOpen(false)} width={264}>
        <div className="grid grid-cols-8 gap-0.5 p-2">
          {PAGE_ICONS.map((e) => (
            <button
              key={e}
              type="button"
              onClick={() => {
                setOpen(false)
                onChange(e)
              }}
              className={cn('grid size-7 place-items-center rounded-md text-[16px] hover:bg-surface-sunken', value === e && 'bg-surface-sunken')}
            >
              {e}
            </button>
          ))}
        </div>
        {value
          ? (
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                onChange(undefined)
              }}
              className="border-t border-edge-subtle px-3 py-2 text-left text-[12px] text-content-muted hover:bg-surface-sunken"
            >
              Remove icon
            </button>
          )
          : null}
      </Popover>
    </>
  )
}

export type ActionItem = { id: string; label: string; icon?: ReactNode; run(): void; danger?: boolean; hint?: string } | 'divider'

export function ActionMenu({ items, label = 'More page actions', trigger }: { items: ActionItem[]; label?: string; /** Custom button face; defaults to a ⋯ icon button. */ trigger?: ReactNode }) {
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        ref={anchor}
        type="button"
        aria-label={trigger ? undefined : label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={trigger ? 'rounded-lg focus-visible:ring-2 focus-visible:ring-brand-500/50' : cn('grid size-8 place-items-center rounded-lg border border-edge-default bg-surface-raised text-content-muted hover:bg-surface-sunken hover:text-content', open && 'bg-surface-sunken text-content')}
      >
        {trigger ?? <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden><circle cx="5" cy="12" r="1.8" /><circle cx="12" cy="12" r="1.8" /><circle cx="19" cy="12" r="1.8" /></svg>}
      </button>
      <Popover anchor={anchor} open={open} onClose={() => setOpen(false)} width={236} align="end">
        <ul role="menu" className="overflow-auto p-1">
          {items.map((it, i) =>
            it === 'divider' ? <li key={`d${i}`} role="separator" className="my-1 h-px bg-edge-subtle" /> : (
              <li key={it.id}>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setOpen(false)
                    it.run()
                  }}
                  className={cn('flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-[13px] hover:bg-surface-sunken', it.danger ? 'text-rose-600 dark:text-rose-300' : 'text-content')}
                >
                  <span className={cn('grid w-4 shrink-0 place-items-center', it.danger ? '' : 'text-content-subtle')}>{it.icon}</span>
                  <span className="min-w-0 flex-1 truncate">{it.label}</span>
                  {it.hint ? <kbd className="font-sans text-[10px] text-content-subtle">{it.hint}</kbd> : null}
                </button>
              </li>
            )
          )}
        </ul>
      </Popover>
    </>
  )
}

/** The outline for screens too narrow for the rail: a closed disclosure above the text. */
export function OutlineDisclosure({ headings, className }: { headings: Heading[]; className?: string }) {
  const ref = useRef<HTMLDetailsElement>(null)
  if (headings.length < 2) return null
  const min = Math.min(...headings.map((h) => h.level))
  return (
    <details ref={ref} className={cn('group rounded-lg bg-surface-sunken/60', className)}>
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-lg px-3 py-2 text-[12px] font-medium text-content-muted hover:text-content [&::-webkit-details-marker]:hidden">
        <span className="inline-flex transition-transform group-open:rotate-90"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="m9 6 6 6-6 6" /></svg></span>
        On this page
        <span className="font-normal tabular-nums text-content-subtle">{headings.length}</span>
      </summary>
      <ol className="space-y-0.5 px-3 pb-2.5">
        {headings.map((h) => (
          <li key={h.id}>
            <a
              href={`#${h.id}`}
              onClick={(e) => {
                e.preventDefault()
                if (ref.current) ref.current.open = false
                jumpToHeading(h.id)
              }}
              style={{ paddingLeft: (h.level - min) * 12 }}
              className="block truncate rounded py-1 text-[13px] text-content-muted hover:text-content"
            >
              {h.text}
            </a>
          </li>
        ))}
      </ol>
    </details>
  )
}

/** "On this page" outline; highlights the section in view. */
export function OnThisPage({ headings }: { headings: Heading[] }) {
  const [active, setActive] = useState<string | undefined>(headings[0]?.id)
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined' || !headings.length) return
    const els = headings.map((h) => document.getElementById(h.id)).filter((x): x is HTMLElement => !!x)
    const seen = new Map<string, boolean>()
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) seen.set(e.target.id, e.isIntersecting)
      const first = headings.find((h) => seen.get(h.id))
      if (first) setActive(first.id)
    }, { rootMargin: '-64px 0px -60% 0px' })
    els.forEach((el) => io.observe(el))
    return () => io.disconnect()
  }, [headings])
  if (headings.length < 2) return null
  const min = Math.min(...headings.map((h) => h.level))
  return (
    <nav aria-label="On this page">
      <div className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-content-subtle">On this page</div>
      <ol className="space-y-0.5 border-l border-edge-subtle">
        {headings.map((h) => (
          <li key={h.id}>
            <a
              href={`#${h.id}`}
              onClick={(e) => {
                e.preventDefault()
                setActive(h.id)
                jumpToHeading(h.id)
              }}
              style={{ paddingLeft: 10 + (h.level - min) * 12 }}
              className={cn('-ml-px block truncate border-l py-0.5 pr-1 text-[12px] leading-5', active === h.id ? 'border-brand-600 font-medium text-content' : 'border-transparent text-content-muted hover:text-content')}
              title={h.text}
            >
              {h.text}
            </a>
          </li>
        ))}
      </ol>
    </nav>
  )
}

/** Highlight search terms in a snippet. */
export function Highlight({ text, terms }: { text: string; terms: string[] }) {
  const t = terms.filter(Boolean).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  if (!t.length) return <>{text}</>
  const parts = text.split(new RegExp(`(${t.join('|')})`, 'gi'))
  return <>{parts.map((p, i) => (i % 2 ? <mark key={i} className="rounded-sm bg-amber-100 px-0.5 text-inherit dark:bg-amber-500/25">{p}</mark> : p))}</>
}
