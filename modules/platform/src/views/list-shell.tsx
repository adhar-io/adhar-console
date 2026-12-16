import type { ReactNode } from 'react'
import { cn } from '@adhar/utils'
import { Button, EmptyState, PageActions, Spinner } from '@adhar/shell-ui'

/**
 * Headlamp-style toolbar wrapping any resource list. Provides:
 *
 *   ┌──────────────────────────────────────────────────────────────────┐
 *   │ [Title]  N visible / M total                    [search] [filters]│
 *   ├──────────────────────────────────────────────────────────────────┤
 *   │ <DataTable> (or any list body)                                   │
 *   └──────────────────────────────────────────────────────────────────┘
 *
 * - `search` is controlled — the parent owns the value.
 * - `filters` is a slot for status pills (or any inline filter UI).
 * - `onRefresh` shows a manual refresh button; while a refetch is in flight,
 *   the spinner replaces the icon. (House rule: no "updated Xs ago" chrome —
 *   lists are watch-fed, so freshness is the default, not a status.)
 * - Refresh and `actions` are the page's actions: they are drawn in the page
 *   header's top-right corner (`PageActions`), not in this toolbar.
 * - `error` is the list's failure. With nothing read yet the body becomes a
 *   "couldn't list" state with a retry, so a failed read never paints the
 *   view's own "No pods" empty state — the two are different facts.
 */
export interface ListShellProps {
  title?: string
  /** Total count of rows in the underlying dataset (pre-filter). */
  total: number
  /** Visible count after filters/search are applied. */
  visible?: number
  loading?: boolean
  /** The list's error, if the read failed. Only shown while there are no rows. */
  error?: unknown
  /** True while a background refetch is happening. */
  isFetching?: boolean
  /** @deprecated Ignored — the "updated Xs ago" chip was removed (house rule). */
  lastUpdatedAt?: number
  onRefresh?(): void
  search: string
  onSearchChange(q: string): void
  searchPlaceholder?: string
  /** Status / type / labels — rendered between search and refresh. */
  filters?: ReactNode
  /** Page actions (e.g. "Create") — shown in the page header, after Refresh. */
  actions?: ReactNode
  /** Subtitle / caption shown beneath the title. */
  caption?: ReactNode
  children: ReactNode
}

export function ListShell({
  title,
  total,
  visible,
  loading = false,
  error,
  isFetching = false,
  onRefresh,
  search,
  onSearchChange,
  searchPlaceholder = 'Search by name…',
  filters,
  actions,
  caption,
  children,
}: ListShellProps) {
  const isFiltered = visible !== undefined && visible !== total
  // Nothing has been read yet: a count of 0 would be a claim we can't back.
  const failed = Boolean(error) && total === 0 && !loading
  const unread = failed || (loading && total === 0)
  return (
    // The toolbar and the grid under it are one surface: when the body is a
    // table, the toolbar becomes that table's header strip — its bottom
    // corners square off, the table's top corners and top border go, and the
    // gap closes. Any other body (an error, a card grid) keeps the gap and the
    // toolbar stays a rounded bar of its own.
    <div
      data-slot="list-shell"
      className="flex flex-col gap-3 [&>[data-list-toolbar]+[data-table-frame]]:-mt-3 [&>[data-list-toolbar]+[data-table-frame]]:rounded-t-none [&>[data-list-toolbar]+[data-table-frame]]:border-t-0"
    >
      <div
        data-list-toolbar=""
        className="flex flex-wrap items-center gap-2 rounded-xl border border-edge-default bg-surface-raised px-3 py-2 shadow-sm has-[+[data-table-frame]]:rounded-b-none has-[+[data-table-frame]]:border-b-edge-subtle"
      >
        {title ? (
          <div className="order-1 mr-2 flex min-w-0 items-baseline gap-2 sm:order-none">
            <span className="truncate text-sm font-semibold text-content" title={title}>{title}</span>
            {unread ? null : (
              <span className="font-mono text-[11px] tabular-nums text-content-subtle">
                {isFiltered ? `${visible} / ${total}` : total}
              </span>
            )}
            {caption ? <span className="hidden text-[11px] text-content-subtle md:inline">· {caption}</span> : null}
          </div>
        ) : null}

        <div className="relative order-3 flex w-full items-center sm:order-none sm:w-72">
          <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-content-subtle">
            <SearchGlyph />
          </span>
          <input
            type="search"
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder={searchPlaceholder}
            className={cn(
              'h-8 w-full rounded-lg border border-edge-default bg-surface-raised pl-8 pr-7 text-sm text-content placeholder:text-content-subtle',
              'focus:border-brand-400 focus:outline-none focus:ring-2 focus:ring-brand-400/20',
            )}
          />
          {search ? (
            <button
              type="button"
              onClick={() => onSearchChange('')}
              aria-label="Clear search"
              className="absolute right-1 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-content-subtle hover:bg-surface-sunken hover:text-content focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40"
            >
              <ClearGlyph />
            </button>
          ) : null}
        </div>

        {filters ? <div className="order-4 flex flex-wrap items-center gap-1.5 sm:order-none">{filters}</div> : null}

      </div>
      <PageActions>
        {onRefresh ? (
          // `order-first`: a view above this list may send its own actions to
          // the header too; Refresh stays ahead of them whichever mounts first.
          <Button
            variant="secondary"
            onClick={onRefresh}
            disabled={loading}
            leading={isFetching ? <Spinner size={14} /> : <RefreshGlyph />}
            className="order-first"
          >
            Refresh
          </Button>
        ) : null}
        {actions}
      </PageActions>
      {failed ? <ListError title={title ? `Couldn't list ${title}` : "Couldn't load this list"} error={error} onRetry={onRefresh} /> : children}
    </div>
  )
}

/**
 * The "this failed to load" state for a list or panel — rose tile, the
 * server's message, and a retry. Distinct from an empty state on purpose.
 */
export function ListError({
  title,
  error,
  onRetry,
  compact,
}: {
  title: string
  error?: unknown
  onRetry?(): void
  compact?: boolean
}) {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : undefined
  return (
    <EmptyState
      tone="error"
      compact={compact}
      title={title}
      description={message || 'The request failed. This is usually temporary.'}
      action={onRetry ? <Button size="sm" onClick={onRetry}>Try again</Button> : undefined}
    />
  )
}

/**
 * The empty body of a list. A search that matches nothing is not the same fact
 * as a scope with nothing in it, so it gets its own title and a way out.
 */
export function ListEmpty({
  what,
  search,
  onClearSearch,
  hint,
}: {
  /** Plural, lower-case noun — "deployments". */
  what: string
  search?: string
  onClearSearch?(): void
  /** One line for the genuinely-empty case: why, and what makes rows appear. */
  hint?: ReactNode
}) {
  const q = search?.trim()
  if (q) {
    return (
      <EmptyState
        title={`No ${what} match “${q}”`}
        description="Check the spelling, or clear the search to see everything in scope."
        action={onClearSearch ? <Button size="sm" onClick={onClearSearch}>Clear search</Button> : undefined}
      />
    )
  }
  return <EmptyState title={`No ${what}`} description={hint} />
}

/** "namespace "x"" or the cluster-wide phrase — for empty-state copy. */
export function scopeLabel(namespace?: string): string {
  return namespace ? `namespace “${namespace}”` : 'the namespaces you can see'
}

/* ─────────────── status filter pill set ─────────────── */

export interface FilterPill<T extends string> {
  value: T
  label: string
  count?: number
  tone?: 'emerald' | 'amber' | 'rose' | 'sky' | 'violet' | 'slate'
}

const PILL_TONE: Record<NonNullable<FilterPill<string>['tone']>, string> = {
  emerald: 'bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 ring-transparent',
  amber: 'bg-amber-50 dark:bg-amber-500/10 text-amber-700 dark:text-amber-300 ring-transparent',
  rose: 'bg-rose-50 dark:bg-rose-500/10 text-rose-700 dark:text-rose-300 ring-transparent',
  sky: 'bg-sky-50 dark:bg-sky-500/10 text-sky-700 dark:text-sky-300 ring-transparent',
  violet: 'bg-violet-50 dark:bg-violet-500/10 text-violet-700 dark:text-violet-300 ring-transparent',
  slate: 'bg-surface-sunken text-content ring-edge-default',
}

export function StatusFilterPills<T extends string>({
  value,
  onChange,
  pills,
  allowAll = true,
}: {
  value: T | 'all'
  onChange(next: T | 'all'): void
  pills: FilterPill<T>[]
  allowAll?: boolean
}) {
  const items: Array<FilterPill<T> | { value: 'all'; label: string; count?: number; tone?: undefined }> =
    allowAll
      ? [{ value: 'all', label: 'All', count: pills.reduce((s, p) => s + (p.count ?? 0), 0) }, ...pills]
      : pills
  return (
    <div className="flex flex-wrap items-center gap-1 rounded-lg border border-edge-default bg-surface-raised p-0.5">
      {items.map((p) => {
        const on = value === p.value
        const tone = on && p.tone ? PILL_TONE[p.tone] : ''
        return (
          <button
            key={p.value}
            type="button"
            onClick={() => onChange(p.value as T | 'all')}
            className={cn(
              'inline-flex min-h-7 items-center gap-1.5 rounded-md px-2 py-1 text-[11px] font-medium transition-colors pointer-coarse:min-h-9 pointer-coarse:px-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40',
              on
                ? p.tone
                  ? `ring-1 ring-inset ${tone}`
                  : 'bg-brand-50 dark:bg-brand-500/10 text-brand-700 dark:text-brand-300'
                : 'text-content-muted hover:bg-surface-sunken hover:text-content',
            )}
          >
            <span>{p.label}</span>
            {typeof p.count === 'number' ? (
              <span className="font-mono tabular-nums opacity-70">{p.count}</span>
            ) : null}
          </button>
        )
      })}
    </div>
  )
}

function SearchGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="11" cy="11" r="7" />
      <path d="m21 21-4.35-4.35" />
    </svg>
  )
}

function ClearGlyph() {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  )
}

function RefreshGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M21 12a9 9 0 1 1-3-6.7L21 8" />
      <path d="M21 3v5h-5" />
    </svg>
  )
}

/** Helper — case-insensitive substring + label fuzzy match for resource lists. */
export function matchesSearch(haystack: string | undefined, q: string): boolean {
  if (!q) return true
  if (!haystack) return false
  return haystack.toLowerCase().includes(q.trim().toLowerCase())
}
