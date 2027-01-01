import { type ReactNode, useMemo, useState } from 'react'
import {
  Button,
  EmptyState,
  FilterBar,
  Spinner,
  StatusBadge,
  type StatusKind,
  useToast,
} from '@adhar/shell-ui'
import { cn, formatRelative } from '@adhar/utils'
import { useFreight, usePromote, usePromotions, useStages } from '../data/delivery.ts'
import { promotionChain } from '../data/promotion-chain.ts'
import { useKargoProjectAccess } from '../data/access.ts'
import {
  type ApplicationReleases,
  buildReleases,
  groupReleasesByApplication,
  summariseReleases,
  type Release,
  type ReleaseContent,
} from '../data/releases.ts'

/**
 * Releases — every piece of freight, and how far through the chain it got.
 *
 * The page listed nothing on a platform with freight promoted through two
 * stages, because it built a row per *image* and this platform's warehouse
 * subscribes to a git repository. Freight carrying commits produced no rows,
 * and the page said releases appear once freight is promoted — which had
 * already happened twice.
 *
 * A release is a piece of freight. What it carries is its contents.
 *
 * Releases sit under their application (its Kargo warehouse), each with a
 * header that says what every stage of its chain holds right now — the
 * question "what is in prod for cart?" is answered without reading cards.
 */
export function Releases() {
  const stages = useStages()
  const freight = useFreight()
  const promotions = usePromotions()
  const promote = usePromote()
  const toast = useToast()

  const [search, setSearch] = useState('')
  const [appFilter, setAppFilter] = useState('')
  const [busy, setBusy] = useState<string | null>(null)

  const chain = useMemo(() => promotionChain(stages.data ?? []), [stages.data])
  const releases = useMemo(
    () => buildReleases(freight.data ?? [], stages.data ?? [], promotions.data ?? []),
    [freight.data, stages.data, promotions.data],
  )
  const summary = useMemo(() => summariseReleases(releases), [releases])
  // Promote is hidden in Kargo projects where RBAC does not allow it.
  const access = useKargoProjectAccess(releases.map((r) => r.project ?? ''))

  const visible = releases.filter((r) => {
    const q = search.trim().toLowerCase()
    if (!q) return true
    const hay = [r.id, r.alias, r.furthest, ...r.contents.map((c) => `${c.title} ${c.source} ${c.detail ?? ''}`)]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
    return hay.includes(q)
  })
  const groups = useMemo(() => groupReleasesByApplication(releases), [releases])
  const visibleIds = new Set(visible.map((r) => r.id))
  const shownGroups = groups
    .filter((g) => !appFilter || g.key === appFilter)
    .map((g) => ({ ...g, releases: g.releases.filter((r) => visibleIds.has(r.id)) }))
    .filter((g) => g.releases.length > 0)

  if (stages.isLoading || freight.isLoading) {
    return (
      <div className="flex items-center gap-2 rounded-xl border border-edge-default bg-surface-raised p-6 text-sm text-content-muted shadow-sm">
        <Spinner size={14} /> Loading releases…
      </div>
    )
  }
  if (freight.isError) {
    return (
      <EmptyState tone="error"
        title="Couldn't reach Kargo"
        description={freight.error instanceof Error ? freight.error.message : 'Unknown error listing freight.'}
        action={<Button size="sm" variant="secondary" onClick={() => freight.refetch()}>Retry</Button>}
      />
    )
  }
  if (releases.length === 0) {
    return (
      <EmptyState
        title="No releases yet"
        description="A release is a piece of Kargo freight — a commit, an image or a chart the warehouse has picked up. The warehouse has not produced any yet."
      />
    )
  }

  /**
   * The next stage that could take this release, if there is one — read off the
   * chain of the release's OWN project. Every project has its own dev/test/prod,
   * so one chain across all of them matched `dev` in whichever project came
   * first and offered a stage the release's project may not have.
   */
  const nextStage = (r: Release): string | undefined => {
    const own = promotionChain((stages.data ?? []).filter((s) => s.project === r.project))
    if (!r.furthest) return own[0]?.stage.name
    const link = own.find((l) => l.stage.name === r.furthest)
    return link?.downstream[0]
  }

  const doPromote = async (r: Release, stage: string) => {
    setBusy(r.id)
    try {
      await promote.mutateAsync({ stage, freight: r.id, project: r.project })
      toast.success(`Promotion of ${r.alias ?? r.short} to ${stage} requested`)
    } catch (e) {
      toast.error(`Could not promote ${r.alias ?? r.short} to ${stage}`, { description: e instanceof Error ? e.message : String(e) })
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="Releases" value={summary.total} hint="freight produced" />
        <Stat
          label="At the end of the chain"
          value={summary.atEnd}
          // One chain's last stage only while there is one project: each project ends where its own chain does.
          hint={!chain.length ? '—' : new Set(chain.map((l) => l.stage.project)).size > 1 ? 'reached the last stage of its chain' : `reached ${chain[chain.length - 1].stage.name}`}
          tone={summary.atEnd ? 'healthy' : undefined}
        />
        <Stat label="In flight" value={summary.inFlight} hint="promoted, still travelling" tone={summary.inFlight ? 'progressing' : undefined} />
        <Stat label="Never promoted" value={summary.unpromoted} hint="built, no stage holds it" tone={summary.unpromoted ? 'degraded' : undefined} />
      </div>

      <FilterBar
        search={{ value: search, onChange: setSearch, placeholder: 'Search alias, commit, image or stage…', label: 'Search releases' }}
        facets={groups.length > 1
          ? [{
            id: 'app',
            label: 'Application',
            kind: 'single',
            options: groups.map((g) => ({ value: g.key, label: `${g.app} · ${g.project}`, count: g.releases.length })),
          }]
          : []}
        values={appFilter ? { app: [appFilter] } : {}}
        onValuesChange={(next) => setAppFilter(next.app?.[0] ?? '')}
        summary={`${shownGroups.reduce((n, g) => n + g.releases.length, 0)} release${shownGroups.reduce((n, g) => n + g.releases.length, 0) === 1 ? '' : 's'}`}
      />

      {shownGroups.length === 0 ? (
        <EmptyState compact title="No matching releases" description="Relax the search or pick another application." />
      ) : (
        <div className="space-y-4">
          {shownGroups.map((g) => (
            <ApplicationGroup
              key={g.key}
              group={g}
              // Searching or filtering to one app opens everything that matched.
              expandAll={Boolean(search.trim()) || Boolean(appFilter)}
              renderRelease={(r) => (
                <ReleaseCard
                  key={r.id}
                  release={r}
                  next={access.canPromote(r.project) ? nextStage(r) : undefined}
                  busy={busy === r.id}
                  disabled={busy !== null}
                  onPromote={(stage) => doPromote(r, stage)}
                />
              )}
            />
          ))}
        </div>
      )}
    </div>
  )
}

/** Releases shown per application before "Show all". */
const COLLAPSED_RELEASES = 5

/**
 * One application: a header with its chain (what each stage holds now) and
 * its releases, newest first, beneath it.
 */
function ApplicationGroup({ group: g, expandAll, renderRelease }: {
  group: ApplicationReleases
  expandAll: boolean
  renderRelease(r: Release): ReactNode
}) {
  const [open, setOpen] = useState(true)
  const [all, setAll] = useState(false)
  const list = expandAll || all ? g.releases : g.releases.slice(0, COLLAPSED_RELEASES)
  const hidden = g.releases.length - list.length
  return (
    // One card per application: the chain on top, its releases as rows beneath.
    // They used to be cards hung off a rule under a header card.
    <section aria-label={`Releases of ${g.app}`} className="overflow-hidden rounded-xl border border-edge-default bg-surface-raised">
      <div className="px-4 py-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <button
            type="button"
            onClick={() => setOpen((o) => !o)}
            aria-expanded={open}
            className="flex min-w-0 items-center gap-2 text-left"
          >
            <svg viewBox="0 0 20 20" className={cn('h-4 w-4 shrink-0 text-content-subtle transition-transform', open && 'rotate-90')} aria-hidden>
              <path d="M7 5l6 5-6 5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span className="truncate text-[15px] font-semibold text-content">{g.app}</span>
          </button>
          <span className="rounded-full bg-surface-sunken px-2 py-0.5 text-[11px] text-content-muted">project {g.project}</span>
          <span className="text-[11px] text-content-subtle">
            {g.summary.total} release{g.summary.total === 1 ? '' : 's'}
            {g.summary.inFlight ? ` · ${g.summary.inFlight} in flight` : ''}
            {g.summary.unpromoted ? ` · ${g.summary.unpromoted} never promoted` : ''}
            {g.lastActivity ? ` · active ${formatRelative(g.lastActivity)}` : ''}
          </span>
        </div>
        {g.stages.length ? (
          <div className="mt-2.5 flex flex-wrap items-stretch gap-1.5">
            {g.stages.map((s, i) => (
              <span key={s.name} className="flex items-center gap-1.5">
                {i > 0 ? <span aria-hidden className="text-content-subtle">→</span> : null}
                <span
                  className={cn(
                    'inline-flex min-w-0 flex-col rounded-lg px-2.5 py-1',
                    s.release ? 'bg-emerald-50 dark:bg-emerald-500/10' : 'bg-surface-sunken',
                  )}
                  title={s.release ? `${s.name} holds ${s.release.alias ?? s.release.short}` : `${s.name} holds no release of ${g.app}`}
                >
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-content-subtle">{s.name}</span>
                  <span className={cn('max-w-40 truncate text-[12px] font-medium', s.release ? 'text-emerald-800 dark:text-emerald-200' : 'text-content-subtle')}>
                    {s.release ? s.release.alias ?? s.release.short : '—'}
                  </span>
                </span>
              </span>
            ))}
          </div>
        ) : null}
      </div>
      {open ? (
        <div className="divide-y divide-edge-subtle border-t border-edge-subtle">
          {list.map(renderRelease)}
          {hidden > 0 ? (
            <div className="px-4 py-2">
              <Button size="xs" variant="ghost" onClick={() => setAll(true)}>
                Show all {g.releases.length} releases
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}

function ReleaseCard({
  release: r,
  next,
  busy,
  disabled,
  onPromote,
}: {
  release: Release
  next?: string
  busy: boolean
  disabled: boolean
  onPromote(stage: string): void
}) {
  // A promotion moves this freight onto a live stage; the first click arms it.
  const [armed, setArmed] = useState(false)
  return (
    <div className="px-4 py-3.5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              {/* Kargo's generated alias is what people say out loud; the id is
                  what they paste into a command. Both, in that order. */}
              <span className="text-[14px] font-semibold text-content">{r.alias ?? r.short}</span>
              <code className="rounded bg-surface-sunken px-1.5 py-0.5 font-mono text-[11px] text-content-muted" title={r.id}>
                {r.short}
              </code>
              {r.atEnd ? <StatusBadge kind="healthy">At {r.furthest}</StatusBadge> : null}
              {r.unpromoted ? <StatusBadge kind="unknown">Never promoted</StatusBadge> : null}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-content-subtle">
              {r.warehouse ? <span>warehouse {r.warehouse}</span> : null}
              <span>discovered {formatRelative(r.created)}</span>
              {r.lastPromotedAt ? <span>· last promoted {formatRelative(r.lastPromotedAt)}</span> : null}
            </div>
          </div>
          {next ? (
            <Button
              size="sm"
              variant={armed ? 'primary' : undefined}
              onBlur={() => setArmed(false)}
              onClick={() => {
                if (!armed) return setArmed(true)
                setArmed(false)
                onPromote(next)
              }}
              loading={busy}
              disabled={disabled}
            >
              {armed ? `Confirm promote to ${next}` : `Promote to ${next}`}
            </Button>
          ) : null}
        </div>

        {r.contents.length ? (
          <ul className="mt-2.5 space-y-1.5">
            {r.contents.map((c, i) => <ContentRow key={`${c.kind}:${c.title}:${i}`} content={c} />)}
          </ul>
        ) : (
          <p className="mt-3 text-[12px] text-content-subtle">
            This freight carries no commits, images or charts yet.
          </p>
        )}

        {r.stages.length ? <StageTrail release={r} /> : null}
    </div>
  )
}

const KIND_LABEL: Record<ReleaseContent['kind'], string> = {
  commit: 'commit',
  image: 'image',
  chart: 'chart',
}

function ContentRow({ content: c }: { content: ReleaseContent }) {
  return (
    <li className="flex items-start gap-2">
      <span className="mt-0.5 w-14 shrink-0 text-[10px] font-semibold uppercase tracking-wider text-content-subtle">
        {KIND_LABEL[c.kind]}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-baseline gap-x-2">
          <code className="max-w-full truncate bg-transparent px-0 font-mono text-[12px] font-medium text-content" title={c.title}>{c.title}</code>
          <span className="truncate text-[11px] text-content-muted">{c.source}</span>
          {c.branch ? <span className="text-[11px] text-content-subtle">@ {c.branch}</span> : null}
        </span>
        {c.detail ? (
          <span className="mt-0.5 block truncate text-[11px] text-content-muted" title={c.detail}>
            {c.detail}
          </span>
        ) : null}
      </span>
    </li>
  )
}

/**
 * How far this release travelled, drawn as the chain itself. Reading the
 * promotion order off the card is the question the page exists to answer.
 */
function StageTrail({ release: r }: { release: Release }) {
  return (
    <div className="mt-3 flex flex-wrap items-center gap-1.5">
      {r.stages.map((s, i) => (
        <span key={s.name} className="flex items-center gap-1.5">
          {i > 0 ? <span aria-hidden className="text-content-subtle">→</span> : null}
          <span
            title={s.promotedAt ? `promoted ${new Date(s.promotedAt).toLocaleString()}` : undefined}
            className={cn(
              'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium',
              s.current
                ? 'bg-emerald-50 text-emerald-800 dark:bg-emerald-500/10 dark:text-emerald-300'
                : 'bg-surface-sunken text-content-subtle',
            )}
          >
            {s.name}
            {s.verified ? <span title="Verified by Kargo" aria-label="verified">✓</span> : null}
            {s.approved ? <span title="Manually approved" aria-label="approved">★</span> : null}
          </span>
        </span>
      ))}
    </div>
  )
}

function Stat({
  label,
  value,
  hint,
  tone,
}: {
  label: string
  value: number | string
  hint?: string
  tone?: StatusKind
}) {
  const toneText: Partial<Record<StatusKind, string>> = {
    healthy: 'text-emerald-600 dark:text-emerald-300',
    degraded: 'text-amber-600 dark:text-amber-300',
    progressing: 'text-indigo-600 dark:text-indigo-300',
  }
  return (
    <div className="rounded-xl border border-edge-default bg-surface-raised px-3.5 py-3">
      <div className="text-[10px] font-semibold uppercase tracking-wider text-content-subtle">{label}</div>
      <div className={cn('mt-1 text-2xl font-semibold leading-none tabular-nums', tone ? toneText[tone] ?? 'text-content' : 'text-content')}>
        {value}
      </div>
      {hint ? <div className="mt-1 truncate text-[11px] text-content-subtle">{hint}</div> : null}
    </div>
  )
}

export default Releases
