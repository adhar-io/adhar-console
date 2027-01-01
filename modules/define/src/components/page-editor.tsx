import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react'
import { segmentClass, segmentedTrackClass } from '@adhar/shell-ui'
import { cn } from '@adhar/utils'
import { memberDisplayName, useMembers } from '../data/plane.ts'
import { IssueSearch } from './issue-search.tsx'
import { type MarkdownHooks, PageMarkdown } from './page-markdown.tsx'
import { readMinutes, wordCount } from '../data/pages-model.ts'

/**
 * Markdown editor for Define pages: toolbar, keyboard shortcuts (⌘B / ⌘I /
 * ⌘K / ⌘S), a `/` command menu for documentation blocks, `@` mention
 * autocomplete from Plane members, an issue picker that inserts live issue
 * references, a local draft backup, and a sanitised live preview (side by side
 * on wide screens, a toggle on phones). The writing area grows with the text
 * (no inner scrollbar where the browser supports `field-sizing`), the toolbar
 * can stay pinned while the page scrolls, and a footer counts the words.
 */

type Mode = 'write' | 'preview' | 'split'

type SlashCommand = { id: string; label: string; hint: string; icon: string; text: string; /** caret offset inside `text` */ at?: number }

/** The `/` menu. Snippets are plain markdown so pages stay portable. */
export const SLASH_COMMANDS: SlashCommand[] = [
  { id: 'h1', label: 'Heading 1', hint: 'Page section', icon: 'H1', text: '# ' },
  { id: 'h2', label: 'Heading 2', hint: 'Sub-section', icon: 'H2', text: '## ' },
  { id: 'h3', label: 'Heading 3', hint: 'Small heading', icon: 'H3', text: '### ' },
  { id: 'note', label: 'Info panel', hint: 'Neutral callout', icon: 'ℹ', text: '> [!NOTE]\n> ' },
  { id: 'tip', label: 'Tip panel', hint: 'Helpful advice', icon: '💡', text: '> [!TIP]\n> ' },
  { id: 'warning', label: 'Warning panel', hint: 'Needs attention', icon: '⚠', text: '> [!WARNING]\n> ' },
  { id: 'caution', label: 'Error panel', hint: 'Risk or danger', icon: '⛔', text: '> [!CAUTION]\n> ' },
  { id: 'important', label: 'Decision panel', hint: 'Key information', icon: '❗', text: '> [!IMPORTANT]\n> ' },
  { id: 'expand', label: 'Expand', hint: 'Collapsible section', icon: '▸', text: ':::expand Details\n\n:::\n', at: 18 },
  { id: 'toc', label: 'Table of contents', hint: 'Headings on this page', icon: '☰', text: '[[toc]]\n' },
  { id: 'children', label: 'Child pages', hint: 'List sub-pages', icon: '⊟', text: '[[children]]\n' },
  { id: 'task', label: 'Task list', hint: 'Checklist', icon: '☐', text: '- [ ] ' },
  { id: 'bullet', label: 'Bulleted list', hint: 'Simple list', icon: '•', text: '- ' },
  { id: 'numbered', label: 'Numbered list', hint: 'Ordered steps', icon: '1.', text: '1. ' },
  { id: 'table', label: 'Table', hint: '3 columns', icon: '⊞', text: '| Column | Column | Column |\n| --- | --- | --- |\n|  |  |  |\n', at: 51 },
  { id: 'code', label: 'Code block', hint: 'Monospace with copy', icon: '{}', text: '```\n\n```\n', at: 4 },
  { id: 'quote', label: 'Quote', hint: 'Block quote', icon: '❝', text: '> ' },
  { id: 'divider', label: 'Divider', hint: 'Horizontal rule', icon: '―', text: '---\n' },
  { id: 'image', label: 'Image', hint: 'Embed by URL', icon: '🖼', text: '![Alt text](https://)', at: 20 },
  { id: 'date', label: 'Today’s date', hint: 'Insert date', icon: '📅', text: '' },
]

const draftStorageKey = (key: string) => `adhar.define.page-draft.${key}`

/** Forget the local backup once a save lands. */
export function clearPageDraft(key: string) {
  try {
    localStorage.removeItem(draftStorageKey(key))
  } catch { /* storage unavailable */ }
}

export function PageEditor({
  value,
  onChange,
  onSave,
  hooks,
  autoFocus,
  draftKey,
  baseline,
  stickyTop,
}: {
  value: string
  onChange(v: string): void
  onSave?(): void
  hooks?: MarkdownHooks
  autoFocus?: boolean
  /** Back unsaved text up to localStorage under this key (e.g. `<pageId>`). */
  draftKey?: string
  /** The saved text; a backup equal to it is stale and dropped. */
  baseline?: string
  /** Pin the toolbar this many pixels below the top of the scrolling page (wide screens). */
  stickyTop?: number
}) {
  const ref = useRef<HTMLTextAreaElement>(null)
  const [mode, setMode] = useState<Mode>(() => (typeof matchMedia !== 'undefined' && matchMedia('(min-width: 1024px)').matches ? 'split' : 'write'))
  const [picker, setPicker] = useState(false)
  const members = useMembers()
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null)
  const [active, setActive] = useState(0)
  const [slash, setSlash] = useState<{ start: number; query: string } | null>(null)
  const [restore, setRestore] = useState<{ text: string; at: number } | null>(null)

  useEffect(() => {
    if (autoFocus) ref.current?.focus()
  }, [autoFocus])

  // Offer a backup left behind by a closed tab or a failed save.
  useEffect(() => {
    if (!draftKey) return
    try {
      const raw = localStorage.getItem(draftStorageKey(draftKey))
      if (!raw) return
      const d = JSON.parse(raw) as { text?: string; at?: number }
      if (typeof d.text === 'string' && d.text !== value && d.text !== baseline) setRestore({ text: d.text, at: d.at ?? 0 })
      else clearPageDraft(draftKey)
    } catch { /* ignore a corrupt backup */ }
    // Only on open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey])

  useEffect(() => {
    if (!draftKey || restore) return
    const t = setTimeout(() => {
      try {
        if (value === baseline) clearPageDraft(draftKey)
        else localStorage.setItem(draftStorageKey(draftKey), JSON.stringify({ text: value, at: Date.now() }))
      } catch { /* quota or private mode */ }
    }, 600)
    return () => clearTimeout(t)
  }, [draftKey, value, baseline, restore])

  const slashItems = useMemo(() => {
    if (!slash) return []
    const q = slash.query.toLowerCase()
    if (!q) return SLASH_COMMANDS.slice(0, 10)
    // Label prefix, then a word in the label, then id / hint.
    const rank = (c: SlashCommand) => {
      const l = c.label.toLowerCase()
      if (l.startsWith(q) || c.id.startsWith(q)) return 0
      if (l.split(/\s+/).some((w) => w.startsWith(q))) return 1
      if (l.includes(q)) return 2
      return c.hint.toLowerCase().includes(q) ? 3 : 9
    }
    return SLASH_COMMANDS.map((c) => [c, rank(c)] as const).filter(([, r]) => r < 9).sort((a, b) => a[1] - b[1]).map(([c]) => c).slice(0, 10)
  }, [slash])

  const words = useMemo(() => wordCount(value), [value])
  const names = useMemo(() => (members.data ?? []).map((m) => memberDisplayName(m)).filter(Boolean), [members.data])
  const suggestions = mention ? names.filter((n) => n.toLowerCase().includes(mention.query.toLowerCase())).slice(0, 6) : []

  /** Replace the selection (or insert at the caret) and keep focus. */
  const edit = (fn: (sel: string) => { text: string; select?: [number, number] }) => {
    const el = ref.current
    if (!el) return
    const { selectionStart: s, selectionEnd: e } = el
    const out = fn(value.slice(s, e))
    const next = value.slice(0, s) + out.text + value.slice(e)
    onChange(next)
    requestAnimationFrame(() => {
      el.focus()
      // `select` is relative to where the text went in; default: caret after it.
      const [a, b] = out.select ?? [out.text.length, out.text.length]
      el.setSelectionRange(s + a, s + b)
    })
  }
  const wrap = (l: string, r = l, placeholder = 'text') => edit((sel) => ({ text: `${l}${sel || placeholder}${r}`, select: [l.length, l.length + (sel || placeholder).length] }))
  const linePrefix = (prefix: string) => {
    const el = ref.current
    if (!el) return
    const s = el.selectionStart
    const lineStart = value.lastIndexOf('\n', s - 1) + 1
    onChange(value.slice(0, lineStart) + prefix + value.slice(lineStart))
    requestAnimationFrame(() => {
      el.focus()
      el.setSelectionRange(s + prefix.length, s + prefix.length)
    })
  }
  const insert = (text: string) => edit(() => ({ text }))

  const detectMention = (text: string, caret: number) => {
    const before = text.slice(0, caret)
    const m = /(^|[\s(])@([\w.-]{0,30})$/.exec(before)
    setMention(m ? { start: caret - m[2].length - 1, query: m[2] } : null)
    // `/` only opens the menu at the start of a line, so URLs and fractions are safe.
    const sm = /(^|\n)[ \t]*\/([\w-]{0,20})$/.exec(before)
    setSlash(sm ? { start: caret - sm[2].length - 1, query: sm[2] } : null)
    setActive(0)
  }
  const pickSlash = (c: SlashCommand) => {
    const el = ref.current
    if (!slash || !el) return
    const caret = el.selectionStart
    const text = c.id === 'date' ? new Date().toISOString().slice(0, 10) : c.text
    onChange(value.slice(0, slash.start) + text + value.slice(caret))
    setSlash(null)
    const pos = slash.start + (c.at ?? text.length)
    requestAnimationFrame(() => {
      el.focus()
      el.setSelectionRange(pos, pos)
    })
  }
  const pickMention = (name: string) => {
    if (!mention || !ref.current) return
    const caret = ref.current.selectionStart
    const token = /^[\w.-]+$/.test(name) ? `@${name} ` : `@[${name}] `
    const next = value.slice(0, mention.start) + token + value.slice(caret)
    onChange(next)
    setMention(null)
    const pos = mention.start + token.length
    requestAnimationFrame(() => {
      ref.current?.focus()
      ref.current?.setSelectionRange(pos, pos)
    })
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (slash && slashItems.length) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        return setActive((a) => (a + 1) % slashItems.length)
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        return setActive((a) => (a - 1 + slashItems.length) % slashItems.length)
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        return pickSlash(slashItems[Math.min(active, slashItems.length - 1)])
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        return setSlash(null)
      }
    }
    if (mention && suggestions.length) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        return setActive((a) => (a + 1) % suggestions.length)
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        return setActive((a) => (a - 1 + suggestions.length) % suggestions.length)
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        return pickMention(suggestions[active])
      }
      if (e.key === 'Escape') return setMention(null)
    }
    const mod = e.metaKey || e.ctrlKey
    if (mod && e.key.toLowerCase() === 's') {
      e.preventDefault()
      onSave?.()
    } else if (mod && e.key.toLowerCase() === 'b') {
      e.preventDefault()
      wrap('**')
    } else if (mod && e.key.toLowerCase() === 'i') {
      e.preventDefault()
      wrap('_')
    } else if (mod && e.key.toLowerCase() === 'k') {
      e.preventDefault()
      edit((sel) => ({ text: `[${sel || 'link'}](https://)`, select: [(sel || 'link').length + 3, (sel || 'link').length + 11] }))
    } else if (e.key === 'Tab') {
      e.preventDefault()
      insert('  ')
    }
  }

  const tools: Array<{ label: string; title: string; run(): void }> = [
    { label: 'H2', title: 'Heading', run: () => linePrefix('## ') },
    { label: 'B', title: 'Bold (⌘B)', run: () => wrap('**') },
    { label: 'I', title: 'Italic (⌘I)', run: () => wrap('_') },
    { label: 'S', title: 'Strikethrough', run: () => wrap('~~') },
    { label: '`', title: 'Inline code', run: () => wrap('`') },
    { label: '•', title: 'Bullet list', run: () => linePrefix('- ') },
    { label: '1.', title: 'Numbered list', run: () => linePrefix('1. ') },
    { label: '☐', title: 'Task', run: () => linePrefix('- [ ] ') },
    { label: '❝', title: 'Quote', run: () => linePrefix('> ') },
    { label: '{ }', title: 'Code block', run: () => edit((sel) => ({ text: `\n\`\`\`\n${sel || 'code'}\n\`\`\`\n`, select: [5, 5 + (sel || 'code').length] })) },
    { label: '⊞', title: 'Table', run: () => insert('\n| Column | Column |\n| --- | --- |\n|  |  |\n') },
    { label: 'ℹ', title: 'Info panel', run: () => edit((sel) => ({ text: `\n> [!NOTE]\n> ${sel || 'Note'}\n`, select: [13, 13 + (sel || 'Note').length] })) },
    { label: '▸', title: 'Expand section', run: () => edit((sel) => ({ text: `\n:::expand Details\n${sel || ''}\n:::\n`, select: [11, 18] })) },
    { label: '☰', title: 'Table of contents', run: () => insert('\n[[toc]]\n') },
    { label: '🔗', title: 'Link (⌘K)', run: () => edit((sel) => ({ text: `[${sel || 'link'}](https://)`, select: [(sel || 'link').length + 3, (sel || 'link').length + 11] })) },
    { label: '[[ ]]', title: 'Link to a page', run: () => wrap('[[', ']]', 'Page title') },
    { label: '@', title: 'Mention', run: () => insert('@') },
  ]

  return (
    <div className="rounded-xl border border-edge-default bg-surface-raised">
      <div
        className={cn('flex flex-wrap items-center gap-0.5 rounded-t-xl border-b border-edge-subtle bg-surface-raised px-2 py-1.5', stickyTop !== undefined && 'lg:sticky lg:z-10')}
        style={stickyTop !== undefined ? { top: stickyTop } : undefined}
      >
        {tools.map((t) => (
          <button key={t.title} type="button" title={t.title} aria-label={t.title} onClick={t.run} className="min-w-7 rounded px-1.5 py-1 text-[12px] font-semibold text-content-muted hover:bg-surface-sunken hover:text-content">
            {t.label}
          </button>
        ))}
        <button type="button" onClick={() => setPicker((p) => !p)} className={cn('rounded px-1.5 py-1 text-[12px] font-semibold text-content-muted hover:bg-surface-sunken hover:text-content', picker && 'bg-surface-sunken text-content')} title="Insert a Plane issue">
          # Issue
        </button>
        <span className="ml-2 hidden text-[11px] text-content-subtle xl:inline">Type / for blocks</span>
        <div className={cn(segmentedTrackClass, 'ml-auto')}>
          {(['write', 'split', 'preview'] as Mode[]).map((m) => (
            <button key={m} type="button" onClick={() => setMode(m)} className={segmentClass(mode === m, { size: 'xs', className: cn('capitalize', m === 'split' && 'hidden lg:inline-flex') })}>
              {m}
            </button>
          ))}
        </div>
      </div>
      {restore
        ? (
          <div className="flex flex-wrap items-center gap-2 border-b border-edge-subtle bg-surface-sunken/60 px-3 py-2 text-[12px] text-content-muted">
            <span className="min-w-0 flex-1">Unsaved changes from {restore.at ? new Date(restore.at).toLocaleString() : 'an earlier session'} were found on this device.</span>
            <button
              type="button"
              className="rounded-md bg-brand-600 px-2 py-1 font-medium text-white hover:bg-brand-700"
              onClick={() => {
                onChange(restore.text)
                setRestore(null)
              }}
            >
              Restore
            </button>
            <button
              type="button"
              className="rounded-md px-2 py-1 font-medium text-content-muted hover:bg-surface-sunken hover:text-content"
              onClick={() => {
                if (draftKey) clearPageDraft(draftKey)
                setRestore(null)
              }}
            >
              Discard
            </button>
          </div>
        )
        : null}
      {picker
        ? (
          <div className="border-b border-edge-subtle p-2">
            <IssueSearch
              autoFocus
              onPick={(h) => {
                insert(`${h.project__identifier}-${h.sequence_id} `)
                setPicker(false)
              }}
              placeholder="Find an issue to reference…"
            />
          </div>
        )
        : null}
      <div className={cn('grid', mode === 'split' && 'lg:grid-cols-2 lg:divide-x lg:divide-edge-subtle')}>
        {mode !== 'preview'
          ? (
            <div className="relative">
              <textarea
                ref={ref}
                value={value}
                onChange={(e) => {
                  onChange(e.target.value)
                  detectMention(e.target.value, e.target.selectionStart)
                }}
                onKeyDown={onKeyDown}
                onBlur={() =>
                  setTimeout(() => {
                    setMention(null)
                    setSlash(null)
                  }, 150)}
                spellCheck
                aria-label="Page content (markdown)"
                className="block min-h-112 w-full resize-y bg-transparent p-4 [field-sizing:content] font-mono text-[13px] leading-relaxed text-content placeholder:text-content-subtle focus:outline-none"
                placeholder="Write in markdown. / for blocks, @ to mention, KEY-123 to reference an issue, [[Page]] to link a page."
              />
              {slash && slashItems.length
                ? (
                  <ul role="listbox" aria-label="Insert block" className="absolute left-4 top-4 z-20 max-h-80 w-72 overflow-auto rounded-lg border border-edge-default bg-surface-raised py-1 shadow-lg">
                    {slashItems.map((c, i) => (
                      <li key={c.id}>
                        <button
                          type="button"
                          role="option"
                          aria-selected={i === active}
                          onMouseDown={(e) => e.preventDefault()}
                          onMouseEnter={() => setActive(i)}
                          onClick={() => pickSlash(c)}
                          className={cn('flex w-full items-center gap-2.5 px-2.5 py-1.5 text-left', i === active ? 'bg-surface-sunken' : '')}
                        >
                          <span aria-hidden className="grid size-7 shrink-0 place-items-center rounded-md border border-edge-subtle bg-surface-base text-[11px] font-semibold text-content-muted">{c.icon}</span>
                          <span className="min-w-0">
                            <span className="block text-[13px] text-content">{c.label}</span>
                            <span className="block text-[11px] text-content-subtle">{c.hint}</span>
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )
                : null}
              {mention && suggestions.length
                ? (
                  <ul role="listbox" className="absolute left-4 top-4 z-20 w-60 overflow-hidden rounded-lg border border-edge-default bg-surface-raised py-1 shadow-lg">
                    {suggestions.map((n, i) => (
                      <li key={n}>
                        <button type="button" role="option" aria-selected={i === active} onMouseDown={(e) => e.preventDefault()} onClick={() => pickMention(n)} className={cn('block w-full px-3 py-1.5 text-left text-[13px]', i === active ? 'bg-surface-sunken text-content' : 'text-content-muted')}>
                          @{n}
                        </button>
                      </li>
                    ))}
                  </ul>
                )
                : null}
            </div>
          )
          : null}
        {mode !== 'write'
          ? (
            <div className="min-h-112 overflow-auto p-4">
              <PageMarkdown text={value} hooks={hooks} />
            </div>
          )
          : null}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-edge-subtle px-3 py-1.5 text-[11px] text-content-subtle">
        <span className="tabular-nums">{words.toLocaleString()} {words === 1 ? 'word' : 'words'}{words ? ` · ${readMinutes(words)} min read` : ''}</span>
        <span className="hidden sm:inline">⌘S save · ⌘B bold · ⌘I italic · ⌘K link · / blocks · @ mention</span>
      </div>
    </div>
  )
}
