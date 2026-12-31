import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { Link } from '@tanstack/react-router'
import {
  RouteLink,
  Button,
  Card,
  CardBody,
  CONSOLE_PERMISSIONS,
  CardHeader,
  Field as FormField,
  Input,
  Modal,
  Select,
  Spinner,
  StatusBadge,
  Textarea,
  useAccessReview,
  useGiteaOrg,
  useTeamScope,
  useToolPublicUrl,
  segmentClass,
  segmentedTrackClass,
  useToast,
} from '@adhar/shell-ui'
import { cn } from '@adhar/utils'
import { useRegisterEntity, useCatalog, type Entity } from '~/data/catalog.ts'
import {
  buildCustomTemplate,
  entityFromTemplate,
  getGiteaStatus,
  getTemplate,
  getTemplates,
  IMPORT_ERROR_TEXT,
  importTemplateFromUrl,
  isUserTemplate,
  LANGUAGE_LABEL,
  loadGiteaTemplates,
  registerTemplate,
  removeUserTemplate,
  subscribeUserTemplates,
  type CatalogTemplate,
  type GiteaTemplateStatus,
  type TemplateField,
  type TemplateFamily,
  type TemplateLanguage,
} from '~/data/catalog-templates.ts'

/**
 * Create New — clean two-pane explorer.
 *
 *   ┌─ Header (title + back link) ────────────────────────────────────────┐
 *   │ ┌────────────────────────┐ ┌──────────────────────────────────────┐ │
 *   │ │ Left pane              │ │ Right detail                          │ │
 *   │ │  search + family chips │ │  hero (glyph + title + badges + desc) │ │
 *   │ │  recents (if any)      │ │  stats row                            │ │
 *   │ │  grouped template list │ │  what you'll get (bullet list)        │ │
 *   │ │                        │ │  CTA                                  │ │
 *   │ └────────────────────────┘ └──────────────────────────────────────┘ │
 *   └──────────────────────────────────────────────────────────────────────┘
 */

const FAMILY_LABEL: Record<string, string> = {
  service: 'Backend services',
  function: 'Functions (serverless)',
  batch: 'Batch jobs',
  website: 'Frontends & websites',
  library: 'Shared libraries',
  api: 'API contracts',
  mobile: 'Mobile apps',
  data: 'Data & ML',
  docs: 'Documentation',
  infra: 'Infrastructure',
}

const FAMILY_ORDER = [
  'service',
  'function',
  'batch',
  'website',
  'library',
  'api',
  'mobile',
  'data',
  'docs',
  'infra',
] as const

/**
 * `initialFamily` pre-filters the list (`/catalog?section=create&family=function`
 * — Develop → Functions' "New function"). An unknown family falls back to all,
 * so a stale link never opens on an empty list. `initialQuery` seeds the text
 * filter the same way (`&q=temporal` — Develop's "New worker").
 */
export function CatalogTemplates({ onCreated, initialFamily, initialQuery }: { onCreated(): void; initialFamily?: string; initialQuery?: string }) {
  // Reactive snapshot — re-renders when the user registers a new template
  // via the modal (or removes one).
  const templates = useSyncExternalStore(
    subscribeUserTemplates,
    getTemplates,
    getTemplates,
  )
  // Gitea-hosted templates load lazily from the BFF and fold into the store.
  const gitea = useSyncExternalStore(subscribeUserTemplates, getGiteaStatus, getGiteaStatus)
  useEffect(() => {
    loadGiteaTemplates()
  }, [])
  const [familyFilter, setFamilyFilter] = useState<string>(() =>
    initialFamily && (FAMILY_ORDER as readonly string[]).includes(initialFamily) ? initialFamily : 'all'
  )
  const [langFilter, setLangFilter] = useState<TemplateLanguage | 'all'>('all')
  const [text, setText] = useState<string>(() => initialQuery ?? '')
  const [activeId, setActiveId] = useState<string | null>(null)
  const [wizardFor, setWizardFor] = useState<CatalogTemplate | null>(null)
  const [registerOpen, setRegisterOpen] = useState(false)

  const filtered = useMemo(() => {
    const lower = text.trim().toLowerCase()
    return templates.filter((t) => {
      if (familyFilter !== 'all' && t.family !== familyFilter) return false
      if (langFilter !== 'all' && t.language !== langFilter) return false
      if (!lower) return true
      return (
        t.title.toLowerCase().includes(lower) ||
        t.description.toLowerCase().includes(lower) ||
        t.tags.some((g) => g.toLowerCase().includes(lower)) ||
        LANGUAGE_LABEL[t.language].toLowerCase().includes(lower)
      )
    })
  }, [templates, familyFilter, langFilter, text])

  // Default selection: pick the first template in the filtered list, but
  // only auto-update when the current selection isn't visible.
  const selected: CatalogTemplate = useMemo(() => {
    if (activeId) {
      const found = filtered.find((t) => t.id === activeId)
      if (found) return found
    }
    return filtered[0] ?? templates[0]
  }, [activeId, filtered, templates])

  const familyCounts = useMemo(() => {
    const out: Record<string, number> = {}
    for (const t of templates) out[t.family] = (out[t.family] ?? 0) + 1
    return out
  }, [templates])

  const languages = useMemo(() => {
    const out = new Map<TemplateLanguage, number>()
    for (const t of templates) out.set(t.language, (out.get(t.language) ?? 0) + 1)
    return Array.from(out.entries())
      .map(([id, count]) => ({ id, count }))
      .sort((a, b) => b.count - a.count)
  }, [templates])

  const filterCount = (familyFilter !== 'all' ? 1 : 0) + (langFilter !== 'all' ? 1 : 0)

  const grouped = useMemo(() => {
    return FAMILY_ORDER
      .map((id) => ({
        id,
        label: FAMILY_LABEL[id] ?? id,
        items: filtered.filter((t) => t.family === id),
      }))
      .filter((g) => g.items.length > 0)
  }, [filtered])

  const recentIds = useRecentTemplates()
  const recents = recentIds.map(getTemplate).filter((t): t is CatalogTemplate => Boolean(t))
  // Scaffolding is `POST /api/scaffold`, gated on `create applications.console.adhar.io`.
  // Without it the templates stay browsable; every launch point is hidden.
  const createAccess = useAccessReview(CONSOLE_PERMISSIONS.applicationsCreate)
  const canCreate = createAccess.allowed

  const launch = (t: CatalogTemplate) => {
    pushRecent(t.id)
    setWizardFor(t)
  }

  // Honest states when there are no templates at all — no built-in seed fallback.
  // While Gitea is still resolving (initial mount or in-flight) show a skeleton;
  // once it has loaded with nothing, show a clear empty state that points at the
  // Gitea templates repo rather than pretending starters exist.
  const noTemplates = templates.length === 0
  if (noTemplates) {
    return (
      <div className="space-y-6">
        <Header onRegister={() => setRegisterOpen(true)} />
        {gitea.loading || !gitea.loaded ? (
          <TemplatesLoading gitea={gitea} onRetry={() => loadGiteaTemplates(true)} />
        ) : (
          <TemplatesEmpty gitea={gitea} onRetry={() => loadGiteaTemplates(true)} onRegister={() => setRegisterOpen(true)} />
        )}
        <RegisterTemplateModal
          open={registerOpen}
          onClose={() => setRegisterOpen(false)}
          onRegistered={(t) => {
            setRegisterOpen(false)
            setActiveId(t.id)
          }}
        />
      </div>
    )
  }

  return (
    <div className="space-y-6">
      <Header onRegister={() => setRegisterOpen(true)} />

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[22rem_1fr]">
        <TemplateList
          grouped={grouped}
          totalShown={filtered.length}
          totalAll={templates.length}
          activeId={selected?.id}
          onPick={(t) => setActiveId(t.id)}
          familyFilter={familyFilter}
          onFamily={setFamilyFilter}
          familyCounts={familyCounts}
          langFilter={langFilter}
          onLang={setLangFilter}
          languages={languages}
          filterCount={filterCount}
          recents={canCreate ? recents : []}
          onLaunchRecent={launch}
          text={text}
          onText={setText}
          gitea={gitea}
          onClearFilters={() => {
            setText('')
            setFamilyFilter('all')
            setLangFilter('all')
          }}
        />
        {selected ? (
          <TemplateDetail
            template={selected}
            onUse={canCreate ? () => launch(selected) : undefined}
            useDenied={!createAccess.loading && !canCreate}
            onRemove={
              isUserTemplate(selected.id)
                ? () => {
                    removeUserTemplate(selected.id)
                    setActiveId(null)
                  }
                : undefined
            }
          />
        ) : (
          <NoSelection />
        )}
      </div>

      {wizardFor && canCreate ? (
        <ScaffoldWizard
          template={wizardFor}
          onClose={() => setWizardFor(null)}
          onComplete={() => {
            setWizardFor(null)
            onCreated()
          }}
        />
      ) : null}

      <RegisterTemplateModal
        open={registerOpen}
        onClose={() => setRegisterOpen(false)}
        onRegistered={(t) => {
          setRegisterOpen(false)
          setActiveId(t.id)
        }}
      />
    </div>
  )
}

/* ─────────── header ─────────── */

function Header({ onRegister }: { onRegister(): void }) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-4">
      <div className="min-w-0">
        <div className="text-[11px] font-semibold uppercase tracking-[0.14em] text-content-subtle">
          Adhar Platform
        </div>
        <h1 className="mt-1 text-[28px] font-semibold tracking-tight text-content">
          Create New
        </h1>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Link
          to="/catalog"
          className="inline-flex h-9 items-center gap-1.5 rounded-md border border-edge-default bg-surface-raised px-3 text-[12px] font-medium text-content-muted shadow-sm transition-colors hover:border-edge-strong hover:bg-surface-sunken hover:text-content"
        >
          ← Back to Catalog
        </Link>
        <Button variant="primary" onClick={onRegister} leading={<IconUpload />}>
          Register template
        </Button>
      </div>
    </header>
  )
}

/* ─────────── template list (left pane) ─────────── */

/** Where the templates are read from — `org/repo`, before the BFF has answered too. */
function useTemplatesSource(gitea: GiteaTemplateStatus): string {
  const org = useGiteaOrg()
  return gitea.source ?? `${org}/adhar-templates`
}

/** Seconds since `since`, ticking while `active`. */
function useElapsed(since: number | undefined, active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const t = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(t)
  }, [active, since])
  return since ? Math.max(0, Math.floor((now - since) / 1000)) : 0
}

/** Indeterminate brand sweep along the bottom edge of its (relative) container. */
function SweepBar() {
  return (
    <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 overflow-hidden">
      <div className="nav-progress-sweep h-full w-full bg-linear-to-r from-brand-500 via-accent-500 to-brand-500" />
    </div>
  )
}

/** Thin provenance row under the search bar: where the templates came from. */
function GiteaStatusRow({ gitea }: { gitea: GiteaTemplateStatus }) {
  const source = useTemplatesSource(gitea)
  let label: ReactNode = null
  if (gitea.loading) {
    label = (
      <>
        <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-brand-500" />
        Reading templates from <span className="font-mono">{source}</span>…
      </>
    )
  } else if (gitea.error) {
    label = (
      <>
        <span className="inline-block h-1.5 w-1.5 rounded-full bg-rose-500" />
        Couldn't read <span className="font-mono">{source}</span> in Gitea — showing your registered templates.
        <button type="button" onClick={() => void loadGiteaTemplates(true)} className="ml-auto font-medium text-brand-700 hover:underline dark:text-brand-300">
          Retry
        </button>
      </>
    )
  } else if (gitea.configured && gitea.count > 0) {
    label = (
      <>
        <span className="inline-block h-1.5 w-1.5 rounded-full bg-emerald-500" />
        {gitea.count} template{gitea.count === 1 ? '' : 's'} from <span className="font-mono">{source}</span>
      </>
    )
  } else if (gitea.loaded && gitea.configured && gitea.count === 0) {
    label = <>No templates in <span className="font-mono">{source}</span> yet.</>
  } else if (gitea.loaded && !gitea.configured) {
    label = <>Gitea not connected — showing your registered templates only.</>
  }
  if (!label) return null
  return (
    <div className="relative flex items-center gap-1.5 border-b border-edge-subtle px-3 py-1.5 text-[11px] text-content-subtle">
      {label}
      {gitea.loading ? <SweepBar /> : null}
    </div>
  )
}

function TemplateList({
  grouped,
  totalShown,
  totalAll,
  activeId,
  onPick,
  familyFilter,
  onFamily,
  familyCounts,
  langFilter,
  onLang,
  languages,
  filterCount,
  recents,
  onLaunchRecent,
  text,
  onText,
  gitea,
  onClearFilters,
}: {
  grouped: Array<{ id: string; label: string; items: CatalogTemplate[] }>
  totalShown: number
  totalAll: number
  activeId?: string
  onPick(t: CatalogTemplate): void
  familyFilter: string
  onFamily(v: string): void
  familyCounts: Record<string, number>
  langFilter: TemplateLanguage | 'all'
  onLang(v: TemplateLanguage | 'all'): void
  languages: Array<{ id: TemplateLanguage; count: number }>
  filterCount: number
  recents: CatalogTemplate[]
  onLaunchRecent(t: CatalogTemplate): void
  text: string
  onText(v: string): void
  gitea: GiteaTemplateStatus
  onClearFilters(): void
}) {
  const hasFilters = filterCount > 0 || text.length > 0
  return (
    <aside className="flex max-h-[calc(100vh-9rem)] flex-col overflow-hidden rounded-xl border border-edge-default bg-surface-raised shadow-sm">
      <div className="flex items-center gap-2 border-b border-edge-subtle p-3">
        <div className="relative h-9 flex-1">
          <input
            value={text}
            onChange={(e) => onText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && text) {
                e.stopPropagation()
                onText('')
              }
            }}
            placeholder="Search templates…"
            aria-label="Search templates"
            className="h-full w-full rounded-lg border border-edge-default bg-surface-raised pl-9 pr-9 text-sm text-content placeholder:text-content-subtle transition-shadow focus:border-brand-400 focus:outline-none focus:ring-2 focus:ring-brand-500/20"
          />
          <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-content-subtle">
            <IconSearch />
          </span>
          {text ? (
            <button
              type="button"
              onClick={() => onText('')}
              className="absolute right-2 top-1/2 -translate-y-1/2 inline-flex h-5 w-5 items-center justify-center rounded-full text-content-subtle transition-colors hover:bg-surface-sunken hover:text-content"
              aria-label="Clear search"
              title="Clear (Esc)"
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M18 6 6 18" />
                <path d="m6 6 12 12" />
              </svg>
            </button>
          ) : null}
        </div>
        <FilterButton
          familyFilter={familyFilter}
          onFamily={onFamily}
          familyCounts={familyCounts}
          langFilter={langFilter}
          onLang={onLang}
          languages={languages}
          filterCount={filterCount}
        />
      </div>

      <GiteaStatusRow gitea={gitea} />

      <div className="flex-1 overflow-y-auto">
        {recents.length > 0 && !hasFilters ? (
          <div className="border-b border-edge-subtle px-3 pb-3 pt-3">
            <div className="mb-2 text-[10px] font-semibold uppercase tracking-[0.08em] text-content-subtle">
              Recently used
            </div>
            <div className="flex flex-wrap gap-1.5">
              {recents.slice(0, 4).map((t) => (
                <RecentChip key={t.id} template={t} onPick={() => onLaunchRecent(t)} />
              ))}
            </div>
          </div>
        ) : null}

        {grouped.length === 0 ? (
          <div className="space-y-2 p-8 text-center">
            <div className="text-[13px] font-medium text-content">No templates match.</div>
            <button
              type="button"
              onClick={onClearFilters}
              className="text-[11px] text-brand-700 dark:text-brand-300 underline-offset-2 hover:underline"
            >
              Clear filters
            </button>
          </div>
        ) : (
          <ol className="divide-y divide-edge-subtle">
            {grouped.map((g) => (
              <li key={g.id}>
                <div className="px-3 pt-3 pb-1.5 text-[10px] font-semibold uppercase tracking-[0.1em] text-content-subtle">
                  {g.label}
                </div>
                <ul>
                  {g.items.map((t) => (
                    <li key={t.id}>
                      <TemplateRow
                        template={t}
                        active={t.id === activeId}
                        onClick={() => onPick(t)}
                      />
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ol>
        )}
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-edge-subtle bg-surface-sunken/40 px-3 py-2 text-[11px] text-content-subtle">
        <span className="font-mono tabular-nums">
          <span className="text-content">{totalShown}</span> / {totalAll} shown
        </span>
        <span>Pick a template to preview</span>
      </div>
    </aside>
  )
}

function TemplateRow({
  template,
  active,
  onClick,
}: {
  template: CatalogTemplate
  active: boolean
  onClick(): void
}) {
  const tone = TONES[template.tone]
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        'group relative flex w-full items-center gap-3 px-3 py-2 text-left transition',
        active
          ? 'bg-brand-50/60 dark:bg-brand-500/10'
          : 'hover:bg-surface-sunken/60',
      )}
    >
      {active ? (
        <span
          aria-hidden
          className="absolute inset-y-1 left-0 w-0.5 rounded-full bg-brand-500"
        />
      ) : null}
      <span
        className={cn(
          'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-linear-to-br text-white',
          tone.glyph,
        )}
      >
        <span className="text-[10px] font-bold tracking-wider">{template.glyph}</span>
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span
            className={cn(
              'truncate text-[13px] font-semibold leading-tight',
              active ? 'text-brand-800 dark:text-brand-300' : 'text-content',
            )}
          >
            {template.title}
          </span>
          {template.isNew ? (
            <span className="rounded-full bg-emerald-100 dark:bg-emerald-500/15 px-1.5 py-0.5 text-[8px] font-bold uppercase tracking-wider text-emerald-800 dark:text-emerald-300">
              new
            </span>
          ) : null}
          {isUserTemplate(template.id) ? (
            <span className="rounded-full bg-violet-100 dark:bg-violet-500/15 px-1.5 py-0.5 text-[8px] font-bold uppercase tracking-wider text-violet-800 dark:text-violet-300">
              custom
            </span>
          ) : null}
        </div>
        <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-content-subtle">
          <LangDot lang={template.language} />
          <span>{LANGUAGE_LABEL[template.language]}</span>
          <span>·</span>
          <span>~{template.estimateMinutes ?? '—'} min</span>
        </div>
      </div>
    </button>
  )
}

function FilterButton({
  familyFilter,
  onFamily,
  familyCounts,
  langFilter,
  onLang,
  languages,
  filterCount,
}: {
  familyFilter: string
  onFamily(v: string): void
  familyCounts: Record<string, number>
  langFilter: TemplateLanguage | 'all'
  onLang(v: TemplateLanguage | 'all'): void
  languages: Array<{ id: TemplateLanguage; count: number }>
  filterCount: number
}) {
  const [open, setOpen] = useState(false)
  const anchorRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onClickAway = (e: MouseEvent) => {
      const a = anchorRef.current
      if (a && !a.contains(e.target as Node)) setOpen(false)
    }
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    globalThis.addEventListener('mousedown', onClickAway)
    globalThis.addEventListener('keydown', onEsc)
    return () => {
      globalThis.removeEventListener('mousedown', onClickAway)
      globalThis.removeEventListener('keydown', onEsc)
    }
  }, [open])

  const familyLabel = (id: string) =>
    id === 'all'
      ? 'all'
      : id === 'service'
        ? 'backend'
        : id === 'website'
          ? 'frontend'
          : id

  const families = (['all', ...FAMILY_ORDER] as const).filter(
    (id) => id === 'all' || (familyCounts[id] ?? 0) > 0,
  )
  const totalFamily = Object.values(familyCounts).reduce((a, b) => a + b, 0)
  const totalLang = languages.reduce((a, l) => a + l.count, 0)
  const clearAll = () => {
    onFamily('all')
    onLang('all')
  }

  return (
    <div className="relative" ref={anchorRef}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="dialog"
        className={cn(
          'inline-flex h-9 items-center gap-1.5 rounded-lg border px-3 text-[12px] font-medium transition',
          filterCount > 0
            ? 'border-content bg-content text-surface-raised shadow-sm'
            : 'border-edge-default bg-surface-raised text-content hover:border-content',
        )}
      >
        <IconFilter />
        <span className="hidden sm:inline">Filter</span>
        {filterCount > 0 ? (
          <span className="rounded-full bg-surface-raised/20 px-1.5 py-0.5 text-[10px] font-bold tabular-nums">
            {filterCount}
          </span>
        ) : null}
        <span className="text-[10px] opacity-70">▾</span>
      </button>
      {open ? (
        <div
          role="dialog"
          aria-label="Filters"
          className="pop-in absolute right-0 top-full z-30 mt-2 w-80 overflow-hidden rounded-xl border border-edge-default bg-surface-raised shadow-lg"
        >
          <div className="flex items-center justify-between border-b border-edge-subtle bg-surface-sunken/40 px-4 py-2.5">
            <div className="flex items-center gap-2 text-[12px]">
              <IconFilter />
              <span className="font-semibold text-content">Filters</span>
              {filterCount > 0 ? (
                <button
                  type="button"
                  onClick={clearAll}
                  className="ml-1 text-[11px] text-content-subtle underline-offset-2 hover:text-content hover:underline"
                >
                  Clear all
                </button>
              ) : null}
            </div>
            <button
              type="button"
              onClick={() => setOpen(false)}
              aria-label="Close"
              className="flex h-6 w-6 items-center justify-center rounded-md text-content-subtle hover:bg-surface-sunken hover:text-content"
            >
              ×
            </button>
          </div>

          <div className="space-y-3 px-4 py-3">
            <div>
              <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-content-subtle">
                Family
              </div>
              <div className="flex flex-wrap gap-1">
                {families.map((id) => {
                  const c = id === 'all' ? totalFamily : familyCounts[id] ?? 0
                  const active = familyFilter === id
                  return (
                    <PopoverChip
                      key={id}
                      active={active}
                      onClick={() => onFamily(id)}
                      label={familyLabel(id)}
                      count={c}
                    />
                  )
                })}
              </div>
            </div>

            <div>
              <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-content-subtle">
                Language
              </div>
              <div className="flex flex-wrap gap-1">
                <PopoverChip
                  active={langFilter === 'all'}
                  onClick={() => onLang('all')}
                  label="any"
                  count={totalLang}
                />
                {languages.map((l) => (
                  <PopoverChip
                    key={l.id}
                    active={langFilter === l.id}
                    onClick={() => onLang(l.id)}
                    icon={<LangDot lang={l.id} />}
                    label={LANGUAGE_LABEL[l.id]}
                    count={l.count}
                  />
                ))}
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}

function PopoverChip({
  active,
  onClick,
  icon,
  label,
  count,
}: {
  active: boolean
  onClick(): void
  icon?: React.ReactNode
  label: string
  count: number
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium transition',
        active
          ? 'bg-content text-surface-raised shadow-sm'
          : 'bg-surface-sunken text-content-muted hover:bg-surface-sunken/80 hover:text-content',
      )}
    >
      {icon}
      <span className="capitalize">{label}</span>
      <span
        className={cn(
          'rounded-full px-1 text-[9px] tabular-nums',
          active ? 'bg-surface-raised/20 text-surface-raised' : 'bg-surface-raised text-content-subtle',
        )}
      >
        {count}
      </span>
    </button>
  )
}

function RecentChip({
  template,
  onPick,
}: {
  template: CatalogTemplate
  onPick(): void
}) {
  return (
    <button
      type="button"
      onClick={onPick}
      className="group inline-flex items-center gap-1.5 rounded-full border border-edge-default bg-surface-raised py-0.5 pl-0.5 pr-2.5 text-left text-[11px] shadow-sm transition-colors duration-200 hover:bg-surface-hover/50"
    >
      <span
        className={cn(
          'inline-flex h-5 w-5 items-center justify-center rounded-full bg-linear-to-br text-white',
          TONES[template.tone].glyph,
        )}
      >
        <span className="text-[8px] font-bold tracking-wider">{template.glyph}</span>
      </span>
      <span className="truncate font-medium text-content">{template.title}</span>
    </button>
  )
}

/* ─────────── template detail (right pane) ─────────── */

function TemplateDetail({
  template,
  onUse,
  useDenied,
  onRemove,
}: {
  template: CatalogTemplate
  /** Absent when the user may not create applications — the button is hidden. */
  onUse?(): void
  /** The answer is a definite no — say why there is no button (never while loading). */
  useDenied?: boolean
  onRemove?(): void
}) {
  const tone = TONES[template.tone]
  const custom = isUserTemplate(template.id)
  const produces = `${template.produces.kind.toLowerCase()}:${String(template.produces.type)}`
  return (
    <article className="flex h-full flex-col overflow-hidden rounded-xl border border-edge-default bg-surface-raised shadow-sm">
      {/* One fixed row: glyph, name, actions. The title truncates, so "Use
          this template" sits in the same top-right spot whichever template is
          open. Only where the pane is too narrow to keep a readable title do
          the actions drop to a row of their own, still right-aligned. */}
      <header className="flex flex-wrap items-center gap-x-4 gap-y-3 border-b border-edge-subtle px-6 py-5 sm:px-7">
        <span
          className={cn(
            'inline-flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-linear-to-br',
            tone.glyph,
          )}
        >
          <span className="text-[12px] font-bold tracking-wider">{template.glyph}</span>
        </span>
        <div className="min-w-[9rem] flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="truncate text-[20px] font-semibold tracking-tight text-content" title={template.title}>
              {template.title}
            </h2>
            <span className="hidden shrink-0 items-center gap-1 sm:inline-flex">
              <Badges template={template} />
              {custom ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-violet-50 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-violet-800 dark:bg-violet-500/10 dark:text-violet-300">
                  Custom
                </span>
              ) : null}
            </span>
          </div>
          <div className="mt-0.5 truncate font-mono text-[11px] text-content-subtle" title={`produces ${produces}`}>
            produces {produces}
          </div>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-2">
          {onRemove ? (
            <Button variant="secondary" onClick={onRemove} leading={<IconTrash />} title="Remove this custom template">
              <span className="hidden md:inline">Remove</span>
            </Button>
          ) : null}
          {onUse ? (
            <Button variant="primary" onClick={onUse} leading={<IconWand />}>
              Use this template
            </Button>
          ) : useDenied ? (
            <span className="max-w-[14rem] text-right text-[11px] leading-snug text-content-subtle">
              Creating applications needs access — ask a platform admin.
            </span>
          ) : null}
        </div>
      </header>

      <div className="flex-1 space-y-6 overflow-y-auto px-6 py-6 sm:px-7">
        <section>
          <p className="max-w-3xl text-[14px] leading-relaxed text-content-muted">{template.description}</p>
          {template.family === 'function' || template.family === 'batch' ? (
            <p className="mt-2 text-[12px] text-content-subtle">
              {template.family === 'function'
                ? 'Runs as a serverless Function in every environment (scale-to-zero).'
                : 'Runs as a batch job in every environment (on a schedule, or on demand).'}
            </p>
          ) : null}
          {template.tags.length > 0 ? (
            <div className="mt-3 flex flex-wrap gap-1.5">
              {template.tags.map((t) => (
                <span key={t} className="rounded-md bg-surface-sunken px-2 py-0.5 text-[11px] font-medium text-content-muted">
                  {t}
                </span>
              ))}
            </div>
          ) : null}
        </section>

        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-5">
          <Stat icon={<LangDot lang={template.language} />} label="Language" value={LANGUAGE_LABEL[template.language]} />
          <Stat icon={<IconClock />} label="Time to scaffold" value={template.estimateMinutes ? `~${template.estimateMinutes} min` : '—'} />
          <Stat icon={<IconForm />} label="Wizard steps" value={String(template.steps.length)} />
          <Stat icon={<IconPlay />} label="Actions" value={String(template.actions.length)} />
          <Stat icon={<IconUsers />} label="Maintained by" value={template.owner} mono />
        </dl>

        <section>
          <h3 className="text-[13px] font-semibold text-content">What you'll get</h3>
          <p className="mt-0.5 text-[12px] text-content-subtle">
            {template.actions.length === 1 ? 'One step runs' : `${template.actions.length} steps run`} in order when you create from this template.
          </p>
          <ol className="mt-4">
            {template.actions.map((a, i) => (
              <li key={i} className="relative flex gap-3.5 pb-4 last:pb-0">
                {/* The line joining one step to the next. */}
                {i < template.actions.length - 1 ? (
                  <span aria-hidden className="absolute bottom-0 left-3 top-7 w-px bg-edge-subtle" />
                ) : null}
                <span className="relative inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-brand-50 text-[11px] font-semibold tabular-nums text-brand-700 dark:bg-brand-500/15 dark:text-brand-300">
                  {i + 1}
                </span>
                <div className="min-w-0 pt-0.5">
                  <div className="text-[13px] font-medium text-content">{a.title}</div>
                  {a.detail ? (
                    <div className="mt-0.5 truncate font-mono text-[11px] text-content-subtle" title={a.detail}>
                      {a.detail}
                    </div>
                  ) : null}
                </div>
              </li>
            ))}
          </ol>
        </section>
      </div>
    </article>
  )
}

function Stat({
  icon,
  label,
  value,
  mono,
}: {
  icon: React.ReactNode
  label: string
  value: string
  mono?: boolean
}) {
  return (
    <div className="min-w-0 rounded-lg bg-surface-canvas px-3 py-2.5">
      <dt className="flex items-center gap-1.5 text-[11px] text-content-subtle">
        {icon}
        <span className="truncate">{label}</span>
      </dt>
      <dd className={cn('mt-1 truncate text-[13px] font-semibold text-content', mono && 'font-mono text-[12px]')} title={value}>
        {value}
      </dd>
    </div>
  )
}

function Badges({ template }: { template: CatalogTemplate }) {
  if (!template.popular && !template.isNew) return null
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {template.popular ? (
        <span className="inline-flex items-center gap-0.5 rounded-full bg-amber-100 dark:bg-amber-500/15 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-amber-800 dark:text-amber-300">
          <IconStar /> popular
        </span>
      ) : null}
      {template.isNew ? (
        <span className="rounded-full bg-emerald-100 dark:bg-emerald-500/15 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-emerald-800 dark:text-emerald-300">
          new
        </span>
      ) : null}
    </span>
  )
}

function NoSelection() {
  return (
    <div className="flex items-center justify-center rounded-xl border border-dashed border-edge-default bg-surface-raised p-12 text-center text-sm text-content-muted shadow-sm">
      Pick a template from the left to preview it here.
    </div>
  )
}

/* ─────────── whole-page loading / empty states (no seed fallback) ─────────── */

/**
 * While the templates are read from Gitea: a status card that says exactly
 * what is happening (which repository, how long so far), over a skeleton of
 * the page it will become — the template list and the detail pane — so
 * nothing jumps when they land. Past 3 s it reassures; past 12 s it offers to
 * try again.
 */
function TemplatesLoading({ gitea, onRetry }: { gitea: GiteaTemplateStatus; onRetry(): void }) {
  const source = useTemplatesSource(gitea)
  const elapsed = useElapsed(gitea.startedAt, true)
  const slow = elapsed >= 3
  const stuck = elapsed >= 12
  return (
    <div className="space-y-4 motion-safe:animate-[adhar-fade-in_180ms_ease-out]">
      <div
        role="status"
        aria-live="polite"
        aria-busy="true"
        className="relative overflow-hidden rounded-xl border border-edge-default bg-surface-raised px-4 py-3.5 shadow-sm"
      >
        <div className="flex flex-wrap items-start gap-3 sm:flex-nowrap sm:items-center">
          <span className="relative inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-brand-50 text-brand-700 dark:bg-brand-500/10 dark:text-brand-300">
            <IconRepoBook />
            <span aria-hidden className="pulse-ring absolute inset-0 rounded-xl" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-semibold text-content">
              Reading templates from{' '}
              <span className="rounded bg-surface-sunken px-1 py-0.5 font-mono text-[12px] font-medium break-all">{source}</span>{' '}
              in Gitea…
            </div>
            <div className="mt-0.5 text-[12px] leading-relaxed text-content-muted">
              {stuck
                ? 'Still waiting on Gitea — it may be busy or restarting. You can keep waiting or try again.'
                : slow
                ? 'This is taking longer than usual. Each template.yaml is read and turned into a form — larger collections take a few seconds.'
                : 'Finding each template.yaml and its parameters.'}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2 max-sm:w-full max-sm:justify-between max-sm:pl-[52px]">
            {slow ? <span className="font-mono text-[11px] tabular-nums text-content-subtle">{elapsed}s</span> : null}
            {stuck ? (
              <Button size="sm" variant="secondary" onClick={onRetry}>
                Try again
              </Button>
            ) : null}
          </div>
        </div>
        <SweepBar />
      </div>

      <div aria-hidden className="grid grid-cols-1 gap-5 lg:grid-cols-[22rem_1fr]">
        <aside className="flex flex-col overflow-hidden rounded-xl border border-edge-default bg-surface-raised shadow-sm">
          <div className="flex items-center gap-2 border-b border-edge-subtle p-3">
            <span className="skeleton-shimmer block h-9 flex-1 rounded-lg" />
            <span className="skeleton-shimmer block h-9 w-9 rounded-lg" />
          </div>
          {[3, 2].map((n, g) => (
            <div key={g}>
              <div className="px-3 pt-3 pb-1.5">
                <span className="skeleton-shimmer block h-2 w-24 rounded" style={{ animationDelay: `${g * 120}ms` }} />
              </div>
              <ol>
                {Array.from({ length: n }, (_, i) => (
                  <li key={i} className="flex items-center gap-3 px-3 py-2">
                    <span className="skeleton-shimmer h-8 w-8 shrink-0 rounded-lg" style={{ animationDelay: `${(g * 3 + i) * 70}ms` }} />
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <span className="skeleton-shimmer block h-3 rounded" style={{ width: `${[68, 52, 60, 46, 58][(g * 3 + i) % 5]}%`, animationDelay: `${(g * 3 + i) * 70}ms` }} />
                      <span className="skeleton-shimmer block h-2 w-1/3 rounded" style={{ animationDelay: `${(g * 3 + i) * 70 + 35}ms` }} />
                    </div>
                  </li>
                ))}
              </ol>
            </div>
          ))}
          <div className="mt-auto border-t border-edge-subtle bg-surface-sunken/40 px-3 py-2">
            <span className="skeleton-shimmer block h-2.5 w-20 rounded" />
          </div>
        </aside>
        <div className="hidden overflow-hidden rounded-xl border border-edge-default bg-surface-raised shadow-sm sm:block">
          <div className="border-b border-edge-subtle bg-surface-sunken/40 px-7 py-7">
            <div className="flex items-start gap-5">
              <span className="skeleton-shimmer h-16 w-16 shrink-0 rounded-2xl" />
              <div className="min-w-0 flex-1 space-y-2.5">
                <span className="skeleton-shimmer block h-5 w-2/5 rounded" />
                <span className="skeleton-shimmer block h-2.5 w-1/4 rounded" />
                <span className="skeleton-shimmer block h-3 w-4/5 rounded" />
                <span className="skeleton-shimmer block h-3 w-3/5 rounded" />
              </div>
              <span className="skeleton-shimmer hidden h-9 w-32 rounded-md md:block" />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3 px-7 py-5 md:grid-cols-4">
            {Array.from({ length: 4 }, (_, i) => (
              <div key={i} className="space-y-1.5 rounded-xl border border-edge-subtle p-3">
                <span className="skeleton-shimmer block h-2 w-12 rounded" />
                <span className="skeleton-shimmer block h-4 w-10 rounded" />
              </div>
            ))}
          </div>
          <div className="space-y-2.5 px-7 pb-7">
            {[56, 72, 48, 64].map((w, i) => (
              <div key={i} className="flex items-center gap-2.5">
                <span className="skeleton-shimmer h-4 w-4 shrink-0 rounded-full" />
                <span className="skeleton-shimmer block h-3 rounded" style={{ width: `${w}%` }} />
              </div>
            ))}
          </div>
        </div>
      </div>
      <span className="sr-only">Reading templates from {source} in Gitea…</span>
    </div>
  )
}

/**
 * Once Gitea has answered with nothing to show: an honest state for each
 * reason — Gitea not connected, the read failed (named, with the cause and a
 * retry), or the repository simply has no templates yet (with how to add one).
 */
function TemplatesEmpty({
  gitea,
  onRetry,
  onRegister,
}: {
  gitea: GiteaTemplateStatus
  onRetry(): void
  onRegister(): void
}) {
  const source = useTemplatesSource(gitea)
  const giteaUrl = useToolPublicUrl('gitea')
  const failed = !!gitea.error
  const reason = gitea.error === 'gitea_unreachable'
    ? 'Gitea did not answer the console.'
    : gitea.error === 'timeout'
    ? 'Gitea took too long to answer.'
    : gitea.error === 'network_error'
    ? 'The console could not reach its server.'
    : gitea.error === 'unauthenticated'
    ? 'Your session has expired.'
    : sentence(gitea.error)
  // An expired session is fixed by signing in again, not by checking Gitea.
  const signedOut = gitea.error === 'unauthenticated'
  return (
    <div
      role={failed ? 'alert' : undefined}
      className={cn(
        'flex flex-col items-center justify-center gap-4 rounded-xl border bg-surface-raised p-6 text-center shadow-sm sm:p-12',
        failed ? 'border-edge-default' : 'border-dashed border-edge-default',
      )}
    >
      <span
        className={cn(
          'inline-flex h-12 w-12 items-center justify-center rounded-2xl',
          failed ? 'bg-rose-50 text-rose-600 dark:bg-rose-500/10 dark:text-rose-300' : 'bg-surface-sunken text-content-subtle',
        )}
      >
        {failed ? <IconAlert /> : <IconInbox />}
      </span>
      {failed ? (
        <div className="space-y-1.5">
          <h2 className="text-[15px] font-semibold text-content">
            Couldn't read templates from <span className="font-mono">{source}</span>
          </h2>
          <p className="mx-auto max-w-md text-[13px] leading-relaxed text-content-muted">
            {signedOut ? (
              <>{reason} Sign in again to read the templates.</>
            ) : (
              <>{reason} Check that Gitea is running and the <span className="font-mono">{source}</span> repository exists, then try again.</>
            )}
          </p>
          {gitea.detail && !signedOut ? (
            <p className="mx-auto max-w-md break-words font-mono text-[11px] text-content-subtle">{gitea.detail}</p>
          ) : null}
        </div>
      ) : !gitea.configured ? (
        <div className="space-y-1.5">
          <h2 className="text-[15px] font-semibold text-content">Gitea isn't connected</h2>
          <p className="mx-auto max-w-md text-[13px] leading-relaxed text-content-muted">
            Templates live in the <span className="font-mono">{source}</span> repository in Gitea, and the console
            has no Gitea connection configured. Register a template below to use one meanwhile.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="space-y-1.5">
            <h2 className="text-[15px] font-semibold text-content">
              No templates in <span className="font-mono">{source}</span> yet
            </h2>
            <p className="mx-auto max-w-md text-[13px] leading-relaxed text-content-muted">
              Add a Backstage Software Template to the repository and it appears here — every folder with a{' '}
              <span className="font-mono">template.yaml</span> is one template.
            </p>
          </div>
          <pre className="mx-auto w-full max-w-sm overflow-x-auto rounded-lg border border-edge-subtle bg-surface-sunken/60 px-3 py-2 text-left font-mono text-[11px] leading-relaxed text-content-muted">
{`templates/
  my-service/
    template.yaml   # kind: Template
    skeleton/       # files it renders`}
          </pre>
        </div>
      )}
      <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
        {gitea.configured || failed ? (
          <Button size="sm" variant={failed ? 'primary' : 'secondary'} loading={gitea.loading} onClick={onRetry}>
            {failed ? 'Try again' : 'Check again'}
          </Button>
        ) : null}
        {giteaUrl && gitea.configured ? (
          <a
            href={`${giteaUrl}/${source}`}
            target="_blank"
            rel="noopener"
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-edge-default bg-surface-raised px-2.5 text-[13px] font-medium text-content shadow-sm transition-colors hover:border-edge-strong hover:bg-surface-sunken"
          >
            Open {source} ↗
          </a>
        ) : null}
        <Button size="sm" variant="primary" onClick={onRegister} leading={<IconUpload />}>
          Register template
        </Button>
      </div>
    </div>
  )
}

/** A machine error code (`repo_not_found`) as a sentence ("Repo not found."). */
function sentence(code: string | undefined): string {
  if (!code) return ''
  const text = code.replace(/[_-]+/g, ' ').trim()
  return text ? `${text[0].toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? '' : '.'}` : ''
}

function IconRepoBook() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M4 19.5V5a2 2 0 0 1 2-2h13v15H6.5A2.5 2.5 0 0 0 4 20.5 2.5 2.5 0 0 0 6.5 23H19v-5" />
      <path d="M9 7h6M9 11h4" />
    </svg>
  )
}

function IconAlert() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" />
      <path d="M12 9v4M12 17h.01" />
    </svg>
  )
}

function IconInbox() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M22 12h-6l-2 3h-4l-2-3H2" />
      <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11Z" />
    </svg>
  )
}

/* ─────────── glyphs / language indicators ─────────── */

const TONES: Record<CatalogTemplate['tone'], { card: string; glyph: string; ring: string }> = {
  brand: {
    card: 'from-brand-50/70 dark:from-brand-500/10 to-surface-raised',
    glyph: 'from-brand-500 to-brand-700 text-white',
    ring: 'ring-brand-200/70',
  },
  emerald: {
    card: 'from-emerald-50/70 dark:from-emerald-500/10 to-surface-raised',
    glyph: 'from-emerald-500 to-emerald-700 text-white',
    ring: 'ring-emerald-200/70',
  },
  sky: {
    card: 'from-sky-50/70 dark:from-sky-500/10 to-surface-raised',
    glyph: 'from-sky-500 to-sky-700 text-white',
    ring: 'ring-sky-200/70',
  },
  amber: {
    card: 'from-amber-50/70 dark:from-amber-500/10 to-surface-raised',
    glyph: 'from-amber-500 to-amber-700 text-white',
    ring: 'ring-amber-200/70',
  },
  violet: {
    card: 'from-violet-50/70 dark:from-violet-500/10 to-surface-raised',
    glyph: 'from-violet-500 to-violet-700 text-white',
    ring: 'ring-violet-200/70',
  },
  rose: {
    card: 'from-rose-50/70 dark:from-rose-500/10 to-surface-raised',
    glyph: 'from-rose-500 to-rose-700 text-white',
    ring: 'ring-rose-200/70',
  },
  slate: {
    card: 'from-slate-100/70 to-surface-raised',
    glyph: 'from-slate-600 to-slate-800 text-white dark:text-surface-raised',
    ring: 'ring-slate-300/70',
  },
}

const LANG_DOT: Record<TemplateLanguage, string> = {
  go: 'bg-sky-500',
  java: 'bg-emerald-500',
  kotlin: 'bg-violet-500',
  typescript: 'bg-brand-500',
  javascript: 'bg-amber-500',
  python: 'bg-amber-500',
  rust: 'bg-rose-500',
  scala: 'bg-rose-500',
  swift: 'bg-rose-500',
  shell: 'bg-slate-500',
  hcl: 'bg-violet-500',
  helm: 'bg-slate-500',
  mixed: 'bg-content-subtle',
}

function LangDot({ lang }: { lang: TemplateLanguage }) {
  return <span className={cn('inline-block h-1.5 w-1.5 rounded-full', LANG_DOT[lang])} />
}

/* ─────────── recents store ─────────── */

const RECENT_KEY = 'adhar.catalog.recent-templates'
const RECENT_MAX = 6
const EMPTY_RECENTS: readonly string[] = Object.freeze([])
const RECENT_TEMPLATE_RENAMES: Record<string, string> = {
  'function-service': 'function-java-service',
}

const recentListeners = new Set<() => void>()
let cachedRaw: string | null = '__init__'
let cachedSnapshot: readonly string[] = EMPTY_RECENTS

function notifyRecents() {
  cachedRaw = '__init__'
  for (const l of Array.from(recentListeners)) l()
}

function pushRecent(id: string) {
  if (typeof localStorage === 'undefined') return
  const canonical = RECENT_TEMPLATE_RENAMES[id] ?? id
  let cur: string[] = []
  try {
    const raw = localStorage.getItem(RECENT_KEY)
    if (raw) {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) cur = parsed.filter((x): x is string => typeof x === 'string')
    }
  } catch {
    /* ignore */
  }
  const remapped = cur.map((x) => RECENT_TEMPLATE_RENAMES[x] ?? x)
  const next = [canonical, ...remapped.filter((x) => x !== canonical)].slice(0, RECENT_MAX)
  localStorage.setItem(RECENT_KEY, JSON.stringify(next))
  notifyRecents()
}

function subscribeRecents(cb: () => void): () => void {
  recentListeners.add(cb)
  const onStorage = (e: StorageEvent) => {
    if (e.key === RECENT_KEY) {
      cachedRaw = '__init__'
      cb()
    }
  }
  if (typeof globalThis !== 'undefined' && 'addEventListener' in globalThis) {
    globalThis.addEventListener('storage', onStorage)
  }
  return () => {
    recentListeners.delete(cb)
    if (typeof globalThis !== 'undefined' && 'removeEventListener' in globalThis) {
      globalThis.removeEventListener('storage', onStorage)
    }
  }
}

function getRecentsSnapshot(): readonly string[] {
  if (typeof localStorage === 'undefined') return EMPTY_RECENTS
  const raw = localStorage.getItem(RECENT_KEY)
  if (raw === cachedRaw) return cachedSnapshot
  cachedRaw = raw
  if (!raw) {
    cachedSnapshot = EMPTY_RECENTS
    return cachedSnapshot
  }
  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      const remapped = parsed
        .filter((x): x is string => typeof x === 'string')
        .map((x) => RECENT_TEMPLATE_RENAMES[x] ?? x)
      cachedSnapshot = Object.freeze(Array.from(new Set(remapped)).slice(0, RECENT_MAX))
    } else {
      cachedSnapshot = EMPTY_RECENTS
    }
  } catch {
    cachedSnapshot = EMPTY_RECENTS
  }
  return cachedSnapshot
}

function getRecentsServerSnapshot(): readonly string[] {
  return EMPTY_RECENTS
}

function useRecentTemplates(): readonly string[] {
  return useSyncExternalStore(subscribeRecents, getRecentsSnapshot, getRecentsServerSnapshot)
}

/* ─────────── scaffold wizard (modal) ─────────── */

type WizardStage = 'fields' | 'review' | 'run' | 'success'

/** One real backend step, as reported by the scaffold stream. */
interface RunStepResult {
  name: string
  ok: boolean
  detail?: string
  /** When the step landed, for the per-step duration shown in the task list. */
  at: number
}

interface ScaffoldRun {
  step: number
  done: boolean
  progress: number
  log: string[]
  startedAt: number
  /** Steps the server has actually finished, in order. */
  results: RunStepResult[]
  /** What is running right now, from the step the server is working toward. */
  current?: string
  failed?: boolean
}

/* ─────────── owner/team source (GET /api/teams) ─────────── */

interface Team {
  name: string
  title?: string
}

/** Synthesize a `kind: Group` catalog Entity from a discovered team. */
function teamGroupEntity(t: Team): Entity {
  return {
    apiVersion: 'backstage.io/v1alpha1',
    kind: 'Group',
    metadata: { name: t.name, namespace: 'default', title: t.title ?? t.name },
    spec: {},
  }
}

/**
 * Fetch the active organisation's teams from the BFF (`GET /api/teams`) and
 * expose them as synthesized Group entities.
 *
 * This starts EMPTY. It used to seed itself with a hardcoded
 * "Platform Team" / "Application Team" pair so the picker was never blank,
 * which meant those two were shown before the fetch answered, and stayed
 * whenever it failed — so an organisation with real teams briefly offered two
 * that were not its own, and one with none offered two that existed nowhere
 * at all. Owning a component is a real grant to a real group; a placeholder
 * that looks identical to a team is worse than an empty list, because the
 * empty list is answerable ("create a team") and the placeholder is not.
 */
function useTeamGroups(): Entity[] {
  const [teams, setTeams] = useState<Team[]>([])
  useEffect(() => {
    let alive = true
    fetch('/api/teams', { credentials: 'include', headers: { accept: 'application/json' } })
      .then(async (res) => {
        const ct = res.headers.get('content-type') ?? ''
        if (!res.ok || !ct.includes('application/json')) return
        const json = (await res.json()) as { teams?: Team[] }
        if (alive && Array.isArray(json.teams) && json.teams.length > 0) setTeams(json.teams)
      })
      .catch(() => {
        /* no teams to show — the picker says so rather than inventing some */
      })
    return () => {
      alive = false
    }
  }, [])
  return useMemo(() => teams.map(teamGroupEntity), [teams])
}

/** Live-catalog Groups first, then any team Groups not already present (by name). */
function mergeGroups(catalog: Entity[], teamGroups: Entity[]): Entity[] {
  const base = catalog.filter((e) => e.kind === 'Group')
  const seen = new Set(base.map((e) => e.metadata.name))
  const extra = teamGroups.filter((t) => !seen.has(t.metadata.name))
  return [...base, ...extra]
}

function ScaffoldWizard({
  template,
  onClose,
  onComplete,
}: {
  template: CatalogTemplate
  onClose(): void
  onComplete(): void
}) {
  const register = useRegisterEntity()
  const catalog = useCatalog().data ?? []
  // Owner picker source: live catalog Groups ∪ the active organisation's teams
  // from /api/teams. Both can legitimately be empty, and when they are the
  // field says so instead of offering a team that does not exist.
  const teamGroups = useTeamGroups()
  const ownerGroups = useMemo(() => mergeGroups(catalog, teamGroups), [catalog, teamGroups])
  const [stepIdx, setStepIdx] = useState(0)
  const [stage, setStage] = useState<WizardStage>('fields')
  const [values, setValues] = useState<Record<string, unknown>>(() => seedDefaults(template))

  /*
   * Reconcile the seeded owner with the organisation's real teams.
   *
   * `seedDefaults` runs before `/api/teams` has answered, so it can only use
   * the template's declared owner — and a template is install-wide while teams
   * belong to one organisation. On every org that did not happen to have a
   * team of that name, the wizard opened with an Owner the picker could not
   * show: the field looked empty, and submitting wrote a `group:` reference to
   * a team that does not exist.
   *
   * Once the teams arrive, an owner that matches none of them is replaced by
   * the first real one. An owner the user has already chosen is left alone,
   * because `ownerGroups` also changes when the live catalog refreshes.
   *
   * The team being worked in comes first: its owner decides which project the
   * service is created in, and so whose catalog lists it.
   */
  const { team: activeTeam } = useTeamScope()
  const ownerTouched = useRef(false)
  const withOwner = (prev: Record<string, unknown>): Record<string, unknown> => {
    if (ownerGroups.length === 0) return prev
    const current = typeof prev.owner === 'string' ? prev.owner.replace(/^group:/, '') : ''
    const known = (name: string) => Boolean(name) && ownerGroups.some((g) => g.metadata.name === name)
    const owner = known(activeTeam) ? activeTeam : known(current) ? current : ownerGroups[0].metadata.name
    return owner === current ? prev : { ...prev, owner: `group:${owner}` }
  }
  useEffect(() => {
    if (!ownerTouched.current) setValues(withOwner)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerGroups, activeTeam])
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [run, setRun] = useState<ScaffoldRun | null>(null)
  const [registered, setRegistered] = useState<Entity | null>(null)
  const toast = useToast()
  // The scaffold stream outlives a closed wizard; nothing it reports may set
  // state or register an entity after unmount.
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const steps = template.steps
  const isLastStep = stepIdx === steps.length - 1

  const next = () => {
    const stepErrors = validateStep(steps[stepIdx].fields, values)
    setErrors(stepErrors)
    if (Object.keys(stepErrors).length > 0) return
    if (isLastStep) setStage('review')
    else setStepIdx((i) => i + 1)
  }
  const prev = () => {
    setErrors({})
    if (stage === 'run') {
      // Only reachable after a failed run (see Footer): edit and retry.
      setRun(null)
      setStage('review')
    } else if (stage === 'review') setStage('fields')
    else if (stepIdx > 0) setStepIdx((i) => i - 1)
  }
  const launch = () => {
    setStage('run')
    runScaffoldReal(template, values, setRun, async (result) => {
      // A failed run reports `null`. It used to fall through, register an
      // entity for a repository that was never created and announce success.
      // Stay on the run stage instead: its log says what failed and the footer
      // offers a way back.
      if (!result || !mounted.current) return
      // The scaffolder created the real repo + GitOps app; also add a catalog
      // entry so it shows immediately (the live catalog will reconcile it too).
      // The Source link must be the Gitea repo the scaffolder created — never a
      // placeholder host. `repoUrl` is Gitea's html_url (ROOT_URL is the public
      // host), the same URL the "Open repository" button uses.
      const entity = entityFromTemplate(template, values, { sourceUrl: result?.repoUrl })
      if (result?.repoUrl) {
        entity.metadata.annotations = {
          ...(entity.metadata.annotations ?? {}),
          'adhar.io/git-repo': result.repoUrl,
          ...(result.appName ? { 'argocd/app-name': result.appName } : {}),
        }
      }
      try {
        const saved = await register.mutateAsync(entity)
        if (!mounted.current) return
        setRegistered(saved)
      } catch (e) {
        if (!mounted.current) return
        // The repository and GitOps app exist; only the catalog entry failed,
        // and the live catalog will pick the app up on its own. Say so rather
        // than claiming it is registered.
        toast.warning('Scaffolded, but the catalog entry could not be saved', {
          description: e instanceof Error ? e.message : 'It will appear once the live catalog finds it.',
        })
        setRegistered(entity)
      }
      setStage('success')
    })
  }

  const reset = () => {
    setStepIdx(0)
    setStage('fields')
    ownerTouched.current = false
    setValues(withOwner(seedDefaults(template)))
    setErrors({})
    setRun(null)
    setRegistered(null)
  }

  return (
    <Modal
      open
      onClose={() => {
        if (stage === 'run' && !run?.done) return
        onClose()
      }}
      title={
        <span className="inline-flex items-center gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-content-subtle">
            Template
          </span>
          {template.title}
        </span>
      }
      description={
        <span className="font-mono text-[11px]">
          produces {template.produces.kind.toLowerCase()}:{String(template.produces.type)}
          {template.family === 'function' ? ' · a Function (Knative, scale-to-zero) in each environment' : null}
          {template.family === 'batch' ? ' · a BatchJob in each environment (on a schedule, or on demand)' : null}
        </span>
      }
      width="xl"
      branded
      footer={
        <Footer
          stage={stage}
          stepIdx={stepIdx}
          totalSteps={steps.length}
          onPrev={prev}
          onNext={next}
          onLaunch={launch}
          onClose={onClose}
          onReset={reset}
          onComplete={onComplete}
          isLastStep={isLastStep}
          running={register.isPending}
          runFailed={Boolean(run?.done && run.failed)}
          alreadyExists={Boolean(values.name) && catalog.some((e) => e.metadata.name === values.name && e.kind === template.produces.kind)}
        />
      }
    >
      <Stepper steps={steps} stage={stage} stepIdx={stepIdx} />
      <div className="mt-5">
        {stage === 'fields' && (
          <FieldStep
            step={steps[stepIdx]}
            values={values}
            onChange={(k, v) => {
              // Once the operator picks an owner it is theirs; the reconcile
              // effect above must not take it back when the catalog refetches.
              if (k === 'owner') ownerTouched.current = true
              setValues((cur) => ({ ...cur, [k]: v }))
            }}
            errors={errors}
            groups={ownerGroups}
          />
        )}
        {stage === 'review' && <ReviewStep template={template} values={values} />}
        {stage === 'run' && run && <RunStep template={template} run={run} />}
        {stage === 'success' && registered && (
          <SuccessStep
            entity={registered}
            onOpenCatalog={onComplete}
            functionsHref={template.family === 'function'
              ? `/develop?section=functions&app=${encodeURIComponent(registered.metadata.name)}`
              : undefined}
            batchHref={template.family === 'batch'
              ? `/platform?section=batch&app=${encodeURIComponent(registered.metadata.name)}`
              : undefined}
            // A Temporal worker (design 0029 §6.5): the server's isDurableWorkerTemplate name rule.
            workersHref={/(^|-)temporal-worker(-|$)/.test(template.id) ? '/platform?section=temporal-workers' : undefined}
          />
        )}
      </div>
    </Modal>
  )
}

function seedDefaults(template: CatalogTemplate): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const step of template.steps) {
    for (const f of step.fields) {
      if ('default' in f && f.default !== undefined) out[f.key] = f.default
    }
  }
  if (!out.owner) out.owner = `group:${template.owner}`
  return out
}

function validateStep(fields: TemplateField[], values: Record<string, unknown>): Record<string, string> {
  const errors: Record<string, string> = {}
  for (const f of fields) {
    const value = values[f.key]
    const required =
      ('required' in f && f.required) ||
      (f.kind === 'owner' && f.required)
    if (required && (value === undefined || value === null || value === '')) {
      errors[f.key] = 'Required.'
      continue
    }
    if (f.kind === 'string' && f.pattern && typeof value === 'string' && value && !f.pattern.regex.test(value)) {
      errors[f.key] = f.pattern.message
    }
  }
  return errors
}

/* ─────────── stepper ─────────── */

function Stepper({
  steps,
  stage,
  stepIdx,
}: {
  steps: CatalogTemplate['steps']
  stage: WizardStage
  stepIdx: number
}) {
  const lanes = [
    ...steps.map((s, i) => ({ id: s.key, title: s.title, complete: stage !== 'fields' || i < stepIdx, current: stage === 'fields' && i === stepIdx })),
    { id: '__review', title: 'Review', complete: stage === 'run' || stage === 'success', current: stage === 'review' },
    { id: '__run', title: 'Run', complete: stage === 'success', current: stage === 'run' },
  ]
  return (
    <ol className="flex flex-wrap items-center gap-x-3 gap-y-2 text-[12px]">
      {lanes.map((l, i) => (
        <li key={l.id} className="inline-flex items-center gap-2">
          <span
            className={cn(
              'inline-flex h-6 w-6 items-center justify-center rounded-full border text-[11px] font-semibold',
              l.complete
                ? 'border-transparent bg-emerald-100 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                : l.current
                  ? 'border-transparent bg-brand-50 dark:bg-brand-500/10 text-brand-700 dark:text-brand-300'
                  : 'border-edge-default bg-surface-raised text-content-subtle',
            )}
          >
            {l.complete ? <IconCheck /> : i + 1}
          </span>
          <span
            className={cn(
              'font-medium',
              l.current ? 'text-content' : l.complete ? 'text-content-muted' : 'text-content-subtle',
            )}
          >
            {l.title}
          </span>
          {i < lanes.length - 1 ? <span className="text-content-subtle">›</span> : null}
        </li>
      ))}
    </ol>
  )
}

/* ─────────── field step ─────────── */

function FieldStep({
  step,
  values,
  onChange,
  errors,
  groups,
}: {
  step: CatalogTemplate['steps'][number]
  values: Record<string, unknown>
  onChange(k: string, v: unknown): void
  errors: Record<string, string>
  groups: Entity[]
}) {
  return (
    <div className="space-y-1">
      <h3 className="text-base font-semibold text-content">{step.title}</h3>
      <p className="text-sm text-content-muted">{step.description}</p>
      <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
        {step.fields.map((f) => (
          <FieldRow
            key={f.key}
            field={f}
            value={values[f.key]}
            onChange={(v) => onChange(f.key, v)}
            error={errors[f.key]}
            groups={groups}
          />
        ))}
      </div>
    </div>
  )
}

function FieldRow({
  field,
  value,
  onChange,
  error,
  groups,
}: {
  field: TemplateField
  value: unknown
  onChange(v: unknown): void
  error?: string
  groups: Entity[]
}) {
  const id = `tpl-${field.key}`
  return (
    <div className={cn('flex flex-col gap-1', spanClass(field))}>
      <label htmlFor={id} className="text-xs font-semibold text-content">
        {field.label}
        {('required' in field && field.required) ? <span className="text-rose-600"> *</span> : null}
      </label>
      {renderInput(field, id, value, onChange, groups)}
      {error ? (
        <span className="text-[11px] text-rose-600">{error}</span>
      ) : 'help' in field && field.help ? (
        <span className="text-[11px] text-content-subtle">{field.help}</span>
      ) : null}
    </div>
  )
}

function spanClass(f: TemplateField): string {
  if (f.kind === 'string' && (f.key === 'description')) return 'md:col-span-2'
  if (f.kind === 'multiselect') return 'md:col-span-2'
  if (f.kind === 'owner') return 'md:col-span-2'
  return ''
}

function renderInput(
  field: TemplateField,
  id: string,
  value: unknown,
  onChange: (v: unknown) => void,
  groups: Entity[],
): React.ReactNode {
  switch (field.kind) {
    case 'string':
      return (
        <input
          id={id}
          value={(value as string) ?? ''}
          onChange={(e) => onChange(e.target.value)}
          placeholder={field.placeholder}
          className="rounded-md border border-edge-default bg-surface-raised px-3 py-2 text-sm focus:outline-none"
        />
      )
    case 'select':
      return (
        <select
          id={id}
          value={(value as string) ?? ''}
          onChange={(e) => onChange(e.target.value)}
          className="rounded-md border border-edge-default bg-surface-raised px-3 py-2 text-sm focus:outline-none"
        >
          {field.options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      )
    case 'multiselect': {
      const chosen = new Set((value as string[] | undefined) ?? [])
      return (
        <div className="flex flex-wrap gap-1.5 rounded-md border border-edge-default bg-surface-sunken p-2">
          {field.options.map((o) => {
            const active = chosen.has(o.value)
            return (
              <button
                type="button"
                key={o.value}
                onClick={() => {
                  const nextSet = new Set(chosen)
                  if (active) nextSet.delete(o.value)
                  else nextSet.add(o.value)
                  onChange(Array.from(nextSet))
                }}
                className={cn(
                  'rounded-full border px-2 py-0.5 text-[11px] font-medium transition',
                  active
                    ? 'border-transparent bg-brand-50 dark:bg-brand-500/10 text-brand-700 dark:text-brand-300'
                    : 'border-edge-default bg-surface-raised text-content-muted hover:text-content',
                )}
              >
                {o.label}
              </button>
            )
          })}
        </div>
      )
    }
    case 'boolean':
      return (
        <label className="inline-flex cursor-pointer items-center gap-2 rounded-md border border-edge-default bg-surface-raised px-3 py-2 text-sm">
          <input
            id={id}
            type="checkbox"
            checked={Boolean(value)}
            onChange={(e) => onChange(e.target.checked)}
            className="h-4 w-4"
          />
          <span className="text-content">Enabled</span>
        </label>
      )
    case 'owner':
      return (
        <select
          id={id}
          value={(value as string) ?? ''}
          onChange={(e) => onChange(e.target.value)}
          className="rounded-md border border-edge-default bg-surface-raised px-3 py-2 text-sm focus:outline-none"
        >
          {/*
            An empty list is a real state now that no defaults are injected:
            the organisation may genuinely have no teams yet, or the workspace
            store may be unreachable. Saying which is more use than an empty
            dropdown that looks broken.
          */}
          <option value="">
            {groups.length > 0 ? '— pick a group —' : '— no teams in this organisation —'}
          </option>
          {groups.map((g) => (
            <option key={g.metadata.name} value={`group:${g.metadata.name}`}>
              {g.metadata.title ?? g.metadata.name} ({g.metadata.name})
            </option>
          ))}
        </select>
      )
  }
}

/* ─────────── review / run / success ─────────── */

function ReviewStep({
  template,
  values,
}: {
  template: CatalogTemplate
  values: Record<string, unknown>
}) {
  return (
    <div className="space-y-3">
      <h3 className="text-base font-semibold text-content">Ready to scaffold</h3>
      <p className="text-sm text-content-muted">
        Review the values below — clicking <strong>Scaffold</strong> kicks off{' '}
        <code className="font-mono text-xs">{template.actions.length}</code> actions and
        registers the new entity in the catalog.
      </p>
      <Card>
        <CardHeader>
          <h4 className="text-sm font-semibold text-content">Values</h4>
        </CardHeader>
        <CardBody className="divide-y divide-edge-subtle text-sm">
          {Object.entries(values).map(([k, v]) => (
            <div key={k} className="flex items-start gap-3 py-2 first:pt-0 last:pb-0">
              <span className="w-44 shrink-0 text-xs font-medium text-content-muted">{k}</span>
              <span className="min-w-0 flex-1 text-sm text-content">
                {Array.isArray(v) ? v.join(', ') || '—' : v === '' ? '—' : String(v)}
              </span>
            </div>
          ))}
        </CardBody>
      </Card>
      <Card>
        <CardHeader>
          <h4 className="text-sm font-semibold text-content">Actions</h4>
        </CardHeader>
        <CardBody>
          <ol className="space-y-2 text-sm">
            {template.actions.map((a, i) => (
              <li key={i} className="flex items-start gap-2 text-content-muted">
                <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-surface-sunken text-[10px] font-semibold text-content">
                  {i + 1}
                </span>
                <div>
                  <div className="text-content">{a.title}</div>
                  {a.detail ? <div className="text-[11px] text-content-subtle">{a.detail}</div> : null}
                </div>
              </li>
            ))}
          </ol>
        </CardBody>
      </Card>
    </div>
  )
}

interface ScaffoldResult {
  ok: boolean
  repoUrl?: string
  appName?: string
  steps?: Array<{ name: string; ok: boolean; detail?: string }>
  error?: string
}

/**
 * Execute a REAL scaffold via the BFF (`POST /api/scaffold`): it creates a Gitea
 * repo (from the template's `scaffold.sourceRepo`), commits `catalog-info.yaml`,
 * and — for GitOps templates — creates an Argo CD Application. Progress in the
 * run log reflects the actual server step outcomes; nothing is simulated.
 */
function runScaffoldReal(
  template: CatalogTemplate,
  values: Record<string, unknown>,
  setRun: (r: ScaffoldRun | ((prev: ScaffoldRun | null) => ScaffoldRun)) => void,
  done: (result: ScaffoldResult | null) => void,
) {
  const str = (k: string) => (typeof values[k] === 'string' ? (values[k] as string) : undefined)
  const body = {
    templateId: template.id,
    name: str('name'),
    title: str('title'),
    description: str('description'),
    owner: str('owner'),
    system: str('system'),
    domain: str('domain'),
    lifecycle: str('lifecycle') ?? 'experimental',
    type: template.produces.type,
    tags: template.tags,
    scaffold: template.scaffold,
    params: values,
  }

  const startedAt = Date.now()
  setRun({
    step: 0,
    done: false,
    progress: 0,
    log: ['▶ Scaffolding on the platform…'],
    startedAt,
    results: [],
    current: 'create-repo',
  })

  // The server publishes each step as it genuinely completes, so the task list
  // advances with the work instead of jumping from empty to finished.
  const finish = (data: ScaffoldResult | null, lines: string[], failed: boolean) => {
    setRun((prev) =>
      prev ? { ...prev, done: true, progress: 1, failed, current: undefined, log: [...prev.log, ...lines] } : prev,
    )
    done(data)
  }

  void (async () => {
    let res: Response
    try {
      res = await fetch('/api/scaffold?stream=1', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify(body),
      })
    } catch (e) {
      finish(null, [`✗ ${e instanceof Error ? e.message : 'network error'}`], true)
      return
    }

    // A proxy that strips the upgrade, or an older server, answers with plain
    // JSON. Fall back rather than failing — the run still succeeded server-side.
    if (!res.body || !res.headers.get('content-type')?.includes('text/event-stream')) {
      const data = (await res.json().catch(() => ({}))) as ScaffoldResult & { detail?: string }
      const steps = data.steps ?? []
      const lines = steps.map((s) => `${s.ok ? '✔' : '✗'} ${s.name}${s.detail ? ` — ${s.detail}` : ''}`)
      if (!res.ok || data.ok === false) {
        finish(null, [...lines, `✗ Scaffold failed: ${data.error ?? data.detail ?? `HTTP ${res.status}`}`], true)
      } else {
        finish(data, [...lines, `✔ Done — ${data.repoUrl ?? 'repository created'}`], false)
      }
      return
    }

    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
    let buf = ''
    let settled = false
    try {
      for (;;) {
        const { value, done: streamDone } = await reader.read()
        if (streamDone) break
        buf += value
        let sep: number
        while ((sep = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, sep)
          buf = buf.slice(sep + 2)
          const line = frame.split('\n').find((l) => l.startsWith('data:'))
          if (!line) continue
          let ev: {
            type?: string
            step?: { name: string; ok: boolean; detail?: string }
            at?: number
            ok?: boolean
            status?: number
            payload?: ScaffoldResult & { detail?: string }
          }
          try {
            ev = JSON.parse(line.slice(5).trim())
          } catch {
            continue
          }

          if (ev.type === 'step' && ev.step) {
            const s = ev.step
            setRun((prev) => {
              if (!prev) return prev
              const results = [...prev.results, { ...s, at: ev.at ?? Date.now() }]
              return {
                ...prev,
                results,
                step: results.length,
                // Progress tracks completed steps against the template's plan,
                // capped just short of done so the bar never claims completion
                // before the server says so.
                progress: Math.min(0.95, results.length / Math.max(results.length + 1, EXPECTED_STEPS)),
                current: undefined,
                failed: prev.failed || !s.ok,
                log: [...prev.log, `${s.ok ? '✔' : '✗'} ${s.name}${s.detail ? ` — ${s.detail}` : ''}`],
              }
            })
          } else if (ev.type === 'result') {
            settled = true
            const data = ev.payload ?? ({} as ScaffoldResult & { detail?: string })
            if (ev.ok === false || data.ok === false) {
              finish(null, [`✗ Scaffold failed: ${data.error ?? data.detail ?? `HTTP ${ev.status ?? 500}`}`], true)
            } else {
              finish(data, [`✔ Done — ${data.repoUrl ?? 'repository created'}`], false)
            }
          }
        }
      }
    } catch (e) {
      if (!settled) finish(null, [`✗ ${e instanceof Error ? e.message : 'stream error'}`], true)
      return
    }
    // Stream ended without a result event — the connection dropped mid-run.
    if (!settled) finish(null, ['✗ Connection closed before the scaffold reported a result'], true)
  })()
}

/**
 * How many steps a typical run reports, used only to pace the progress bar
 * before the total is known. The bar is driven by real completions; this just
 * stops a four-step run from looking like it stalled at 25%.
 */
const EXPECTED_STEPS = 6

/**
 * Human labels for the steps the scaffolder reports. Anything not listed —
 * `commit:<path>`, for instance — is rendered from its own name, so a new
 * server step never shows up as a blank row.
 */
const STEP_LABEL: Record<string, { title: string; detail: string }> = {
  'create-repo': { title: 'Create repository', detail: 'A new Git repository in your organisation' },
  'render-skeleton': { title: 'Render template', detail: 'Expanding the skeleton with your values' },
  'catalog-info': { title: 'Register in catalog', detail: 'Committing catalog-info.yaml' },
  'build-image': { title: 'Configure build', detail: 'kpack Image — buildpacks to container image' },
  'gitops-app': { title: 'Hand over to GitOps', detail: 'Argo CD Application for continuous delivery' },
}

function labelFor(name: string): { title: string; detail: string } {
  const known = STEP_LABEL[name]
  if (known) return known
  if (name.startsWith('commit:')) {
    return { title: 'Commit file', detail: name.slice('commit:'.length) }
  }
  return { title: name, detail: '' }
}

function RunStep({ template, run }: { template: CatalogTemplate; run: ScaffoldRun }) {
  const logRef = useRef<HTMLPreElement>(null)
  useEffect(() => {
    const el = logRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [run.log])

  // Elapsed time ticks while the run is in flight, so a slow step is visibly
  // slow rather than looking like a hang.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (run.done) return
    const t = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(t)
  }, [run.done])

  const elapsed = Math.max(0, (run.done ? run.results.at(-1)?.at ?? now : now) - run.startedAt)
  const doneCount = run.results.length

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-base font-semibold text-content">
          {run.done ? (run.failed ? 'Scaffold finished with errors' : 'Scaffold complete') : 'Scaffolding…'}
        </h3>
        <span className="font-mono text-xs tabular-nums text-content-muted">
          {doneCount} step{doneCount === 1 ? '' : 's'} · {(elapsed / 1000).toFixed(1)}s
        </span>
      </div>

      <div className="h-2 overflow-hidden rounded-full bg-surface-sunken">
        <div
          className={cn(
            'h-full rounded-full transition-[width] duration-500 ease-out',
            run.failed
              ? 'bg-linear-to-r from-rose-400 to-rose-600'
              : 'bg-linear-to-r from-brand-400 to-brand-600',
            // While work is outstanding the bar carries a moving sheen, so a
            // long step reads as "still going" rather than "stuck".
            run.done ? '' : 'adhar-scaffold-pulse',
          )}
          style={{ width: `${Math.max(4, Math.round(run.progress * 100))}%` }}
        />
      </div>

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <ol className="space-y-1.5 text-sm">
          {run.results.map((s, i) => {
            const { title, detail } = labelFor(s.name)
            const took = i === 0 ? s.at - run.startedAt : s.at - run.results[i - 1].at
            return (
              <li key={`${s.name}-${i}`} className="adhar-scaffold-row flex items-start gap-2">
                <span
                  className={cn(
                    'mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full',
                    s.ok
                      ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300'
                      : 'bg-rose-100 text-rose-700 dark:bg-rose-500/15 dark:text-rose-300',
                  )}
                >
                  {s.ok ? <IconCheck /> : <span className="text-[11px] font-bold">!</span>}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline gap-2">
                    <span className="text-content">{title}</span>
                    <span className="ml-auto shrink-0 font-mono text-[10px] tabular-nums text-content-subtle">
                      {took >= 0 ? `${(took / 1000).toFixed(1)}s` : ''}
                    </span>
                  </div>
                  {s.detail || detail ? (
                    <div className="truncate text-[11px] text-content-subtle" title={s.detail || detail}>
                      {s.detail || detail}
                    </div>
                  ) : null}
                </div>
              </li>
            )
          })}

          {/* The step in flight. Only shown while the server has not finished. */}
          {!run.done ? (
            <li className="adhar-scaffold-row flex items-start gap-2">
              <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center">
                <Spinner size={14} />
              </span>
              <div className="min-w-0">
                <div className="text-content">
                  {run.results.length === 0 ? 'Create repository' : 'Working…'}
                </div>
                <div className="text-[11px] text-content-subtle">
                  {run.results.length === 0
                    ? 'A new Git repository in your organisation'
                    : 'The next step is running on the platform'}
                </div>
              </div>
            </li>
          ) : null}

          {/* What the template said it would do, for anything not reached yet. */}
          {!run.done && template.actions.length > run.results.length + 1
            ? template.actions.slice(run.results.length + 1).map((a, i) => (
                <li key={`pending-${i}`} className="flex items-start gap-2 opacity-45">
                  <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-surface-sunken text-[10px] font-semibold text-content-subtle">
                    {run.results.length + i + 2}
                  </span>
                  <div>
                    <div className="text-content-muted">{a.title}</div>
                    {a.detail ? <div className="text-[11px] text-content-subtle">{a.detail}</div> : null}
                  </div>
                </li>
              ))
            : null}
        </ol>

        <pre
          ref={logRef}
          className="max-h-72 overflow-auto rounded-xl border border-code-edge bg-code p-3 font-mono text-[11px] leading-relaxed text-code-fg"
        >
          {run.log.join('\n')}
        </pre>
      </div>

      <style>
        {`
        @keyframes adhar-scaffold-sheen {
          0%   { background-position: 0% 0; }
          100% { background-position: 200% 0; }
        }
        .adhar-scaffold-pulse {
          background-image: linear-gradient(90deg,
            var(--color-brand-400), var(--color-brand-600),
            var(--color-brand-400), var(--color-brand-600));
          background-size: 200% 100%;
          animation: adhar-scaffold-sheen 1.8s linear infinite;
        }
        @keyframes adhar-scaffold-in {
          from { opacity: 0; transform: translateY(-4px); }
          to   { opacity: 1; transform: none; }
        }
        .adhar-scaffold-row { animation: adhar-scaffold-in .28s cubic-bezier(.2,.7,.3,1) backwards; }
        @media (prefers-reduced-motion: reduce) {
          .adhar-scaffold-pulse, .adhar-scaffold-row { animation: none !important; }
        }
      `}
      </style>
    </div>
  )
}

function SuccessStep({
  entity,
  onOpenCatalog,
  functionsHref,
  batchHref,
  workersHref,
}: {
  entity: Entity
  onOpenCatalog(): void
  /** A function template: where its Functions are managed once it deploys. */
  functionsHref?: string
  batchHref?: string
  /** A Temporal worker template: Develop → Durable workers. */
  workersHref?: string
}) {
  const ann = entity.metadata.annotations ?? {}
  const repoUrl = ann['adhar.io/git-repo']
  const appName = ann['argocd/app-name']
  const cloneUrl = repoUrl ? (repoUrl.endsWith('.git') ? repoUrl : `${repoUrl}.git`) : undefined
  return (
    <div className="space-y-4">
      <div className="flex items-start gap-4 rounded-xl bg-emerald-50/70 dark:bg-emerald-500/10 p-4">
        <span className="flex h-10 w-10 items-center justify-center rounded-full bg-emerald-100 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
          <IconCheck />
        </span>
        <div className="min-w-0">
          <h3 className="text-base font-semibold text-emerald-900">Scaffolded successfully</h3>
          <p className="mt-1 text-sm text-emerald-800 dark:text-emerald-300">
            <code className="font-mono">{entity.kind.toLowerCase()}:{entity.metadata.name}</code> is
            registered in the catalog and the golden-path actions completed.
          </p>
        </div>
      </div>

      {/* Output links — the Backstage-style task output. */}
      <Card>
        <CardHeader>
          <h4 className="text-sm font-semibold text-content">Links</h4>
        </CardHeader>
        <CardBody>
          <div className="flex flex-wrap gap-2">
            {repoUrl ? (
              <OutputLink href={repoUrl} label="Open repository" primary />
            ) : null}
            {appName ? (
              <OutputLink href="/deliver?section=apps" label={`GitOps app · ${appName}`} />
            ) : null}
            {functionsHref ? <OutputLink href={functionsHref} label="Manage in Functions" /> : null}
            {batchHref ? <OutputLink href={batchHref} label="Manage in Batch" /> : null}
            {workersHref ? <OutputLink href={workersHref} label="Manage in Durable workers" /> : null}
            <button
              type="button"
              onClick={onOpenCatalog}
              className="inline-flex items-center gap-1.5 rounded-md border border-edge-default bg-surface-raised px-3 py-1.5 text-xs font-medium text-content-muted shadow-sm transition hover:text-brand-700 dark:hover:text-brand-300 hover:bg-surface-hover/50"
            >
              Open in catalog
            </button>
          </div>
          {cloneUrl ? (
            <div className="mt-3 flex items-center gap-2 rounded-lg border border-edge-subtle bg-surface-sunken px-3 py-2">
              <code className="flex-1 truncate font-mono text-[11px] text-content-muted">
                git clone {cloneUrl}
              </code>
              <CopyIconButton text={`git clone ${cloneUrl}`} />
            </div>
          ) : null}
        </CardBody>
      </Card>

      <Card>
        <CardHeader>
          <h4 className="text-sm font-semibold text-content">Next steps</h4>
        </CardHeader>
        <CardBody>
          <ul className="space-y-2 text-sm text-content-muted">
            <li className="flex items-start gap-2">
              <StatusBadge kind="info">1</StatusBadge>
              Clone the new repo and inspect the generated scaffold.
            </li>
            <li className="flex items-start gap-2">
              <StatusBadge kind="info">2</StatusBadge>
              Wire feature work and open a PR — CI will deploy to the development environment automatically.
            </li>
            <li className="flex items-start gap-2">
              <StatusBadge kind="info">3</StatusBadge>
              Promote to staging via the Deliver phase when the SLOs are met.
            </li>
          </ul>
        </CardBody>
      </Card>
    </div>
  )
}

function OutputLink({ href, label, primary }: { href: string; label: string; primary?: boolean }) {
  const external = /^https?:/.test(href)
  return (
    <RouteLink
      href={href}
      {...(external ? { target: '_blank', rel: 'noreferrer' } : {})}
      className={cn(
        'inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold shadow-sm transition',
        primary
          ? 'bg-brand-600 text-white visited:text-white hover:bg-brand-700 hover:text-white'
          : 'border border-edge-default bg-surface-raised text-content-muted hover:text-brand-700 dark:hover:text-brand-300 hover:bg-surface-hover/50',
      )}
    >
      {label}
    </RouteLink>
  )
}

function CopyIconButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  const toast = useToast()
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  return (
    <button
      type="button"
      onClick={() => {
        // `writeText` rejects rather than throws; only claim "Copied" once it
        // resolved.
        const write = navigator.clipboard?.writeText(text) ?? Promise.reject(new Error('Clipboard unavailable'))
        write
          .then(() => {
            setCopied(true)
            clearTimeout(timer.current)
            timer.current = setTimeout(() => setCopied(false), 1500)
          })
          .catch(() => toast.error('Could not copy'))
      }}
      className="shrink-0 rounded-md border border-edge-default bg-surface-raised px-2 py-1 text-[11px] font-medium text-content-muted hover:text-brand-700 dark:hover:text-brand-300"
    >
      {copied ? 'Copied' : 'Copy'}
    </button>
  )
}

/* ─────────── footer ─────────── */

function Footer({
  stage,
  stepIdx,
  totalSteps,
  onPrev,
  onNext,
  onLaunch,
  onClose,
  onReset,
  onComplete,
  isLastStep,
  running,
  runFailed,
  alreadyExists,
}: {
  stage: WizardStage
  stepIdx: number
  totalSteps: number
  onPrev(): void
  onNext(): void
  onLaunch(): void
  onClose(): void
  onReset(): void
  onComplete(): void
  isLastStep: boolean
  running: boolean
  /** The run finished with an error — offer a way back instead of a dead "Working…". */
  runFailed: boolean
  alreadyExists: boolean
}) {
  if (stage === 'success') {
    return (
      <div className="flex w-full items-center justify-between">
        <Button variant="secondary" onClick={onReset}>
          Scaffold another
        </Button>
        <Button variant="primary" onClick={onComplete}>Open catalog</Button>
      </div>
    )
  }
  if (stage === 'run' && runFailed) {
    return (
      <div className="flex w-full items-center justify-between">
        <Button variant="ghost" onClick={onClose}>
          Close
        </Button>
        <Button variant="primary" onClick={onPrev}>
          Back to review
        </Button>
      </div>
    )
  }
  if (stage === 'run') {
    return (
      <div className="flex w-full items-center justify-between text-[11px] text-content-muted">
        <span className="inline-flex items-center gap-2">
          <Spinner size={12} /> Running scaffold actions — this can't be cancelled in v1.
        </span>
        <Button variant="secondary" disabled>
          Working…
        </Button>
      </div>
    )
  }
  return (
    <div className="flex w-full items-center justify-between gap-3">
      <Button variant="ghost" onClick={onClose}>
        Cancel
      </Button>
      <div className="flex items-center gap-2">
        {stepIdx > 0 || stage === 'review' ? (
          <Button variant="secondary" onClick={onPrev}>
            Back
          </Button>
        ) : null}
        {stage === 'review' ? (
          <>
            {alreadyExists ? (
              <span className="text-[11px] text-amber-700 dark:text-amber-300">An entity with this name already exists — it will be overwritten.</span>
            ) : null}
            <Button variant="primary" onClick={onLaunch} disabled={running}>
              {running ? 'Working…' : 'Scaffold'}
            </Button>
          </>
        ) : (
          <Button variant="primary" onClick={onNext}>
            {isLastStep ? 'Review' : 'Next'} ({stepIdx + 1}/{totalSteps})
          </Button>
        )}
      </div>
    </div>
  )
}

/* ─────────── icons ─────────── */

function IconCheck() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="20 6 9 17 4 12" />
    </svg>
  )
}

function IconSearch() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="11" cy="11" r="7" />
      <path d="m21 21-4.35-4.35" />
    </svg>
  )
}

function IconFilter() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3" />
    </svg>
  )
}

function IconStar() {
  return (
    <svg width="9" height="9" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
    </svg>
  )
}

function IconClock() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 6v6l4 2" />
    </svg>
  )
}

function IconUsers() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
      <path d="M16 3.13a4 4 0 0 1 0 7.75" />
    </svg>
  )
}

function IconForm() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="4" y="4" width="16" height="16" rx="2" />
      <path d="M8 8h8" />
      <path d="M8 12h8" />
      <path d="M8 16h5" />
    </svg>
  )
}

function IconPlay() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <polygon points="6 3 21 12 6 21 6 3" />
    </svg>
  )
}

function IconWand() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M15 4V2" />
      <path d="M15 16v-2" />
      <path d="M8 9h2" />
      <path d="M20 9h2" />
      <path d="m17.8 11.8 1.2 1.2" />
      <path d="m17.8 6.2 1.2-1.2" />
      <path d="m3 21 9-9" />
      <path d="m12.2 6.2-1.2-1.2" />
    </svg>
  )
}

function IconUpload() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="17 8 12 3 7 8" />
      <line x1="12" y1="3" x2="12" y2="15" />
    </svg>
  )
}

function IconTrash() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="3 6 5 6 21 6" />
      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
      <line x1="10" y1="11" x2="10" y2="17" />
      <line x1="14" y1="11" x2="14" y2="17" />
    </svg>
  )
}

/* ─────────── register template modal ─────────── */

const FAMILY_OPTIONS: { value: TemplateFamily; label: string }[] = [
  { value: 'service', label: 'Service' },
  { value: 'function', label: 'Function (serverless)' },
  { value: 'batch', label: 'Batch job' },
  { value: 'website', label: 'Website / Frontend' },
  { value: 'library', label: 'Library' },
  { value: 'api', label: 'API' },
  { value: 'mobile', label: 'Mobile' },
  { value: 'data', label: 'Data / ML' },
  { value: 'docs', label: 'Documentation' },
  { value: 'infra', label: 'Infrastructure' },
]

const LANGUAGE_OPTIONS: TemplateLanguage[] = [
  'go',
  'java',
  'kotlin',
  'typescript',
  'javascript',
  'python',
  'rust',
  'scala',
  'swift',
  'shell',
  'hcl',
  'helm',
  'mixed',
]

type RegisterMode = 'url' | 'manual'

/**
 * "Register a template" — Backstage-style import flow.
 *
 *   Mode 1 · From URL
 *     The flagship Backstage path: paste a URL pointing to a `template.yaml`
 *     in the platform's Gitea, hit Import, and the BFF reads and parses the
 *     file (`GET /api/templates/import`). The form is pre-filled from it and
 *     the registered template keeps the file's real parameters and skeleton
 *     location. A link to any other host is not fetched; the form is then
 *     filled in from the link's text and the dialog says so.
 *
 *   Mode 2 · From scratch
 *     Quick form — title, description, family, language, owner, glyph.
 *     Backstage's `template.yaml` requires a lot of detail; this skips
 *     straight to a working template using sensible defaults.
 *
 * Either path produces a `CatalogTemplate` via `buildCustomTemplate()` and
 * persists it via `registerTemplate()`.
 */
function RegisterTemplateModal({
  open,
  onClose,
  onRegistered,
}: {
  open: boolean
  onClose(): void
  onRegistered(t: CatalogTemplate): void
}) {
  const [mode, setMode] = useState<RegisterMode>('url')
  const [url, setUrl] = useState('')
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [family, setFamily] = useState<TemplateFamily>('service')
  const [language, setLanguage] = useState<TemplateLanguage>('typescript')
  const [owner, setOwner] = useState('team-platform')
  const [glyph, setGlyph] = useState('')
  const [tags, setTags] = useState('')
  const [error, setError] = useState<string | null>(null)
  // The template the BFF read from the link; registering keeps its parameters.
  const [imported, setImported] = useState<CatalogTemplate | null>(null)
  const [importing, setImporting] = useState(false)
  const toast = useToast()
  const firstFieldRef = useRef<HTMLInputElement | null>(null)

  // Reset on open + autofocus the URL field for the fastest path.
  useEffect(() => {
    if (!open) return
    setMode('url')
    setUrl('')
    setTitle('')
    setDescription('')
    setFamily('service')
    setLanguage('typescript')
    setOwner('team-platform')
    setGlyph('')
    setTags('')
    setError(null)
    setImported(null)
    setImporting(false)
    requestAnimationFrame(() => firstFieldRef.current?.focus())
  }, [open])

  async function importFromUrl() {
    if (!url.trim() || importing) return
    setError(null)
    setImported(null)
    setImporting(true)
    const result = await importTemplateFromUrl(url.trim())
    setImporting(false)
    if (result.ok) {
      const t = result.template
      setImported(t)
      setTitle(t.title)
      setDescription(t.description)
      setFamily(t.family)
      setLanguage(t.language)
      setOwner(t.owner)
      setTags(t.tags.join(', '))
      setMode('manual')
      const fields = t.steps.reduce((n, s) => n + s.fields.length, 0)
      toast.success(`Read ${t.title}`, { description: `${fields} ${fields === 1 ? 'parameter' : 'parameters'} in ${t.steps.length} ${t.steps.length === 1 ? 'step' : 'steps'}.` })
      return
    }
    if (result.error !== 'unsupported_host' && result.error !== 'unavailable') {
      setError(IMPORT_ERROR_TEXT[result.error] ?? `Couldn’t read that file (${result.error}).`)
      return
    }
    // Not a link into the platform's Gitea (or no BFF): nothing was read.
    // Fill in from the link's own text and say so.
    try {
      const u = new URL(url.trim())
      const segments = u.pathname.split('/').filter(Boolean)
      const slug = segments
        .filter((s) => s !== 'blob' && s !== 'main' && s !== 'master' && !s.endsWith('.yaml'))
        .pop() || ''
      const friendly = slug
        .replace(/-template$|-templates$/, '')
        .replace(/-/g, ' ')
        .replace(/\b\w/g, (c) => c.toUpperCase()) || 'Imported template'
      setTitle((current) => current || friendly)
      setDescription(
        (current) =>
          current ||
          `Imported from ${u.hostname}${u.pathname.replace(/\/[^/]*$/, '')}.`,
      )
      if (slug.toLowerCase().includes('java')) setLanguage('java')
      else if (slug.toLowerCase().includes('go')) setLanguage('go')
      else if (slug.toLowerCase().includes('python')) setLanguage('python')
      if (slug.toLowerCase().includes('api')) setFamily('api')
      else if (slug.toLowerCase().includes('lib')) setFamily('library')
      else if (slug.toLowerCase().includes('infra') || slug.toLowerCase().includes('terra'))
        setFamily('infra')
      setMode('manual')
      toast.info('Filled in from the link, not the file', { description: 'Only files in the platform’s Gitea can be read. Check the fields before registering.' })
    } catch {
      setError('Couldn’t parse that URL — paste a full URL pointing to a template.yaml file.')
    }
  }

  function submit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    if (!title.trim()) {
      setError('Title is required.')
      return
    }
    if (!description.trim()) {
      setError('A short description helps your team find this template later.')
      return
    }
    const base = buildCustomTemplate({
      title,
      description,
      family,
      language,
      owner,
      glyph,
      tags: tags
        .split(',')
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean),
      sourceUrl: url.trim() || undefined,
    })
    // A template read from its file keeps what the file defines — the wizard's
    // steps, the scaffold location — under the details edited here. Its id is
    // the file's name unless a listed template already has it.
    const taken = imported && getTemplates().some((t) => t.id === imported.id && !isUserTemplate(t.id))
    const built: CatalogTemplate = imported
      ? {
        ...imported,
        id: taken ? `${imported.id}-imported` : imported.id,
        title: base.title,
        description: base.description,
        family: base.family,
        language: base.language,
        owner: base.owner,
        tags: base.tags,
        glyph: glyph.trim() || imported.glyph,
        source: 'user',
      }
      : base
    registerTemplate(built)
    onRegistered(built)
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      width="lg"
      branded
      title="Register a template"
      description="Bring your team’s scaffolding into the catalog. Import from a Git URL Backstage-style or build one from a few fields — both produce a real, runnable template."
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            size="sm"
            type="submit"
            form="register-template-form"
          >
            Register template
          </Button>
        </>
      }
    >
      <form id="register-template-form" onSubmit={submit} className="space-y-5">
        {/* Mode tabs. */}
        <div
          role="tablist"
          aria-label="Registration mode"
          className={segmentedTrackClass}
        >
          <ModeTab
            active={mode === 'url'}
            onClick={() => setMode('url')}
            label="From URL"
            sub="Backstage-style"
          />
          <ModeTab
            active={mode === 'manual'}
            onClick={() => setMode('manual')}
            label="From scratch"
            sub="Quick form"
          />
        </div>

        {mode === 'url' ? (
          <div className="rounded-xl border border-edge-default bg-surface-sunken/40 p-4">
            <FormField
              label="template.yaml URL"
              required
              hint="Backstage scaffolder.backstage.io/v1beta3 — paste a Git URL pointing at the file."
            >
              <div className="flex flex-col gap-2 sm:flex-row">
                <Input
                  ref={firstFieldRef}
                  type="url"
                  placeholder="https://gitea.example.com/team/templates/src/branch/main/template.yaml"
                  value={url}
                  onChange={(e) => {
                    setUrl(e.target.value)
                    setImported(null)
                  }}
                  className="flex-1"
                />
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={importFromUrl}
                  disabled={!url.trim()}
                  loading={importing}
                >
                  Import
                </Button>
              </div>
            </FormField>
            <p className="mt-3 text-[11px] text-content-muted">
              The file is read from the platform’s Gitea and the fields below are filled in
              from it. Check them, and edit anything before registering.
            </p>
          </div>
        ) : null}

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <FormField label="Title" required>
            <Input
              ref={mode === 'manual' ? firstFieldRef : undefined}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Java Spring Boot service"
              required
            />
          </FormField>

          <FormField label="Owner">
            <Input
              value={owner}
              onChange={(e) => setOwner(e.target.value)}
              placeholder="team-platform"
            />
          </FormField>

          <FormField label="Family">
            <Select
              value={family}
              onChange={(e) => setFamily(e.target.value as TemplateFamily)}
            >
              {FAMILY_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </Select>
          </FormField>

          <FormField label="Primary language">
            <Select
              value={language}
              onChange={(e) => setLanguage(e.target.value as TemplateLanguage)}
            >
              {LANGUAGE_OPTIONS.map((l) => (
                <option key={l} value={l}>
                  {LANGUAGE_LABEL[l]}
                </option>
              ))}
            </Select>
          </FormField>

          <FormField label="Glyph" hint="A short mark — 1–3 characters.">
            <Input
              value={glyph}
              onChange={(e) => setGlyph(e.target.value.slice(0, 3))}
              placeholder="JV"
              maxLength={3}
            />
          </FormField>

          <FormField label="Tags" hint="Comma-separated.">
            <Input
              value={tags}
              onChange={(e) => setTags(e.target.value)}
              placeholder="java, spring, recommended"
            />
          </FormField>
        </div>

        <FormField label="Description" required hint="One or two sentences — what does this template scaffold?">
          <Textarea
            rows={3}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="A production-ready Spring Boot service with health endpoints, OTel tracing, and a GitHub Actions CI baseline."
          />
        </FormField>

        {error ? (
          <div className="rounded-md bg-rose-50 dark:bg-rose-500/10 px-3 py-2 text-[12px] font-medium text-rose-700 dark:text-rose-300">
            {error}
          </div>
        ) : null}
      </form>
    </Modal>
  )
}

function ModeTab({
  active,
  onClick,
  label,
  sub,
}: {
  active: boolean
  onClick(): void
  label: string
  sub: string
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={segmentClass(active, { size: 'md', className: 'gap-2 text-[12px]' })}
    >
      <span>{label}</span>
      <span className="text-[10px] text-content-subtle">{sub}</span>
    </button>
  )
}
