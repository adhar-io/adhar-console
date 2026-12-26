import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react'
import { Badge, Checkbox, EmptyState, Input, PageActions, SearchInput, Select, Tabs, useToast } from '@adhar/shell-ui'
import { cn } from '@adhar/utils'
import { useDesignParams, useSetDesignParams } from '../data/nav.ts'
import {
  CATALOG,
  type CatalogEntry,
  CATEGORIES,
  type Control,
  type Example,
  type Values,
} from '../components/catalog-registry.tsx'
import { CodeBlock, copyText, IconCopy, IconMoon, IconSun, Segmented } from '../components/ux-kit.tsx'
import { useDesignScope } from '../data/design-scope.ts'
import { ProjectComponents, useShellUsage } from '../components/project-components.tsx'
import { Icon } from '../components/ui-bits.tsx'

const SHELL_NAMES = [...new Set(CATALOG.flatMap((c) => c.imports))]

type Mode = 'light' | 'dark'

/**
 * Component Catalog — the live reference for `@adhar/shell-ui`, the design
 * system every console page is built from. Each component renders for real
 * (not a screenshot) with a props playground, worked examples, copyable usage
 * snippets and a props table; previews switch between light and dark
 * independently of the console theme. With no component open it shows the
 * whole system as a gallery. Deep links: `?section=catalog&component=button`.
 */
export function Catalog() {
  const params = useDesignParams()
  const setParams = useSetDesignParams()
  const scope = useDesignScope()
  const tab = params.tab === 'project' ? 'project' : 'shell'
  const usage = useShellUsage(scope, SHELL_NAMES)
  const [q, setQ] = useState('')
  const [mode, setMode] = useState<Mode>(() => (appIsDark() ? 'dark' : 'light'))

  const filtered = useMemo(() => {
    const n = q.trim().toLowerCase()
    if (!n) return CATALOG
    return CATALOG.filter((c) =>
      `${c.name} ${c.category} ${c.description} ${c.imports.join(' ')} ${c.props.map((p) => p.name).join(' ')}`.toLowerCase().includes(n)
    )
  }, [q])

  const active = params.component ? CATALOG.find((c) => c.id === params.component) : undefined
  const open = (id: string | undefined) => setParams({ component: id })

  const tabs = (
    <Tabs<'shell' | 'project'>
      tabs={[
        { id: 'shell', label: 'Adhar UI', badge: String(CATALOG.length) },
        { id: 'project', label: scope.project ? `${scope.activeProject?.name ?? scope.project} components` : 'Project components' },
      ]}
      value={tab}
      onChange={(id) => setParams({ tab: id === 'shell' ? undefined : id, component: undefined })}
      ariaLabel="Component sources"
    />
  )
  if (tab === 'project') {
    return (
      <div className="space-y-4">
        {tabs}
        <ProjectComponents scope={scope} shellNames={SHELL_NAMES} />
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <PageActions>
        <Segmented<Mode>
          ariaLabel="Preview theme"
          value={mode}
          onChange={setMode}
          options={[
            { value: 'light', label: <><IconSun size={12} /> Light</> },
            { value: 'dark', label: <><IconMoon size={12} /> Dark</> },
          ]}
        />
      </PageActions>
      {tabs}

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[236px_minmax(0,1fr)]">
        <aside className="overflow-hidden rounded-xl border border-edge-default bg-surface-raised shadow-xs lg:sticky lg:top-4 lg:self-start">
          <div className="border-b border-edge-subtle p-2.5">
            <SearchInput value={q} onChange={setQ} placeholder="Find a component" shortcut={false} />
          </div>
          <nav aria-label="Components" className="flex gap-1 overflow-x-auto p-1.5 lg:block lg:max-h-[calc(100dvh-16rem)] lg:space-y-3 lg:overflow-y-auto">
            <button
              type="button"
              onClick={() => open(undefined)}
              aria-current={!active ? 'page' : undefined}
              className={navItemClass(!active)}
            >
              <span className="flex-1">Overview</span>
              <span className="font-mono text-[10px] text-content-subtle">{CATALOG.length}</span>
            </button>
            {CATEGORIES.map((cat) => {
              const items = filtered.filter((c) => c.category === cat)
              if (!items.length) return null
              return (
                <div key={cat} className="flex shrink-0 gap-1 lg:block">
                  <div className="hidden px-2 pb-1 pt-1 text-[10.5px] font-semibold uppercase tracking-wider text-content-subtle lg:flex lg:items-center">
                    <span className="flex-1">{cat}</span>
                    <span className="font-mono font-normal">{items.length}</span>
                  </div>
                  {items.map((c) => (
                    <button key={c.id} type="button" onClick={() => open(c.id)} aria-current={active?.id === c.id ? 'page' : undefined} className={navItemClass(active?.id === c.id)}>
                      <span className="flex-1 truncate">{c.name}</span>
                      {usage ? <UsageDot n={c.imports.reduce((n, i) => n + (usage.get(i) ?? 0), 0)} /> : null}
                    </button>
                  ))}
                </div>
              )
            })}
            {filtered.length === 0 ? <p className="px-2 py-3 text-xs text-content-subtle">No components match “{q}”.</p> : null}
          </nav>
        </aside>

        {active
          ? <ComponentDoc key={active.id} entry={active} mode={mode} usage={usage} onOpen={open} />
          : <Overview entries={filtered} mode={mode} usage={usage} query={q} onOpen={open} />}
      </div>
    </div>
  )
}

function navItemClass(on: boolean) {
  return cn(
    'flex shrink-0 items-center gap-2 whitespace-nowrap rounded-md px-2 py-1.5 text-left text-[13px] transition-colors lg:w-full',
    on ? 'bg-brand-50 font-medium text-brand-700 dark:bg-brand-500/15 dark:text-brand-200' : 'text-content-muted hover:bg-surface-sunken hover:text-content',
  )
}

function UsageDot({ n }: { n: number }) {
  return n ? <span className="font-mono text-[10px] text-content-subtle" title={`${n} uses in this scope's components`}>{n}</span> : null
}

function usesOf(entry: CatalogEntry, usage: Map<string, number> | null) {
  return usage ? entry.imports.reduce((n, i) => n + (usage.get(i) ?? 0), 0) : null
}

/* ───────────────────────────── overview gallery ───────────────────────────── */

function Overview({ entries, mode, usage, query, onOpen }: { entries: CatalogEntry[]; mode: Mode; usage: Map<string, number> | null; query: string; onOpen(id: string): void }) {
  const totalProps = entries.reduce((n, e) => n + e.props.length, 0)
  const withPlayground = entries.filter((e) => e.controls).length
  return (
    <div className="min-w-0 space-y-6">
      <div className="flex flex-wrap items-center gap-4 rounded-xl border border-edge-default bg-surface-raised px-4 py-3 shadow-xs">
        <span className="grid size-10 place-items-center rounded-xl bg-indigo-50 text-indigo-700 dark:bg-indigo-500/10 dark:text-indigo-300" aria-hidden>
          <Icon name="component" size={18} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[15px] font-semibold text-content">Adhar UI</div>
          <div className="text-[12px] text-content-muted">
            The components every console page is built from — <code className="font-mono text-[11px]">@adhar/shell-ui</code>, rendered live. Themes follow Design Tokens.
          </div>
        </div>
        <Stat label="Components" value={entries.length} />
        <Stat label="With playground" value={withPlayground} />
        <Stat label="Documented props" value={totalProps} />
      </div>
      {entries.length === 0 ? (
        <EmptyState compact icon={<Icon name="search" size={20} />} title="No components match" description={`Nothing matches “${query}”.`} />
      ) : (
        CATEGORIES.map((cat) => {
          const items = entries.filter((e) => e.category === cat)
          if (!items.length) return null
          return (
            <section key={cat} className="space-y-2.5">
              <h3 className="flex items-center gap-2 text-[13px] font-semibold text-content">
                {cat}
                <span className="rounded-full bg-surface-sunken px-1.5 font-mono text-[10px] font-normal text-content-subtle">{items.length}</span>
              </h3>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 2xl:grid-cols-3">
                {items.map((e) => {
                  const uses = usesOf(e, usage)
                  return (
                    <button key={e.id} type="button" onClick={() => onOpen(e.id)} className="card-hover group flex flex-col overflow-hidden rounded-xl border border-edge-default bg-surface-raised text-left shadow-xs">
                      <div className="pointer-events-none relative h-36 overflow-hidden border-b border-edge-subtle" aria-hidden inert>
                        <PreviewFrame mode={mode} className="h-full" compact>
                          <div className="origin-center scale-[0.85]">{previewOf(e)}</div>
                        </PreviewFrame>
                      </div>
                      <div className="flex flex-1 flex-col gap-1 p-3.5">
                        <div className="flex items-center gap-2">
                          <span className="text-[13.5px] font-semibold text-content">{e.name}</span>
                          {e.controls ? <span className="rounded-full bg-brand-50 px-1.5 py-0.5 text-[10px] font-medium text-brand-700 dark:bg-brand-500/10 dark:text-brand-300">Playground</span> : null}
                          {uses ? <span className="ml-auto text-[11px] text-content-subtle">{uses} uses</span> : null}
                        </div>
                        <p className="line-clamp-2 text-[12px] leading-relaxed text-content-muted"><InlineCode text={e.description} /></p>
                      </div>
                    </button>
                  )
                })}
              </div>
            </section>
          )
        })
      )}
    </div>
  )
}

function previewOf(e: CatalogEntry): ReactNode {
  if (e.controls && e.render) return e.render(Object.fromEntries(e.controls.map((c) => [c.key, c.default])))
  return e.examples[0]?.render() ?? null
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="min-w-20 text-right max-sm:text-left">
      <div className="text-[17px] font-semibold tabular-nums text-content">{value}</div>
      <div className="text-[11px] text-content-subtle">{label}</div>
    </div>
  )
}

/* ───────────────────────────── doc page ───────────────────────────── */

function ComponentDoc({ entry, mode, usage, onOpen }: { entry: CatalogEntry; mode: Mode; usage: Map<string, number> | null; onOpen(id: string): void }) {
  const toast = useToast()
  const importLine = `import { ${entry.imports.join(', ')} } from '@adhar/shell-ui'`
  const copy = (text: string, what: string) =>
    copyText(text).then(() => toast.success(`${what} copied`), () => toast.error('Could not copy'))
  const idx = CATALOG.findIndex((c) => c.id === entry.id)
  const prev = CATALOG[idx - 1]
  const next = CATALOG[idx + 1]
  const uses = usesOf(entry, usage)
  const sections = [
    entry.controls && entry.render && entry.code ? ['playground', 'Playground'] : null,
    entry.examples.length ? ['examples', `Examples · ${entry.examples.length}`] : null,
    entry.guidance?.length ? ['guidance', 'Guidance'] : null,
    ['props', `Props · ${entry.props.length}`],
  ].filter(Boolean) as [string, string][]

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      if (e.metaKey || e.ctrlKey || e.altKey || t?.closest('input,textarea,select,[contenteditable="true"]')) return
      if (e.key === '[' && prev) onOpen(prev.id)
      if (e.key === ']' && next) onOpen(next.id)
    }
    globalThis.addEventListener('keydown', onKey)
    return () => globalThis.removeEventListener('keydown', onKey)
  }, [prev, next, onOpen])

  return (
    <article className="min-w-0 space-y-5">
      <header className="rounded-xl border border-edge-default bg-surface-raised p-5 shadow-xs">
        <div className="flex flex-wrap items-start gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-xl font-semibold tracking-tight text-content">{entry.name}</h2>
              <Badge tone="brand">{entry.category}</Badge>
              {uses !== null ? <span className="text-xs text-content-muted" title="JSX usages in the scanned project component files (Project components tab)">{uses} use{uses === 1 ? '' : 's'} in project components</span> : null}
            </div>
            <p className="mt-1.5 max-w-3xl text-[13.5px] leading-relaxed text-content-muted"><InlineCode text={entry.description} /></p>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <PagerBtn dir="prev" entry={prev} onOpen={onOpen} />
            <PagerBtn dir="next" entry={next} onOpen={onOpen} />
          </div>
        </div>
        <div className="mt-3.5 flex items-center gap-2 rounded-lg border border-edge-default bg-surface-sunken/60 px-3 py-2">
          <code className="min-w-0 flex-1 truncate font-mono text-xs text-content">{importLine}</code>
          <button type="button" onClick={() => copy(importLine, 'Import')} aria-label="Copy import" title="Copy import" className="rounded p-1 text-content-subtle hover:bg-surface-raised hover:text-content">
            <IconCopy size={13} />
          </button>
        </div>
        <nav aria-label="On this page" className="mt-3 flex flex-wrap gap-1.5">
          {sections.map(([id, label]) => (
            <a key={id} href={`#cc-${id}`} onClick={(e) => { e.preventDefault(); document.getElementById(`cc-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }) }}
              className="rounded-full bg-surface-sunken px-2.5 py-1 text-[11.5px] font-medium text-content-muted transition hover:text-content">
              {label}
            </a>
          ))}
        </nav>
      </header>

      {entry.controls && entry.render && entry.code ? <Playground entry={entry} mode={mode} onCopy={(c) => copy(c, 'Code')} /> : null}

      {entry.examples.length ? (
        <section id="cc-examples" className="scroll-mt-4 space-y-3">
          <h3 className="text-[13px] font-semibold text-content">Examples</h3>
          {entry.examples.map((ex) => <ExampleBlock key={ex.title} ex={ex} mode={mode} onCopy={(c) => copy(c, 'Code')} />)}
        </section>
      ) : null}

      {entry.guidance?.length ? <Guidance items={entry.guidance} /> : null}

      <PropsTable entry={entry} />
    </article>
  )
}

function PagerBtn({ dir, entry, onOpen }: { dir: 'prev' | 'next'; entry?: CatalogEntry; onOpen(id: string): void }) {
  return (
    <button
      type="button"
      disabled={!entry}
      onClick={() => entry && onOpen(entry.id)}
      title={entry ? `${dir === 'prev' ? 'Previous' : 'Next'}: ${entry.name} (${dir === 'prev' ? '[' : ']'})` : undefined}
      aria-label={dir === 'prev' ? 'Previous component' : 'Next component'}
      className="grid size-8 place-items-center rounded-md border border-edge-default text-content-muted transition hover:bg-surface-sunken hover:text-content disabled:opacity-40 disabled:hover:bg-transparent"
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d={dir === 'prev' ? 'm15 18-6-6 6-6' : 'm9 18 6-6-6-6'} />
      </svg>
    </button>
  )
}

const DONT = /^(never|don['’]t|do not|avoid|no )/i

/** Renders `backtick` spans in registry copy as inline code. */
function InlineCode({ text }: { text: string }) {
  const parts = text.split(/`([^`]+)`/)
  return (
    <>
      {parts.map((p, i) =>
        i % 2 ? <code key={i} className="rounded bg-surface-sunken px-1 py-px font-mono text-[0.9em] text-content">{p}</code> : p
      )}
    </>
  )
}

function Guidance({ items }: { items: string[] }) {
  const dont = items.filter((g) => DONT.test(g))
  const dos = items.filter((g) => !DONT.test(g))
  const col = (title: string, list: string[], tone: 'do' | 'dont') =>
    list.length ? (
      <div className="rounded-xl border border-edge-default bg-surface-raised p-4 shadow-xs">
        <div className={cn('mb-2 flex items-center gap-1.5 text-[12px] font-semibold', tone === 'do' ? 'text-emerald-700 dark:text-emerald-300' : 'text-rose-700 dark:text-rose-300')}>
          <span className={cn('grid size-4 place-items-center rounded-full text-[10px] text-white', tone === 'do' ? 'bg-emerald-500' : 'bg-rose-500')} aria-hidden>{tone === 'do' ? '✓' : '✕'}</span>
          {title}
        </div>
        <ul className="space-y-1.5 text-[13px] leading-relaxed text-content-muted">
          {list.map((g) => <li key={g}><InlineCode text={g} /></li>)}
        </ul>
      </div>
    ) : null
  return (
    <section id="cc-guidance" className="scroll-mt-4 space-y-3">
      <h3 className="text-[13px] font-semibold text-content">Usage guidance</h3>
      <div className={cn('grid gap-3', dos.length && dont.length ? 'md:grid-cols-2' : '')}>
        {col('Do', dos, 'do')}
        {col('Don’t', dont, 'dont')}
      </div>
    </section>
  )
}

function PropsTable({ entry }: { entry: CatalogEntry }) {
  const [q, setQ] = useState('')
  const n = q.trim().toLowerCase()
  const rows = entry.props.filter((p) => !n || `${p.name} ${p.type} ${p.description}`.toLowerCase().includes(n))
  return (
    <section id="cc-props" className="scroll-mt-4 space-y-3">
      <div className="flex items-center gap-2">
        <h3 className="flex-1 text-[13px] font-semibold text-content">Props</h3>
        {entry.props.length > 6 ? <div className="w-56"><SearchInput value={q} onChange={setQ} placeholder="Filter props" shortcut={false} /></div> : null}
      </div>
      <div className="overflow-x-auto rounded-xl border border-edge-default bg-surface-raised shadow-xs">
        <table className="w-full min-w-155 text-sm">
          <thead>
            <tr className="border-b border-edge-default bg-surface-sunken/60 text-left text-[10.5px] font-semibold uppercase tracking-wider text-content-subtle">
              <th className="px-4 py-2.5">Prop</th>
              <th className="px-4 py-2.5">Type</th>
              <th className="px-4 py-2.5">Default</th>
              <th className="px-4 py-2.5">Description</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-edge-subtle">
            {rows.map((p) => (
              <tr key={p.name}>
                <td className="whitespace-nowrap px-4 py-2.5 align-top font-mono text-xs font-medium text-content">{p.name}</td>
                <td className="px-4 py-2.5 align-top font-mono text-[11px] text-violet-700 dark:text-violet-300">{p.type}</td>
                <td className="whitespace-nowrap px-4 py-2.5 align-top font-mono text-[11px] text-content-muted">{p.default ?? '—'}</td>
                <td className="px-4 py-2.5 align-top text-xs leading-relaxed text-content-muted"><InlineCode text={p.description} /></td>
              </tr>
            ))}
            {rows.length === 0 ? <tr><td colSpan={4} className="px-4 py-3 text-xs text-content-subtle">No props match.</td></tr> : null}
          </tbody>
        </table>
      </div>
    </section>
  )
}

type Viewport = 'full' | 'tablet' | 'mobile'
const VIEWPORT_W: Record<Viewport, string | undefined> = { full: undefined, tablet: '768px', mobile: '375px' }

function Playground({ entry, mode, onCopy }: { entry: CatalogEntry; mode: Mode; onCopy(code: string): void }) {
  const controls = entry.controls!
  const initial = () => Object.fromEntries(controls.map((c) => [c.key, c.default])) as Values
  const [values, setValues] = useState<Values>(initial)
  const [viewport, setViewport] = useState<Viewport>('full')
  const [grid, setGrid] = useState(true)
  const set = (k: string, v: string | boolean | number) => setValues((cur) => ({ ...cur, [k]: v }))
  const code = entry.code!(values)
  const changed = controls.some((c) => values[c.key] !== c.default)
  return (
    <section id="cc-playground" className="scroll-mt-4 space-y-3">
      <h3 className="text-[13px] font-semibold text-content">Playground</h3>
      <div className="overflow-hidden rounded-xl border border-edge-default bg-surface-raised shadow-xs">
        <div className="flex flex-wrap items-center gap-2 border-b border-edge-subtle px-3 py-2">
          <Segmented<Viewport>
            ariaLabel="Preview width"
            size="xs"
            value={viewport}
            onChange={setViewport}
            options={[{ value: 'full', label: 'Full' }, { value: 'tablet', label: 'Tablet' }, { value: 'mobile', label: 'Mobile' }]}
          />
          <button type="button" onClick={() => setGrid((g) => !g)} aria-pressed={grid} className={cn('rounded-md px-2 py-1 text-[11.5px] font-medium transition', grid ? 'bg-surface-sunken text-content' : 'text-content-muted hover:text-content')}>
            Dot grid
          </button>
          <button type="button" disabled={!changed} onClick={() => setValues(initial())} className="ml-auto rounded-md px-2 py-1 text-[11.5px] font-medium text-content-muted transition hover:bg-surface-sunken hover:text-content disabled:opacity-40 disabled:hover:bg-transparent">
            Reset
          </button>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-[minmax(0,1fr)_248px]">
          <div className="flex min-w-0 bg-surface-sunken/40">
            <div className="mx-auto flex w-full transition-[max-width] duration-200" style={{ maxWidth: VIEWPORT_W[viewport] }}>
              <PreviewFrame mode={mode} grid={grid} className={cn('min-h-52 flex-1', viewport !== 'full' && 'border-x border-edge-subtle')}>{entry.render!(values)}</PreviewFrame>
            </div>
          </div>
          <div className="space-y-3 border-t border-edge-subtle p-4 md:border-l md:border-t-0">
            {controls.map((c) => <ControlInput key={c.key} c={c} value={values[c.key]} onChange={(v) => set(c.key, v)} />)}
          </div>
        </div>
        <CodeBlock code={code} className="rounded-none border-0 border-t border-edge-default" maxHeight={220} actions={<CopyChip onClick={() => onCopy(code)} />} />
      </div>
    </section>
  )
}

function ControlInput({ c, value, onChange }: { c: Control; value: string | boolean | number; onChange(v: string | boolean | number): void }) {
  const label = <span className="mb-1 block text-[10.5px] font-semibold uppercase tracking-wider text-content-subtle">{c.label}</span>
  switch (c.type) {
    case 'select':
      return c.options.length <= 4 ? (
        <div>
          {label}
          <div className="flex flex-wrap gap-1">
            {c.options.map((o) => (
              <button key={o} type="button" onClick={() => onChange(o)} aria-pressed={value === o}
                className={cn('rounded-md border px-2 py-1 text-[11.5px] transition', value === o ? 'border-transparent bg-brand-50 font-medium text-brand-700 dark:bg-brand-500/15 dark:text-brand-200' : 'border-edge-default text-content-muted hover:text-content')}>
                {o}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <label className="block">
          {label}
          <Select value={String(value)} onChange={(e) => onChange(e.target.value)} className="h-8 py-1 text-xs" options={c.options.map((o) => ({ value: o, label: o }))} />
        </label>
      )
    case 'boolean':
      return <Checkbox label={c.label} checked={!!value} onChange={(e) => onChange(e.target.checked)} />
    case 'number':
      return (
        <label className="block">
          {label}
          <div className="flex items-center gap-2">
            <input type="range" min={c.min ?? 0} max={c.max ?? 100} value={Number(value)} onChange={(e) => onChange(Number(e.target.value))} className="flex-1 accent-brand-600" />
            <span className="w-8 text-right text-xs tabular-nums text-content-muted">{String(value)}</span>
          </div>
        </label>
      )
    default:
      return (
        <label className="block">
          {label}
          <Input value={String(value)} onChange={(e) => onChange(e.target.value)} className="h-8 py-1 text-xs" />
        </label>
      )
  }
}

function ExampleBlock({ ex, mode, onCopy }: { ex: Example; mode: Mode; onCopy(code: string): void }) {
  const [showCode, setShowCode] = useState(false)
  return (
    <div className="overflow-hidden rounded-xl border border-edge-default bg-surface-raised shadow-xs">
      <div className="flex items-center gap-2 border-b border-edge-subtle px-4 py-2.5">
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium text-content">{ex.title}</div>
          {ex.description ? <div className="text-xs text-content-muted"><InlineCode text={ex.description} /></div> : null}
        </div>
        <button type="button" onClick={() => setShowCode((s) => !s)} aria-expanded={showCode} className="rounded-md px-2 py-1 text-xs font-medium text-content-muted hover:bg-surface-sunken hover:text-content">
          {showCode ? 'Hide code' : 'Show code'}
        </button>
        <CopyChip onClick={() => onCopy(ex.code)} subtle />
      </div>
      <PreviewFrame mode={mode}>{ex.render()}</PreviewFrame>
      {showCode ? <CodeBlock code={ex.code} className="rounded-none border-0 border-t border-edge-default" maxHeight={320} /> : null}
    </div>
  )
}

function CopyChip({ onClick, subtle }: { onClick(): void; subtle?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label="Copy code"
      title="Copy code"
      className={cn(
        'inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium',
        subtle ? 'text-content-muted hover:bg-surface-sunken hover:text-content' : 'bg-white/10 text-code-fg hover:bg-white/20',
      )}
    >
      <IconCopy size={12} /> Copy
    </button>
  )
}

/* ───────────────────────────── theme-scoped preview ───────────────────────────── */

function appIsDark(): boolean {
  return typeof document !== 'undefined' && document.documentElement.classList.contains('dark')
}

/**
 * Light-mode values of every token the `.dark` block overrides, read from the
 * console's own stylesheet — so a "light" preview inside a dark console
 * re-scopes those variables back. (A dark preview inside a light console just
 * adds the `dark` class, which re-scopes the tokens on its own.)
 */
function useLightVars(active: boolean): CSSProperties | undefined {
  const [vars, setVars] = useState<Record<string, string> | null>(null)
  useEffect(() => {
    if (!active || vars || typeof document === 'undefined') return
    const darkProps = new Set<string>()
    const light: Record<string, string> = {}
    const walk = (rules: CSSRuleList) => {
      for (const r of Array.from(rules)) {
        if (r instanceof CSSStyleRule) {
          const sel = r.selectorText.trim()
          if (sel === '.dark') {
            for (const p of Array.from(r.style)) if (p.startsWith('--')) darkProps.add(p)
          } else if (/^(:root|:host)(\s*,\s*(:root|:host))*$/.test(sel)) {
            for (const p of Array.from(r.style)) if (p.startsWith('--')) light[p] = r.style.getPropertyValue(p).trim()
          }
        } else if ('cssRules' in r && (r as CSSGroupingRule).cssRules) {
          walk((r as CSSGroupingRule).cssRules)
        }
      }
    }
    for (const sheet of Array.from(document.styleSheets)) {
      try {
        walk(sheet.cssRules)
      } catch { /* cross-origin sheet */ }
    }
    const out: Record<string, string> = {}
    for (const p of darkProps) if (light[p]) out[p] = light[p]
    setVars(out)
  }, [active, vars])
  if (!active || !vars) return undefined
  return { ...(vars as CSSProperties), colorScheme: 'light' }
}

function PreviewFrame({ mode, children, className, grid = true, compact }: { mode: Mode; children: ReactNode; className?: string; grid?: boolean; compact?: boolean }) {
  const [dark, setDark] = useState(appIsDark)
  useEffect(() => {
    if (typeof MutationObserver === 'undefined') return
    const obs = new MutationObserver(() => setDark(appIsDark()))
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
    return () => obs.disconnect()
  }, [])
  const lightVars = useLightVars(mode === 'light' && dark)
  return (
    <div className={cn(mode === 'dark' && 'dark', 'flex flex-col bg-surface-app text-content', className)} style={lightVars}>
      <div
        className={cn(
          'flex flex-1 flex-wrap items-center justify-center gap-3',
          compact ? 'min-h-0 overflow-hidden p-3' : 'min-h-32 p-6',
          grid && 'bg-[radial-gradient(var(--color-edge-default)_1px,transparent_1px)] bg-size-[16px_16px]',
        )}
      >
        {children}
      </div>
    </div>
  )
}
