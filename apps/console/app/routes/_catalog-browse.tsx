import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { workloadNameOf } from '../data/workload-name.ts'
import { createPortal } from 'react-dom'
import { Link, useNavigate } from '@tanstack/react-router'
import { PENDING_USER, useOptionalSession } from '@adhar/auth'
import {
  BarChart,
  Button,
  Can,
  Card,
  CONSOLE_PERMISSIONS,
  DonutGauge,
  CardBody,
  DrawerWidenButton,
  CardHeader,
  EmptyState,
  Field as FormField,
  Input,
  Modal,
  Select,
  Skeleton,
  Spinner,
  StatusBadge,
  type StatusKind,
  Tabs,
  type TabDef,
  Textarea,
  useAi,
  useDrawerWidth,
  usePublicBaseDomain,
  usePublicUrl,
  useToast,
  toolForInternalHost,
  useToolPublicUrl,
} from '@adhar/shell-ui'
import { cn } from '@adhar/utils'
import { EntityMetrics, EntitySparklines, MonitorButton, useGrafanaMonitorUrl, type RangeId } from '~/components/entity-observability.tsx'
import {
  type Entity,
  type EntityKind,
  type EntityMetadata,
  type EntityOrigin,
  entityRef,
  findEntity,
  KIND_LABEL,
  type Lifecycle,
  LIFECYCLE_TONE,
  parseRef,
  useCatalog,
  useRegisterEntity,
} from '~/data/catalog.ts'
import { parseApiDefinition, type ParsedApi } from '~/data/catalog-live.ts'
import {
  deriveDeployment,
  type EntityDeployment,
  useDeploymentIndex,
  useEntityDeployment,
  repoUrlFromDeployment,
  withRepoLink,
  workloadNamespace,
} from '~/data/catalog-deployment.ts'
import { type EntityRoute, routeLabel, useEntityRoutes } from '~/data/catalog-routes.ts'
import { CatalogDeploymentTab, DeployFrequencyCard } from '~/components/catalog-deployment-tab.tsx'
import { type DocPage, editUrl, headingOf, rawBase, useDocPage, useDocsPages, useDocsSource, useRepoApiSpec, useRepoTechStack } from '~/data/catalog-docs.ts'
import { parseApiSpecText, swaggerUiPath } from '~/data/catalog-api-spec.ts'
import { ApiSpecHighlight, type ApiSpecLinks, ApiSpecTab } from './_catalog-api-spec.tsx'
import {
  genericTags,
  TECH_GROUP_LABEL,
  TECH_GROUP_ORDER,
  TECH_PILL,
  type TechBadge,
  techStack,
  withRepoTech,
} from '~/data/catalog-tech-badges.ts'
import { TechStackTab } from '~/components/catalog-tech-stack.tsx'
import { CatalogEmpty } from '~/components/catalog-empty.tsx'
import { useCompositionRoots } from '~/data/catalog-composition.ts'
import { compositionBadge } from './_catalog-composition.tsx'
import { RawTab } from './_catalog-raw.tsx'
import { ResourcesTab } from './_catalog-resources.tsx'
import { drawerTabAlias } from '~/data/catalog-resources-model.ts'
import { CatalogDeleteDialog, useEntityDeleteMode } from '~/components/catalog-delete-app.tsx'
import { loadGiteaTemplates } from '~/data/catalog-templates.ts'
import { isHttpUrl } from '~/data/safe-url.ts'
import { isBrowsableUrl, repairLinkUrl, tidyLinks, type TidyLinksOptions } from '~/data/entity-links.ts'
import {
  CATEGORY_LABEL,
  type Check,
  CHECK_CATEGORIES,
  type Grade,
  type Scorecard,
  scoreEntity,
} from '~/data/scorecard.ts'
import type { CatalogSearch } from './catalog.tsx'
import {
  isStarred,
  pushRecentlyViewed,
  toggleStar,
  useRecentlyViewed,
  useStars,
} from '~/data/catalog-prefs.ts'

/**
 * Service Catalog — homepage-style fresh layout.
 *
 *   ┌─ Header: title + search + actions ────────────────────────────────┐
 *   │ ─ Spotlight: 3 featured Systems ─                                 │
 *   │ ─ Browse by Domain ─                                              │
 *   │ ─ Teams overview ─                                                │
 *   │ ─ Browse all (filterable grid) ─                                  │
 *   └────────────────────────────────────────────────────────────────────┘
 *
 * The drawer remains the canonical detail view — every entity card / chip
 * opens it, preserving the dependency-graph navigation flow.
 */

type SearchState = CatalogSearch

type QuickFilter = 'all' | 'starred' | 'production' | 'recent' | 'attention' | 'mine'
type ViewMode = 'grid' | 'table' | 'compact'
type SortKey = 'name' | 'recent' | 'lifecycle' | 'score'
/** How the grid is sectioned. `none` is one flat grid. */
type GroupKey = 'none' | 'system' | 'owner' | 'kind' | 'lifecycle'
type Tristate = null | true | false

interface FilterState {
  kinds: Set<EntityKind>
  lifecycles: Set<Lifecycle>
  owner: string
  system: string
  tags: Set<string>
  quick: QuickFilter
  hasOwner: Tristate
  hasDocs: Tristate
  hasRunbook: Tristate
}

function emptyFilter(initial: { kind?: EntityKind | undefined } = {}): FilterState {
  return {
    kinds: initial.kind ? new Set([initial.kind]) : new Set(),
    lifecycles: new Set(),
    owner: 'all',
    system: 'all',
    tags: new Set(),
    quick: 'all',
    hasOwner: null,
    hasDocs: null,
    hasRunbook: null,
  }
}

/* ─────────── URL <-> filter mapping (shareable / back-button-friendly) ─────────── */

const csv = (v: string | undefined): string[] =>
  v
    ? v
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean)
    : []
const triFromStr = (v: 'yes' | 'no' | undefined): Tristate =>
  v === 'yes' ? true : v === 'no' ? false : null
const triToStr = (v: Tristate): 'yes' | 'no' | undefined =>
  v === true ? 'yes' : v === false ? 'no' : undefined

function filterFromSearch(search: SearchState): FilterState {
  return {
    kinds: new Set(csv(search.kind) as EntityKind[]),
    lifecycles: new Set(csv(search.lifecycle) as Lifecycle[]),
    owner: search.owner ?? 'all',
    system: search.system ?? 'all',
    tags: new Set(csv(search.tags)),
    quick: (search.quick as QuickFilter | undefined) ?? 'all',
    hasOwner: triFromStr(search.ho),
    hasDocs: triFromStr(search.hd),
    hasRunbook: triFromStr(search.hr),
  }
}

/** The subset of search params owned by the filter panel (view/sort/q untouched). */
function searchFromFilter(f: FilterState): Partial<SearchState> {
  return {
    kind: f.kinds.size ? Array.from(f.kinds).join(',') : undefined,
    lifecycle: f.lifecycles.size ? Array.from(f.lifecycles).join(',') : undefined,
    owner: f.owner !== 'all' ? f.owner : undefined,
    system: f.system !== 'all' ? f.system : undefined,
    tags: f.tags.size ? Array.from(f.tags).join(',') : undefined,
    quick: f.quick !== 'all' ? (f.quick as SearchState['quick']) : undefined,
    ho: triToStr(f.hasOwner),
    hd: triToStr(f.hasDocs),
    hr: triToStr(f.hasRunbook),
  }
}

/* ─────────── "owned by me" resolution ─────────── */

function computeMyOwnerRefs(list: Entity[], user: { email?: string; name?: string }): Set<string> {
  const refs = new Set<string>()
  const email = user.email?.toLowerCase()
  const localPart = email?.split('@')[0]
  const name = user.name?.toLowerCase()
  for (const e of list) {
    if (e.kind !== 'User') continue
    const matches =
      (email && e.spec.email?.toLowerCase() === email) ||
      (localPart && e.metadata.name.toLowerCase() === localPart) ||
      (name && (e.metadata.title ?? '').toLowerCase() === name)
    if (matches) refs.add(entityRef(e))
  }
  // Any group I'm a member of counts as "mine" too.
  for (const g of list) {
    if (g.kind !== 'Group') continue
    if ((g.spec.members ?? []).some((m) => refs.has(m))) refs.add(entityRef(g))
  }
  return refs
}

function isOwnedByMe(e: Entity, mine: Set<string>): boolean {
  return Boolean(e.spec.owner && mine.has(e.spec.owner))
}

function activeFilterCount(f: FilterState): number {
  return (
    (f.kinds.size > 0 ? 1 : 0) +
    (f.lifecycles.size > 0 ? 1 : 0) +
    (f.owner !== 'all' ? 1 : 0) +
    (f.system !== 'all' ? 1 : 0) +
    (f.tags.size > 0 ? 1 : 0) +
    (f.quick !== 'all' ? 1 : 0) +
    (f.hasOwner !== null ? 1 : 0) +
    (f.hasDocs !== null ? 1 : 0) +
    (f.hasRunbook !== null ? 1 : 0)
  )
}

/** Annotations that carry a URL a person will click. */
const URL_ANNOTATIONS = [
  'adhar.io/source-repo',
  'adhar.io/git-repo',
  'backstage.io/source-location',
  'adhar.io/docs',
  'backstage.io/techdocs-ref',
  'adhar.io/dashboard',
  'backstage.io/dashboard',
  'adhar.io/grafana-dashboard',
  'adhar.io/runbook',
  'backstage.io/runbook',
  'adhar.io/ci-pipeline',
  'adhar.io/ci',
]

/**
 * Every link on an entity, made openable, ONCE — here, where the list enters
 * the page. Live entities carry the hosts the BFF used to reach Gitea,
 * Grafana or Argo (`gitea-http.adhar-system.svc…`), and each card, header,
 * tab and widget used to be one more place a dead link could leak from.
 * Returns the same object when nothing changed so memoised consumers hold.
 */
function publicizeEntity(e: Entity, opts: TidyLinksOptions): Entity {
  // Links are user-authored data (`catalog-info.yaml`, Register form) merged
  // from several sources: `tidyLinks` drops anything that is not plain web
  // navigation (`javascript:` etc.), template placeholders and laptop
  // defaults, moves stale/in-cluster hosts to public ones, and folds the same
  // repository reached two ways into one link — here, once, rather than in
  // every card/tab that renders one.
  const links = tidyLinks(e.metadata.links, opts)
  const linksChanged = links !== (e.metadata.links ?? links)
  let changed = linksChanged
  const ann = e.metadata.annotations
  let annotations = ann
  if (ann) {
    for (const key of URL_ANNOTATIONS) {
      const raw = ann[key]
      if (!raw) continue
      // `url:https://…` is Backstage's prefixed form; keep the prefix.
      const m = /^(url:\s*)?(https?:\/\/\S+)$/i.exec(raw.trim())
      if (!m) continue
      const next = repairLinkUrl(m[2], opts) ?? m[2]
      if (next !== m[2]) {
        if (annotations === ann) annotations = { ...ann }
        annotations![key] = `${m[1] ?? ''}${next}`
        changed = true
      }
    }
  }
  if (!changed) return e
  return {
    ...e,
    metadata: { ...e.metadata, ...(linksChanged ? { links } : {}), ...(annotations !== ann ? { annotations } : {}) },
  }
}

export function CatalogBrowse({ search }: { search: SearchState }) {
  const q = useCatalog()
  const pub = usePublicUrl()
  const baseDomain = usePublicBaseDomain()
  const list = useMemo(
    () => (q.data ?? []).map((e) => publicizeEntity(e, { pub, baseDomain, toolFor: toolForInternalHost })),
    [q.data, pub, baseDomain],
  )
  const stars = useStars()
  const recents = useRecentlyViewed()
  const user = useOptionalSession()?.user ?? PENDING_USER
  const navigate = useNavigate()
  const searchInputRef = useRef<HTMLInputElement>(null)
  // Which tab the drawer should open on — a card's menu can jump straight
  // to Deployment or Scorecard. WHICH entity is open lives in the URL
  // (`?entity=`), so a drawer can be linked to and Back closes it.
  // A deep link (`?entity=…&tab=deploy`, e.g. from a scorecard fix) seeds it.
  const [drawerTab, setDrawerTab] = useState<DrawerTab | undefined>(search.tab as DrawerTab | undefined)
  const [text, setText] = useState<string>(search.q ?? '')

  // Filter / view / sort are derived from the URL so the state is shareable and
  // survives back/forward navigation.
  const filter = useMemo(() => filterFromSearch(search), [search])
  const view: ViewMode = search.view ?? 'grid'
  const sort: SortKey = search.sort ?? 'name'
  const group: GroupKey = search.group ?? 'none'
  const [registerOpen, setRegisterOpen] = useState(false)
  // The entity a Delete was asked for — from a card's menu or the drawer.
  const [deleting, setDeleting] = useState<Entity | null>(null)

  const patchSearch = useCallback(
    (patch: Partial<SearchState>, opts?: { replace?: boolean }) => {
      void navigate({
        to: '/catalog',
        // Unscoped `useNavigate` widens `prev` to the union of all route
        // searches; we only ever touch /catalog's keys, so cast the reducer.
        search: ((prev: SearchState) => ({ ...prev, ...patch })) as never,
        replace: opts?.replace ?? false,
      })
    },
    [navigate],
  )
  const setFilter = useCallback(
    (next: FilterState) => patchSearch(searchFromFilter(next)),
    [patchSearch],
  )
  const setView = useCallback(
    (v: ViewMode) => patchSearch({ view: v === 'grid' ? undefined : v }),
    [patchSearch],
  )
  const setSort = useCallback(
    (s: SortKey) => patchSearch({ sort: s === 'name' ? undefined : s }),
    [patchSearch],
  )
  const setGroup = useCallback(
    (g: GroupKey) => patchSearch({ group: g === 'none' ? undefined : g }),
    [patchSearch],
  )

  // Keep the local search box responsive; debounce the push into the URL so a
  // keystroke doesn't create a history entry per character.
  const searchQRef = useRef(search.q)
  searchQRef.current = search.q
  // Adopt the URL value only when it really differs from what is typed: the
  // debounced push below writes `text.trim()`, and echoing that back stripped
  // a trailing space mid-word and could replace newer keystrokes.
  useEffect(() => {
    const q = search.q ?? ''
    setText((cur) => (cur.trim() === q ? cur : q))
  }, [search.q])
  useEffect(() => {
    const h = setTimeout(() => {
      const next = text.trim() || undefined
      if (next !== (searchQRef.current ?? undefined)) {
        void navigate({
          to: '/catalog',
          search: ((prev: SearchState) => ({ ...prev, q: next })) as never,
          replace: true,
        })
      }
    }, 300)
    return () => clearTimeout(h)
  }, [text, navigate])

  // `/` focuses the search input. Skip when typing in another field/editor.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return
      const t = e.target as HTMLElement | null
      const tag = t?.tagName?.toLowerCase()
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || t?.isContentEditable) return
      e.preventDefault()
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    }
    globalThis.addEventListener('keydown', onKey)
    return () => globalThis.removeEventListener('keydown', onKey)
  }, [])

  const openEntity = useCallback(
    (e: Entity, tab?: DrawerTab, opts?: { replace?: boolean }) => {
      pushRecentlyViewed(entityRef(e))
      setDrawerTab(tab)
      patchSearch({ entity: entityRef(e) }, opts)
    },
    [patchSearch],
  )
  const closeEntity = useCallback(() => patchSearch({ entity: undefined }), [patchSearch])

  const myOwnerRefs = useMemo(() => computeMyOwnerRefs(list, user), [list, user])
  const mineCount = useMemo(
    () => (myOwnerRefs.size ? list.filter((e) => isOwnedByMe(e, myOwnerRefs)).length : 0),
    [list, myOwnerRefs],
  )

  const counts = useMemo(() => {
    const out: Record<string, number> = {}
    for (const e of list) out[e.kind] = (out[e.kind] ?? 0) + 1
    return out
  }, [list])

  const coverage = useMemo(() => buildCoverage(list), [list])

  const recentEntities = useMemo(
    () =>
      recents
        .map((r) => findEntity(list, r))
        .filter((e): e is Entity => Boolean(e))
        .slice(0, 6),
    [recents, list],
  )

  const starredEntities = useMemo(
    () => stars.map((r) => findEntity(list, r)).filter((e): e is Entity => Boolean(e)),
    [stars, list],
  )

  const featuredSystems = useMemo(
    () =>
      list
        .filter((e) => e.kind === 'System')
        .map((sys) => buildSystemSummary(sys, list))
        .sort((a, b) => b.totals - a.totals)
        .slice(0, 3),
    [list],
  )

  const domains = useMemo(
    () =>
      list
        .filter((e) => e.kind === 'Domain')
        .map((dom) => ({
          domain: dom,
          systems: list.filter((e) => e.kind === 'System' && e.spec.domain === entityRef(dom)),
        })),
    [list],
  )

  const teams = useMemo(
    () =>
      list
        .filter((e) => e.kind === 'Group' && (e.spec.members?.length ?? 0) > 0)
        .map((g) => ({
          group: g,
          owns: list.filter((e) => e.spec.owner === entityRef(g)).length,
        }))
        .sort((a, b) => b.owns - a.owns),
    [list],
  )

  // Recency cutoff for "Recently updated" quick filter — last 14 days.
  const RECENT_MS = 14 * 86_400_000

  const filtered = useMemo(() => {
    const lower = text.trim().toLowerCase()
    const now = Date.now()
    const starSet = new Set(stars)
    const out = list.filter((e) => {
      if (filter.kinds.size > 0 && !filter.kinds.has(e.kind)) return false
      if (
        filter.lifecycles.size > 0 &&
        (!e.spec.lifecycle || !filter.lifecycles.has(e.spec.lifecycle))
      ) {
        return false
      }
      if (filter.owner !== 'all' && (e.spec.owner ?? '') !== filter.owner) return false
      if (filter.system !== 'all' && (e.spec.system ?? '') !== filter.system) return false
      if (filter.tags.size > 0) {
        const tagSet = new Set(e.metadata.tags ?? [])
        let any = false
        for (const t of filter.tags) {
          if (tagSet.has(t)) {
            any = true
            break
          }
        }
        if (!any) return false
      }
      if (filter.quick === 'starred' && !starSet.has(entityRef(e))) return false
      if (filter.quick === 'production' && e.spec.lifecycle !== 'production') return false
      if (filter.quick === 'recent') {
        const stamp = e.metadata.updatedAt ?? e.metadata.createdAt
        if (!stamp) return false
        const ms = new Date(stamp).getTime()
        if (Number.isNaN(ms) || now - ms > RECENT_MS) return false
      }
      if (filter.quick === 'attention' && !needsAttention(e)) return false
      if (filter.quick === 'mine' && !isOwnedByMe(e, myOwnerRefs)) return false
      if (filter.hasOwner !== null && Boolean(e.spec.owner) !== filter.hasOwner) return false
      const links = e.metadata.links ?? []
      if (filter.hasDocs !== null && links.some((l) => l.icon === 'docs') !== filter.hasDocs) {
        return false
      }
      if (
        filter.hasRunbook !== null &&
        links.some((l) => l.icon === 'runbook') !== filter.hasRunbook
      ) {
        return false
      }
      if (!lower) return true
      return (
        e.metadata.name.toLowerCase().includes(lower) ||
        (e.metadata.title ?? '').toLowerCase().includes(lower) ||
        (e.metadata.description ?? '').toLowerCase().includes(lower) ||
        (e.metadata.tags ?? []).some((t) => t.toLowerCase().includes(lower))
      )
    })
    return sortEntities(out, sort)
  }, [list, filter, text, stars, sort, myOwnerRefs])

  const filterCount = activeFilterCount(filter)
  const isFiltering = Boolean(text) || filterCount > 0

  const allTags = useMemo(() => {
    const counts = new Map<string, number>()
    for (const e of list) {
      for (const t of e.metadata.tags ?? []) counts.set(t, (counts.get(t) ?? 0) + 1)
    }
    return Array.from(counts.entries())
      .map(([value, count]) => ({ value, count }))
      .sort((a, b) => b.count - a.count)
  }, [list])

  const owners = useMemo(() => {
    const counts = new Map<string, number>()
    for (const e of list) {
      if (!e.spec.owner) continue
      counts.set(e.spec.owner, (counts.get(e.spec.owner) ?? 0) + 1)
    }
    return Array.from(counts.entries())
      .map(([value, count]) => ({ value, count, label: parseRef(value).name }))
      .sort((a, b) => a.label.localeCompare(b.label))
  }, [list])

  const systems = useMemo(() => {
    const counts = new Map<string, number>()
    for (const e of list) {
      if (!e.spec.system) continue
      counts.set(e.spec.system, (counts.get(e.spec.system) ?? 0) + 1)
    }
    return Array.from(counts.entries())
      .map(([value, count]) => ({ value, count, label: parseRef(value).name }))
      .sort((a, b) => a.label.localeCompare(b.label))
  }, [list])

  const attentionCount = useMemo(() => list.filter(needsAttention).length, [list])
  // Nothing live and nothing registered: an empty-state page, never sample data.
  const catalogEmpty = !q.isLoading && list.length === 0

  const selectedEntity = useMemo(
    () => (search.entity ? findEntity(list, search.entity) : undefined),
    [search.entity, list],
  )

  return (
    <div className="space-y-8">
      <CatalogHeader onRegister={() => setRegisterOpen(true)} />

      {q.team && !q.isLoading ? (
        <TeamScopeNotes
          team={q.team}
          unowned={q.unowned}
          missing={search.entity && !selectedEntity ? parseRef(search.entity).name : undefined}
          onDismissMissing={closeEntity}
        />
      ) : null}

      {catalogEmpty ? <CatalogEmpty sources={q.sources} team={q.team} otherTeams={q.otherTeams} onRegister={() => setRegisterOpen(true)} /> : (
      <>
      {/* Coverage of nothing is not a measurement: while the first load is in
          flight the list is empty, and the tiles read "0%" and "All key signals
          present" about entities that have not arrived yet. */}
      {list.length > 0 ? <CoveragePanel coverage={coverage} stars={starredEntities.length} attention={attentionCount} /> : null}

      {!isFiltering && starredEntities.length > 0 ? (
        <StarredRow entities={starredEntities} onPick={openEntity} />
      ) : null}

      {!isFiltering && recentEntities.length > 0 ? (
        <RecentRow entities={recentEntities} onPick={openEntity} />
      ) : null}

      {!isFiltering && (
        <>
          <Spotlight systems={featuredSystems} onPick={openEntity} />
          <ByDomain domains={domains} catalog={list} onPick={openEntity} />
          <TeamsOverview teams={teams} onPick={openEntity} />
        </>
      )}

      <BrowseAll
        list={filtered}
        kindCounts={counts}
        owners={owners}
        systems={systems}
        allTags={allTags}
        starsCount={starredEntities.length}
        attentionCount={attentionCount}
        mineCount={mineCount}
        filter={filter}
        onFilter={setFilter}
        onClearFilters={() => patchSearch(searchFromFilter(emptyFilter()))}
        view={view}
        onView={setView}
        sort={sort}
        onSort={setSort}
        group={group}
        onGroup={setGroup}
        stars={stars}
        onPick={openEntity}
        onDelete={setDeleting}
        loading={q.isLoading}
        searching={isFiltering}
        filterCount={filterCount}
        text={text}
        onText={setText}
        onClearSearch={() => setText('')}
        searchInputRef={searchInputRef}
      />
      </>
      )}

      {selectedEntity ? (
        <EntityDrawer
          entity={selectedEntity}
          initialTab={drawerTab}
          // Previous / next walk the list as currently filtered and sorted —
          // the order on screen, not the catalog's.
          siblings={filtered}
          onNavigate={(e) => openEntity(e, undefined, { replace: true })}
          onClose={closeEntity}
          catalog={list}
          onPick={openEntity}
          stars={stars}
          onDelete={() => setDeleting(selectedEntity)}
        />
      ) : null}

      {deleting ? (
        <CatalogDeleteDialog
          entity={deleting}
          open
          onClose={() => setDeleting(null)}
          onDeleted={(e) => {
            if (selectedEntity && entityRef(selectedEntity) === entityRef(e)) closeEntity()
          }}
        />
      ) : null}

      <RegisterExistingModal
        open={registerOpen}
        onClose={() => setRegisterOpen(false)}
        onCreated={(e) => {
          setRegisterOpen(false)
          openEntity(e)
        }}
        owners={owners}
        systems={systems}
        team={q.team}
      />
    </div>
  )
}

/**
 * What the team's list leaves out and nobody else's would show either: services
 * no team owns, and a link that opened a service of another team. Other teams'
 * services are theirs, and are not mentioned here.
 */
function TeamScopeNotes({ team, unowned, missing, onDismissMissing }: {
  team: string
  unowned: Entity[]
  missing?: string
  onDismissMissing(): void
}) {
  if (!missing && unowned.length === 0) return null
  const names = unowned.slice(0, 5).map((e) => e.metadata.title ?? e.metadata.name).join(', ')
  return (
    <div role="status" className="space-y-1.5 rounded-lg border border-edge-default bg-surface-raised px-3 py-2.5 text-[12px] leading-relaxed text-content-muted">
      {missing ? (
        <p>
          <span className="font-medium text-content">{missing}</span> is not a service of the {team} team. Switch to the team that owns it to open it.{' '}
          <button type="button" onClick={onDismissMissing} className="font-medium text-brand-700 hover:underline dark:text-brand-300">
            Dismiss
          </button>
        </p>
      ) : null}
      {unowned.length ? (
        <p>
          {unowned.length === 1 ? '1 service of this organisation belongs' : `${unowned.length} services of this organisation belong`} to no team:{' '}
          <span className="text-content">{names}{unowned.length > 5 ? ` and ${unowned.length - 5} more` : ''}</span>. Deploy it in a team's project, or name the team as
          the owner in its catalog-info.yaml, and it appears in that team's catalog.
        </p>
      ) : null}
    </div>
  )
}

/* ─────────── coverage / signals ─────────── */

interface Coverage {
  total: number
  withOwner: number
  withSystem: number
  withDocs: number
  withRunbook: number
  byLifecycle: Record<string, number>
}

function buildCoverage(list: Entity[]): Coverage {
  const out: Coverage = {
    total: list.length,
    withOwner: 0,
    withSystem: 0,
    withDocs: 0,
    withRunbook: 0,
    byLifecycle: {},
  }
  for (const e of list) {
    if (e.spec.owner) out.withOwner++
    if (e.spec.system) out.withSystem++
    const links = e.metadata.links ?? []
    if (links.some((l) => l.icon === 'docs')) out.withDocs++
    if (links.some((l) => l.icon === 'runbook')) out.withRunbook++
    const lc = e.spec.lifecycle ?? 'unknown'
    out.byLifecycle[lc] = (out.byLifecycle[lc] ?? 0) + 1
  }
  return out
}

function needsAttention(e: Entity): boolean {
  // Only entities that should have a tech owner — skip Groups/Users/Domains.
  if (e.kind === 'User' || e.kind === 'Group' || e.kind === 'Domain') return false
  if (!e.spec.owner) return true
  if (!e.spec.lifecycle) return true
  if (e.spec.lifecycle === 'deprecated') return true
  // Production entities without a runbook are an attention target.
  if (e.spec.lifecycle === 'production' && e.kind === 'Component') {
    const links = e.metadata.links ?? []
    if (!links.some((l) => l.icon === 'runbook')) return true
  }
  return false
}

/**
 * The first load, shaped like the card grid it becomes (same columns, card
 * height and inner rows) so the page does not jump when entities arrive.
 */
function CatalogCardsSkeleton() {
  return (
    <div role="status" aria-label="Loading the catalog" className="grid grid-cols-1 gap-3 sm:gap-4 md:grid-cols-2 2xl:grid-cols-3">
      {Array.from({ length: 4 }, (_, i) => (
        <div key={i} className="flex h-52 flex-col gap-3 rounded-xl border border-edge-default bg-surface-raised p-4 shadow-sm">
          <div className="flex items-center gap-3">
            <Skeleton width={36} height={36} rounded="lg" />
            <div className="min-w-0 flex-1 space-y-1.5">
              <Skeleton className="h-3.5 w-2/5" />
              <Skeleton className="h-2.5 w-1/4" />
            </div>
          </div>
          <Skeleton className="h-2.5 w-11/12" />
          <Skeleton className="h-2.5 w-3/4" />
          <div className="mt-auto flex gap-2">
            <Skeleton className="h-5 w-16" rounded="full" />
            <Skeleton className="h-5 w-12" rounded="full" />
            <Skeleton className="h-5 w-14" rounded="full" />
          </div>
        </div>
      ))}
    </div>
  )
}

/* ─────────── header ─────────── */

function CatalogHeader({ onRegister }: { onRegister(): void }) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-3 sm:gap-4">
      <div className="min-w-0">
        <h1 className="text-[22px] font-semibold tracking-tight text-content sm:text-[28px]">
          Service Catalog
        </h1>
      </div>
      {/* On a phone the two actions take the full width as equal halves —
          a 36px pill in the corner of a 390px screen is a hard target. */}
      <div className="flex w-full items-center gap-2 sm:w-auto">
        <button
          type="button"
          onClick={onRegister}
          className="inline-flex h-9 flex-1 items-center justify-center gap-1.5 rounded-md border border-edge-default bg-surface-raised px-3 text-[13px] font-medium text-content shadow-sm transition-colors hover:border-edge-strong hover:bg-surface-sunken sm:flex-none sm:justify-start"
        >
          <span className="text-content-subtle">
            <IconRegister />
          </span>
          Register existing
        </button>
        <Can check={CONSOLE_PERMISSIONS.applicationsCreate}>
          <Link
            to="/catalog"
            search={{ section: 'create' } as never}
            // Start reading the templates from Gitea on intent, so Create New
            // usually opens on a list rather than a loading state.
            onMouseEnter={() => void loadGiteaTemplates()}
            onFocus={() => void loadGiteaTemplates()}
            // A link that looks and behaves like the page's primary button, so it
            // takes the button's touch floor too — the base rule leaves bare
            // `a[href]` alone, because a link inside a sentence is not a control.
            role="button"
            className="inline-flex h-9 flex-1 items-center justify-center gap-1.5 rounded-md bg-brand-600 px-3 text-[13px] font-semibold text-white shadow-sm transition-colors visited:text-white hover:bg-brand-700 hover:text-white sm:flex-none sm:justify-start"
          >
            <span className="text-white">
              <IconPlus />
            </span>
            <span className="text-white">Create new</span>
          </Link>
        </Can>
      </div>
    </header>
  )
}

/* ─────────── coverage panel ─────────── */

function CoveragePanel({
  coverage,
  stars,
  attention,
}: {
  coverage: Coverage
  stars: number
  attention: number
}) {
  const total = Math.max(1, coverage.total)
  const tiles = [
    {
      // A percentage, like the two tiles beside it. It used to show a raw
      // count against a sub-line describing the TOTAL — so the one number the
      // eye compares across the row was measuring something different in the
      // first tile, and "0 / 8 total entities" left you working out which
      // quantity was which.
      label: 'Production tier',
      value: `${pct(coverage.byLifecycle.production ?? 0, total)}%`,
      sub: `${coverage.byLifecycle.production ?? 0}/${coverage.total} in production`,
      pct: ((coverage.byLifecycle.production ?? 0) / total) * 100,
      tone: 'emerald' as const,
      icon: <IconShield />,
    },
    {
      label: 'Ownership',
      value: `${pct(coverage.withOwner, total)}%`,
      sub: `${coverage.withOwner}/${coverage.total} have an owner`,
      pct: (coverage.withOwner / total) * 100,
      tone: 'brand' as const,
      icon: <IconUsers />,
    },
    {
      label: 'Documentation',
      value: `${pct(coverage.withDocs, total)}%`,
      sub: `${coverage.withDocs}/${coverage.total} link a docs site`,
      pct: (coverage.withDocs / total) * 100,
      tone: 'sky' as const,
      icon: <IconBookOpen size={14} />,
    },
    {
      label: 'Needs attention',
      value: String(attention),
      sub: attention > 0 ? `Missing owner, runbook, or lifecycle` : 'All key signals present',
      pct: 100 - (attention / total) * 100,
      tone: attention > 0 ? ('amber' as const) : ('emerald' as const),
      icon: <IconAlert />,
    },
  ]
  return (
    <section className="space-y-3">
      <SectionHeader
        eyebrow="Health"
        title="Catalog coverage"
        right={
          stars > 0 ? (
            <span className="inline-flex items-center gap-1">
              <span className="text-amber-500">
                <IconStarFilled />
              </span>
              {stars} starred
            </span>
          ) : null
        }
      />
      <div className="grid grid-cols-2 gap-2 sm:gap-3 lg:grid-cols-4">
        {tiles.map((t) => (
          <CoverageTile key={t.label} {...t} />
        ))}
      </div>
    </section>
  )
}

function CoverageTile({
  label,
  value,
  sub,
  pct,
  tone,
  icon,
}: {
  label: string
  value: string
  sub: string
  pct: number
  tone: 'brand' | 'emerald' | 'sky' | 'amber'
  icon: React.ReactNode
}) {
  const tones: Record<typeof tone, { bg: string; text: string; bar: string }> = {
    brand: { bg: 'bg-brand-500/10', text: 'text-brand-700 dark:text-brand-300', bar: 'bg-brand-500' },
    emerald: { bg: 'bg-emerald-50 dark:bg-emerald-500/10', text: 'text-emerald-700 dark:text-emerald-300', bar: 'bg-emerald-500' },
    sky: { bg: 'bg-sky-50 dark:bg-sky-500/10', text: 'text-sky-700 dark:text-sky-300', bar: 'bg-sky-500' },
    amber: { bg: 'bg-amber-50 dark:bg-amber-500/10', text: 'text-amber-800 dark:text-amber-300', bar: 'bg-amber-500' },
  }
  const T = tones[tone]
  return (
    // A column, with the body taking the slack: a tile whose sub-line is one
    // line shorter than its row-mate's still pins its bar to the bottom edge.
    <div className="flex flex-col overflow-hidden rounded-xl border border-edge-default bg-surface-raised shadow-sm">
      <div className="flex flex-1 items-start justify-between gap-2 px-3 py-2.5 sm:px-4 sm:py-3">
        <div className="min-w-0 flex-1">
          {/* Two tiles across a 390px screen leave ~85px beside a 32px icon,
              so every two-word label wrapped and the rows fell out of line.
              The icon is decoration — it waits for the room to exist. */}
          <div className="truncate text-[10px] font-semibold uppercase tracking-[0.08em] text-content-subtle">
            {label}
          </div>
          <div className="mt-1 font-mono text-[20px] font-semibold tabular-nums leading-none text-content">
            {value}
          </div>
          {/* Wraps rather than truncates. "Missing owner, runbook, or lifecycle"
              was cut to "Missing owner, runboo…", and tuning the copy to a
              pixel width breaks again in any other locale. The tiles are grid
              items, so they all stretch to match and the row stays aligned. */}
          <div className="mt-1 line-clamp-2 text-[11px] leading-snug text-content-muted">{sub}</div>
        </div>
        <span
          className={cn(
            'hidden h-8 w-8 shrink-0 items-center justify-center rounded-lg ring-1 ring-edge-subtle sm:inline-flex',
            T.bg,
            T.text,
          )}
        >
          {icon}
        </span>
      </div>
      <div className="h-1 w-full shrink-0 bg-surface-sunken">
        <div
          className={cn('h-full transition-[width]', T.bar)}
          style={{ width: `${Math.max(0, Math.min(100, pct))}%` }}
        />
      </div>
    </div>
  )
}

function pct(part: number, total: number): number {
  return Math.round((part / total) * 100)
}

/* ─────────── starred + recent rows ─────────── */

function PinRow({
  label,
  icon,
  iconTone,
  count,
  entities,
  onPick,
}: {
  label: string
  icon: React.ReactNode
  iconTone: string
  count?: string
  entities: Entity[]
  onPick(e: Entity): void
}) {
  return (
    <section>
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <div className="inline-flex items-baseline gap-2">
          <span className={iconTone}>{icon}</span>
          <span className="text-[10px] font-semibold uppercase tracking-[0.14em] text-content-subtle">
            {label}
          </span>
        </div>
        {count ? <span className="text-[11px] text-content-muted">{count}</span> : null}
      </div>
      <div className="flex flex-wrap gap-2">
        {entities.map((e) => (
          <PinChip key={entityRef(e)} entity={e} onPick={onPick} />
        ))}
      </div>
    </section>
  )
}

function StarredRow({ entities, onPick }: { entities: Entity[]; onPick(e: Entity): void }) {
  return (
    <PinRow
      label="Starred"
      icon={<IconStarFilled />}
      iconTone="text-amber-500"
      count={`${entities.length} ${entities.length === 1 ? 'entity' : 'entities'}`}
      entities={entities}
      onPick={onPick}
    />
  )
}

function RecentRow({ entities, onPick }: { entities: Entity[]; onPick(e: Entity): void }) {
  return (
    <PinRow
      label="Recently viewed"
      icon={<IconClock />}
      iconTone="text-content-subtle"
      entities={entities}
      onPick={onPick}
    />
  )
}

function PinChip({ entity, onPick }: { entity: Entity; onPick(e: Entity): void }) {
  return (
    <button
      type="button"
      onClick={() => onPick(entity)}
      className="group inline-flex items-center gap-2 rounded-full border border-edge-default bg-surface-raised py-1 pl-1 pr-3 text-left text-[12px] shadow-sm transition-colors duration-200 hover:bg-surface-hover/50"
    >
      <KindGlyph kind={entity.kind} type={entity.spec.type} />
      <span className="truncate font-medium text-content">
        {entity.metadata.title ?? entity.metadata.name}
      </span>
    </button>
  )
}

/* ─────────── spotlight systems ─────────── */

interface SystemSummary {
  system: Entity
  components: Entity[]
  apis: Entity[]
  resources: Entity[]
  totals: number
}

function buildSystemSummary(sys: Entity, list: Entity[]): SystemSummary {
  const ref = entityRef(sys)
  const inSystem = list.filter((e) => e.spec.system === ref)
  return {
    system: sys,
    components: inSystem.filter((e) => e.kind === 'Component'),
    apis: inSystem.filter((e) => e.kind === 'API'),
    resources: inSystem.filter((e) => e.kind === 'Resource'),
    totals: inSystem.length,
  }
}

function Spotlight({ systems, onPick }: { systems: SystemSummary[]; onPick(e: Entity): void }) {
  if (!systems.length) return null
  return (
    <section className="space-y-3">
      <SectionHeader eyebrow="Spotlight" title="Most active systems" />
      <div className="grid grid-cols-1 gap-3 sm:gap-4 md:grid-cols-2 lg:grid-cols-3">
        {systems.map((s) => (
          <SystemCard key={entityRef(s.system)} summary={s} onPick={onPick} />
        ))}
      </div>
    </section>
  )
}

function SystemCard({ summary, onPick }: { summary: SystemSummary; onPick(e: Entity): void }) {
  const { system, components, apis, resources } = summary
  const ownerName = system.spec.owner ? parseRef(system.spec.owner).name : null
  return (
    <button
      type="button"
      onClick={() => onPick(system)}
      className="group relative flex h-full flex-col items-stretch overflow-hidden rounded-xl border border-edge-default bg-surface-raised text-left shadow-sm transition-colors duration-200 focus-visible:outline-2 focus-visible:outline-brand-500 hover:bg-surface-hover/50"
    >
      {/* `flex-1` so every card's stat strip sits on its bottom edge. Without
          it a two-line description pushed one card's strip lower than its
          neighbours', and a row of cards lost its baseline. */}
      <div className="relative flex-1 px-5 py-5">
        <div className="flex items-start justify-between gap-2">
          <KindGlyph kind="System" size="lg" />
          {ownerName ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-surface-raised/80 px-2 py-0.5 text-[10px] font-medium text-content-muted ring-1 ring-edge-subtle">
              <IconUsers />
              {ownerName}
            </span>
          ) : null}
        </div>
        <h3 className="mt-3 text-[16px] font-semibold tracking-tight text-content">
          {system.metadata.title ?? system.metadata.name}
        </h3>
        {system.metadata.description ? (
          <p className="mt-1 line-clamp-2 text-[12px] leading-relaxed text-content-muted">
            {system.metadata.description}
          </p>
        ) : null}
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-3 divide-x divide-edge-subtle border-t border-edge-subtle bg-surface-raised text-center">
        <SystemStat label="Components" value={components.length} kind="Component" />
        <SystemStat label="APIs" value={apis.length} kind="API" />
        <SystemStat label="Resources" value={resources.length} kind="Resource" />
      </div>
    </button>
  )
}

function SystemStat({ label, value, kind }: { label: string; value: number; kind: EntityKind }) {
  return (
    <div className="flex items-center justify-center gap-2 px-3 py-3">
      <KindGlyph kind={kind} />
      <div className="text-left">
        <div className="font-mono text-base font-semibold tabular-nums leading-none text-content">
          {value}
        </div>
        <div className="mt-0.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-content-subtle">
          {label}
        </div>
      </div>
    </div>
  )
}

/* ─────────── by domain ─────────── */

function ByDomain({
  domains,
  catalog,
  onPick,
}: {
  domains: Array<{ domain: Entity; systems: Entity[] }>
  catalog: Entity[]
  onPick(e: Entity): void
}) {
  if (!domains.length) return null
  return (
    <section className="space-y-3">
      <SectionHeader eyebrow="Browse" title="By Domain" />
      <div className="grid grid-cols-1 gap-3 sm:gap-4 md:grid-cols-2">
        {domains.map((d) => (
          <DomainCard
            key={entityRef(d.domain)}
            domain={d.domain}
            systems={d.systems}
            catalog={catalog}
            onPick={onPick}
          />
        ))}
      </div>
    </section>
  )
}

function DomainCard({
  domain,
  systems,
  catalog,
  onPick,
}: {
  domain: Entity
  systems: Entity[]
  catalog: Entity[]
  onPick(e: Entity): void
}) {
  const ownerName = domain.spec.owner ? parseRef(domain.spec.owner).name : null
  return (
    <article className="group flex h-full flex-col rounded-xl border border-edge-default bg-surface-raised shadow-sm">
      <header className="flex items-start justify-between gap-3 border-b border-edge-subtle px-5 py-4">
        <button
          type="button"
          onClick={() => onPick(domain)}
          className="flex min-w-0 items-start gap-3 text-left hover:text-brand-700 dark:hover:text-brand-300"
        >
          <KindGlyph kind="Domain" size="lg" />
          <div className="min-w-0">
            <h3 className="truncate text-[15px] font-semibold tracking-tight text-content group-hover:text-brand-700 dark:group-hover:text-brand-300">
              {domain.metadata.title ?? domain.metadata.name}
            </h3>
            {domain.metadata.description ? (
              <p className="mt-0.5 line-clamp-2 text-[12px] leading-relaxed text-content-muted">
                {domain.metadata.description}
              </p>
            ) : null}
          </div>
        </button>
        {ownerName ? (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-surface-sunken px-2 py-0.5 text-[10px] font-medium text-content-muted">
            <IconUsers />
            {ownerName}
          </span>
        ) : null}
      </header>
      <ul className="divide-y divide-edge-subtle">
        {systems.map((s) => (
          <li key={entityRef(s)}>
            <button
              type="button"
              onClick={() => onPick(s)}
              className="flex w-full items-center justify-between gap-3 px-5 py-3 text-left transition hover:bg-surface-sunken/50"
            >
              <div className="flex min-w-0 items-center gap-3">
                <KindGlyph kind="System" />
                <div className="min-w-0">
                  <div className="truncate text-[13px] font-medium text-content">
                    {s.metadata.title ?? s.metadata.name}
                  </div>
                  {s.metadata.description ? (
                    <div className="truncate text-[11px] text-content-muted">
                      {s.metadata.description}
                    </div>
                  ) : null}
                </div>
              </div>
              <SystemMiniStats system={s} catalog={catalog} />
            </button>
          </li>
        ))}
        {systems.length === 0 ? (
          <li className="px-5 py-3 text-[12px] italic text-content-subtle">
            No systems registered in this domain yet.
          </li>
        ) : null}
      </ul>
    </article>
  )
}

function SystemMiniStats({ system, catalog }: { system: Entity; catalog: Entity[] }) {
  const ref = entityRef(system)
  const inSystem = catalog.filter((e) => e.spec.system === ref)
  const c = inSystem.filter((e) => e.kind === 'Component').length
  const a = inSystem.filter((e) => e.kind === 'API').length
  const r = inSystem.filter((e) => e.kind === 'Resource').length
  return (
    <div className="flex shrink-0 items-center gap-1.5 text-[11px] text-content-muted">
      <MiniPill label="C" value={c} />
      <MiniPill label="A" value={a} />
      <MiniPill label="R" value={r} />
    </div>
  )
}

function MiniPill({ label, value }: { label: string; value: number }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-md bg-surface-sunken px-1.5 py-0.5 font-mono tabular-nums">
      <span className="text-content-subtle">{label}</span>
      <span className="text-content">{value}</span>
    </span>
  )
}

/* ─────────── teams overview ─────────── */

function TeamsOverview({
  teams,
  onPick,
}: {
  teams: Array<{ group: Entity; owns: number }>
  onPick(e: Entity): void
}) {
  if (!teams.length) return null
  return (
    <section className="space-y-3">
      <SectionHeader eyebrow="Ownership" title="Teams" />
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5">
        {teams.map((t) => (
          <TeamCard key={entityRef(t.group)} group={t.group} owns={t.owns} onPick={onPick} />
        ))}
      </div>
    </section>
  )
}

function TeamCard({
  group,
  owns,
  onPick,
}: {
  group: Entity
  owns: number
  onPick(e: Entity): void
}) {
  const memberCount = group.spec.members?.length ?? 0
  return (
    <button
      type="button"
      onClick={() => onPick(group)}
      className="group flex flex-col items-stretch gap-3 rounded-xl border border-edge-default bg-surface-raised p-4 text-left transition-colors duration-200 focus-visible:outline-2 focus-visible:outline-brand-500 hover:bg-surface-hover/50"
    >
      <div className="flex items-start justify-between gap-2">
        <KindGlyph kind="Group" size="lg" />
        <span className="font-mono text-[10px] uppercase tracking-wider text-content-subtle opacity-0 transition-opacity group-hover:text-brand-700 dark:group-hover:text-brand-300 group-hover:opacity-100">
          open →
        </span>
      </div>
      <div className="min-w-0">
        <div className="truncate text-[14px] font-semibold leading-tight text-content">
          {group.metadata.title ?? group.metadata.name}
        </div>
        {group.metadata.description ? (
          <div className="mt-0.5 line-clamp-2 text-[11px] text-content-muted">
            {group.metadata.description}
          </div>
        ) : null}
      </div>
      <div className="flex items-center gap-3 border-t border-edge-subtle pt-2 text-[11px]">
        <span className="inline-flex items-center gap-1 text-content-muted">
          <IconUsers />
          <span className="font-mono tabular-nums">{memberCount}</span>
          <span className="text-content-subtle">members</span>
        </span>
        <span className="inline-flex items-center gap-1 text-content-muted">
          <span className="font-mono tabular-nums">{owns}</span>
          <span className="text-content-subtle">owned</span>
        </span>
      </div>
    </button>
  )
}

/* ─────────── browse all ─────────── */

/** Cap the initial render of very long lists; the rest is behind "Show more". */
const PAGE_SIZE = 60

function BrowseAll({
  list,
  kindCounts,
  owners,
  systems,
  allTags,
  starsCount,
  attentionCount,
  mineCount,
  filter,
  onFilter,
  onClearFilters,
  view,
  onView,
  sort,
  onSort,
  group,
  onGroup,
  stars,
  onPick,
  onDelete,
  loading,
  searching,
  filterCount,
  text,
  onText,
  onClearSearch,
  searchInputRef,
}: {
  list: Entity[]
  kindCounts: Record<string, number>
  owners: Array<{ value: string; label: string; count: number }>
  systems: Array<{ value: string; label: string; count: number }>
  allTags: Array<{ value: string; count: number }>
  starsCount: number
  attentionCount: number
  mineCount: number
  filter: FilterState
  onFilter(next: FilterState): void
  onClearFilters(): void
  view: ViewMode
  onView(v: ViewMode): void
  sort: SortKey
  onSort(s: SortKey): void
  group: GroupKey
  onGroup(g: GroupKey): void
  stars: readonly string[]
  onPick(e: Entity, tab?: DrawerTab): void
  onDelete(e: Entity): void
  loading: boolean
  /** Sources are refetching behind data already on screen — never blocks. */
  searching: boolean
  filterCount: number
  text: string
  onText(v: string): void
  onClearSearch(): void
  searchInputRef: React.RefObject<HTMLInputElement | null>
}) {
  const [visible, setVisible] = useState(PAGE_SIZE)
  // Reset paging whenever the result set changes (filter / search / view).
  // Keyed on membership, not array identity: every background refetch (and a
  // star toggle) builds a new `list`, which snapped "Show more" back to 60.
  const listSig = useMemo(() => list.map(entityRef).join('\n'), [list])
  useEffect(() => setVisible(PAGE_SIZE), [listSig, view])

  const shown = list.slice(0, visible)

  // One Argo CD fetch for the whole grid; each card matches against it. Only
  // asked for when something on the page can actually be deployed.
  const anyDeployable = useMemo(() => list.some(isDeployableKind), [list])
  const depIndex = useDeploymentIndex(anyDeployable)
  const deploymentFor = useCallback(
    (e: Entity): EntityDeployment | undefined =>
      isDeployableKind(e) ? deriveDeployment(e, depIndex.apps, depIndex) : undefined,
    [depIndex],
  )

  // "Ask Adhar AI" on a card: a question already scoped to the entity, so the
  // answer comes back grounded in this thing rather than the whole cluster.
  const ai = useAi()
  const askAbout = useCallback((e: Entity) => askAboutEntity(ai, e), [ai])

  const groups = useMemo(() => groupEntities(shown, group), [shown, group])
  return (
    <section className="space-y-3">
      <SectionHeader
        eyebrow={searching ? 'Search' : 'Browse'}
        title={searching ? 'Search results' : 'All entities'}
      />


      <Toolbar
        filter={filter}
        onFilter={onFilter}
        kindCounts={kindCounts}
        owners={owners}
        systems={systems}
        allTags={allTags}
        starsCount={starsCount}
        attentionCount={attentionCount}
        mineCount={mineCount}
        view={view}
        onView={onView}
        sort={sort}
        onSort={onSort}
        group={group}
        onGroup={onGroup}
        filterCount={filterCount}
        text={text}
        onText={onText}
        onClearSearch={onClearSearch}
        searchInputRef={searchInputRef}
        loading={loading}
      />

      {loading ? (
        <CatalogCardsSkeleton />
      ) : list.length === 0 ? (
        <EmptyState
          title={searching ? 'No matching entities' : 'Nothing in the catalog yet'}
          description={
            searching
              ? 'No entity matches the current search and filters.'
              : 'Register an existing service or connect a cluster to populate the catalog.'
          }
          action={
            filterCount > 0 || text ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  onClearFilters()
                  onClearSearch()
                }}
              >
                Clear filters
              </Button>
            ) : undefined
          }
        />
      ) : view === 'grid' ? (
        <div
          role="grid"
          aria-label="Catalog entities"
          onKeyDown={handleGridKeyNav}
          className="space-y-6"
        >
          {groups.map((g) => (
            <section key={g.key} aria-label={g.label || undefined}>
              {g.label ? (
                <div className="mb-2.5 flex items-baseline gap-2 px-0.5">
                  <h3 className="text-[12px] font-semibold text-content">{g.label}</h3>
                  <span className="font-mono text-[11px] tabular-nums text-content-subtle">{g.items.length}</span>
                </div>
              ) : null}
              {/* Two across on a laptop, three on a wide display — not four. At
                  four the cards were 240px wide and every field truncated; the
                  catalog is browsed for its details, so each card gets the room
                  to show them. */}
              <div className="grid grid-cols-1 gap-3 sm:gap-4 md:grid-cols-2 2xl:grid-cols-3">
                {g.items.map((e) => (
                  <EntityCard
                    key={entityRef(e)}
                    entity={e}
                    starred={stars.includes(entityRef(e))}
                    deployment={deploymentFor(e)}
                    onClick={() => onPick(e)}
                    onOpen={(tab) => onPick(e, tab)}
                    onAsk={() => askAbout(e)}
                    onDelete={() => onDelete(e)}
                  />
                ))}
              </div>
            </section>
          ))}
        </div>
      ) : view === 'compact' ? (
        <ul
          role="listbox"
          aria-label="Catalog entities"
          onKeyDown={handleGridKeyNav}
          className="overflow-hidden rounded-xl border border-edge-default bg-surface-raised shadow-sm"
        >
          {shown.map((e, i) => (
            <CompactRow
              key={entityRef(e)}
              entity={e}
              starred={stars.includes(entityRef(e))}
              onClick={() => onPick(e)}
              first={i === 0}
            />
          ))}
        </ul>
      ) : (
        <TableView rows={shown} stars={stars} onPick={onPick} />
      )}

      {!loading && visible < list.length ? (
        <div className="flex justify-center pt-1">
          <Button variant="secondary" size="sm" onClick={() => setVisible((v) => v + PAGE_SIZE)}>
            Show {Math.min(PAGE_SIZE, list.length - visible)} more · {list.length - visible} hidden
          </Button>
        </div>
      ) : null}
    </section>
  )
}

/* Minimal shape shared with catalog-prefs' SavedView to avoid a hard coupling. */

/**
 * Keyboard grid navigation: arrow keys move focus between cards; Enter/Space
 * (handled on the card itself) opens the entity. Columns are estimated from the
 * live layout so Up/Down jump a row regardless of breakpoint.
 */
function handleGridKeyNav(e: React.KeyboardEvent<HTMLElement>) {
  if (!['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown'].includes(e.key)) return
  const cards = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[data-entity-card]'))
  if (cards.length === 0) return
  const active = (
    typeof document !== 'undefined' ? document.activeElement : null
  ) as HTMLElement | null
  const idx = active ? cards.indexOf(active) : -1
  if (idx === -1) {
    e.preventDefault()
    cards[0].focus()
    return
  }
  let next = idx
  if (e.key === 'ArrowRight') next = idx + 1
  else if (e.key === 'ArrowLeft') next = idx - 1
  else {
    const cols = estimateColumns(cards)
    next = e.key === 'ArrowDown' ? idx + cols : idx - cols
  }
  if (next >= 0 && next < cards.length) {
    e.preventDefault()
    cards[next].focus()
  }
}

function estimateColumns(cards: HTMLElement[]): number {
  if (cards.length < 2) return 1
  const top = cards[0].offsetTop
  let cols = 1
  for (let i = 1; i < cards.length; i++) {
    if (cards[i].offsetTop === top) cols++
    else break
  }
  return Math.max(1, cols)
}

/* ─────────── toolbar (single search + filter + view + sort row) ─────────── */

function Toolbar({
  filter,
  onFilter,
  kindCounts,
  owners,
  systems,
  allTags,
  starsCount,
  attentionCount,
  mineCount,
  view,
  onView,
  sort,
  onSort,
  group,
  onGroup,
  filterCount,
  text,
  onText,
  onClearSearch,
  searchInputRef,
  loading,
}: {
  filter: FilterState
  onFilter(next: FilterState): void
  kindCounts: Record<string, number>
  owners: Array<{ value: string; label: string; count: number }>
  systems: Array<{ value: string; label: string; count: number }>
  allTags: Array<{ value: string; count: number }>
  starsCount: number
  attentionCount: number
  mineCount: number
  view: ViewMode
  onView(v: ViewMode): void
  sort: SortKey
  onSort(s: SortKey): void
  group: GroupKey
  onGroup(g: GroupKey): void
  filterCount: number
  text: string
  onText(v: string): void
  onClearSearch(): void
  searchInputRef: React.RefObject<HTMLInputElement | null>
  loading: boolean
}) {
  const [open, setOpen] = useState(false)
  const anchorRef = useRef<HTMLDivElement>(null)

  // Close on outside click + Esc.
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

  return (
    // NOT `overflow-hidden`: the filter popover is an absolutely-positioned
    // child of this box, so clipping it cut the popover off at the toolbar's
    // own bottom edge — 1px of a 499px panel rendered, which made the Filters
    // button look like it did nothing at all. ActiveFilterChips rounds its own
    // bottom corners instead.
    <div className="rounded-xl border border-edge-default bg-surface-raised shadow-sm">
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        <div className="relative h-9 w-full min-w-0 shrink-0 basis-full sm:w-auto sm:min-w-72 sm:shrink sm:basis-auto sm:flex-1">
          <input
            ref={searchInputRef}
            value={text}
            onChange={(e) => onText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && text) {
                e.stopPropagation()
                onText('')
              }
            }}
            placeholder="Search services, APIs, resources, teams…"
            aria-label="Search catalog"
            className="h-full w-full rounded-lg border border-edge-default bg-surface-raised pl-9 pr-10 text-sm text-content placeholder:text-content-subtle transition-shadow focus:border-brand-400 focus:outline-none focus:ring-2 focus:ring-brand-500/20"
          />
          <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-content-subtle">
            <IconSearchLg />
          </span>
          <span className="absolute right-2 top-1/2 -translate-y-1/2 inline-flex items-center">
            {text ? (
              <button
                type="button"
                onClick={onClearSearch}
                className="inline-flex h-5 w-5 items-center justify-center rounded-full text-content-subtle transition-colors hover:bg-surface-sunken hover:text-content"
                aria-label="Clear search"
                title="Clear (Esc)"
              >
                <svg
                  width="12"
                  height="12"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden
                >
                  <path d="M18 6 6 18" />
                  <path d="m6 6 12 12" />
                </svg>
              </button>
            ) : (
              <kbd className="pointer-events-none rounded border border-edge-default bg-surface-sunken px-1 py-0.5 font-mono text-[10px] text-content-muted">
                /
              </kbd>
            )}
          </span>
        </div>

        <div className="relative" ref={anchorRef}>
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            aria-haspopup="dialog"
            className={cn(
              'inline-flex h-9 items-center gap-2 rounded-lg border px-3 text-[12px] font-medium transition-colors',
              filterCount > 0
                ? 'border-transparent bg-brand-600 text-white shadow-sm hover:bg-brand-700'
                : 'border-edge-default bg-surface-raised text-content hover:border-edge-strong hover:bg-surface-sunken',
            )}
          >
            <IconFilter />
            <span>Filters</span>
            {filterCount > 0 ? (
              <span className="rounded-full bg-white/25 px-1.5 py-0.5 text-[10px] font-bold tabular-nums">
                {filterCount}
              </span>
            ) : null}
            <span className="text-[10px] opacity-70">▾</span>
          </button>
          {open ? (
            <FilterPopover
              filter={filter}
              onFilter={onFilter}
              kindCounts={kindCounts}
              owners={owners}
              systems={systems}
              allTags={allTags}
              starsCount={starsCount}
              attentionCount={attentionCount}
              mineCount={mineCount}
              onClose={() => setOpen(false)}
            />
          ) : null}
        </div>

        <ViewSwitch value={view} onChange={onView} />
        <SortMenu value={sort} onChange={onSort} />
        {view === 'grid' ? <GroupMenu value={group} onChange={onGroup} /> : null}

        {loading ? (
          <span
            className="ml-auto inline-flex items-center gap-1.5 text-[11px] text-content-subtle"
            aria-live="polite"
          >
            <Spinner size={11} />
            <span>Loading…</span>
          </span>
        ) : null}
      </div>
      <ActiveFilterChips filter={filter} onFilter={onFilter} />
    </div>
  )
}

function ViewSwitch({ value, onChange }: { value: ViewMode; onChange(v: ViewMode): void }) {
  return (
    <div
      role="group"
      aria-label="View mode"
      className="inline-flex h-9 items-center rounded-lg border border-edge-default bg-surface-raised p-0.5 shadow-sm"
    >
      <ViewBtn active={value === 'grid'} onClick={() => onChange('grid')} title="Grid view">
        <IconGrid />
      </ViewBtn>
      <ViewBtn
        active={value === 'compact'}
        onClick={() => onChange('compact')}
        title="Compact list"
      >
        <IconList />
      </ViewBtn>
      <ViewBtn active={value === 'table'} onClick={() => onChange('table')} title="Table view">
        <IconTable />
      </ViewBtn>
    </div>
  )
}

function ViewBtn({
  active,
  onClick,
  title,
  children,
}: {
  active: boolean
  onClick(): void
  title: string
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-label={title}
      aria-pressed={active}
      className={cn(
        'inline-flex h-8 w-8 items-center justify-center rounded-md transition',
        active
          ? 'bg-surface-sunken text-content'
          : 'text-content-subtle hover:bg-surface-sunken hover:text-content',
      )}
    >
      {children}
    </button>
  )
}

function SortMenu({ value, onChange }: { value: SortKey; onChange(v: SortKey): void }) {
  return (
    <label className="inline-flex h-9 min-w-0 flex-1 basis-[calc(50%-0.25rem)] items-center gap-1.5 rounded-lg border border-edge-default bg-surface-raised px-3 text-[12px] shadow-sm sm:flex-none sm:basis-auto">
      <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wider text-content-subtle">
        Sort
      </span>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value as SortKey)}
        className="min-w-0 flex-1 rounded border-0 bg-transparent px-1 py-0 text-[12px] text-content focus:outline-none"
      >
        <option value="name">Name</option>
        <option value="recent">Recently updated</option>
        <option value="lifecycle">Lifecycle</option>
        <option value="score">Readiness · worst first</option>
      </select>
    </label>
  )
}

function GroupMenu({ value, onChange }: { value: GroupKey; onChange(v: GroupKey): void }) {
  return (
    <label className="inline-flex h-9 min-w-0 flex-1 basis-[calc(50%-0.25rem)] items-center gap-1.5 rounded-lg border border-edge-default bg-surface-raised px-3 text-[12px] shadow-sm sm:flex-none sm:basis-auto">
      <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wider text-content-subtle">
        Group
      </span>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value as GroupKey)}
        className="min-w-0 flex-1 rounded border-0 bg-transparent px-1 py-0 text-[12px] text-content focus:outline-none"
      >
        <option value="none">None</option>
        <option value="system">System</option>
        <option value="owner">Owner</option>
        <option value="kind">Kind</option>
        <option value="lifecycle">Lifecycle</option>
      </select>
    </label>
  )
}

/* ─────────── filter popover ─────────── */

const ALL_KINDS: EntityKind[] = [
  'Component',
  'API',
  'Resource',
  'System',
  'Domain',
  'Group',
  'User',
]
const ALL_LIFECYCLES: Lifecycle[] = ['production', 'staging', 'experimental', 'deprecated']

function FilterPopover({
  filter,
  onFilter,
  kindCounts,
  owners,
  systems,
  allTags,
  starsCount,
  attentionCount,
  mineCount,
  onClose,
}: {
  filter: FilterState
  onFilter(next: FilterState): void
  kindCounts: Record<string, number>
  owners: Array<{ value: string; label: string; count: number }>
  systems: Array<{ value: string; label: string; count: number }>
  allTags: Array<{ value: string; count: number }>
  starsCount: number
  attentionCount: number
  mineCount: number
  onClose(): void
}) {
  const toggleKind = (k: EntityKind) => {
    const next = new Set(filter.kinds)
    if (next.has(k)) next.delete(k)
    else next.add(k)
    onFilter({ ...filter, kinds: next })
  }
  const toggleLifecycle = (l: Lifecycle) => {
    const next = new Set(filter.lifecycles)
    if (next.has(l)) next.delete(l)
    else next.add(l)
    onFilter({ ...filter, lifecycles: next })
  }
  const toggleTag = (t: string) => {
    const next = new Set(filter.tags)
    if (next.has(t)) next.delete(t)
    else next.add(t)
    onFilter({ ...filter, tags: next })
  }
  const setQuick = (q: QuickFilter) =>
    onFilter({ ...filter, quick: filter.quick === q ? 'all' : q })
  const setOwner = (v: string) => onFilter({ ...filter, owner: v })
  const setSystem = (v: string) => onFilter({ ...filter, system: v })
  const setHas = (key: 'hasOwner' | 'hasDocs' | 'hasRunbook', v: Tristate) =>
    onFilter({ ...filter, [key]: v })
  const clearAll = () => onFilter(emptyFilter())

  return (
    <div
      role="dialog"
      aria-label="Filters"
      className="pop-in absolute left-0 top-full z-30 mt-2 w-[24rem] overflow-hidden rounded-xl border border-edge-default bg-surface-raised shadow-lg"
    >
      <header className="flex items-center justify-between border-b border-edge-subtle bg-surface-sunken/40 px-4 py-2.5">
        <div className="flex items-center gap-2 text-[12px]">
          <IconFilter />
          <span className="font-semibold text-content">Filters</span>
          <button
            type="button"
            onClick={clearAll}
            className="ml-2 text-[11px] text-content-subtle underline-offset-2 hover:text-content hover:underline"
          >
            Clear all
          </button>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="flex h-7 w-7 items-center justify-center rounded-md text-content-subtle hover:bg-surface-sunken hover:text-content"
        >
          <IconClose />
        </button>
      </header>

      <div className="max-h-[28rem] overflow-y-auto px-4 py-3">
        <FilterSection title="Quick views">
          <div className="flex flex-wrap gap-1.5">
            <QuickPill
              active={filter.quick === 'mine'}
              disabled={mineCount === 0}
              onClick={() => setQuick('mine')}
              icon={<IconUsers />}
              label="Owned by me"
              count={mineCount}
            />
            <QuickPill
              active={filter.quick === 'starred'}
              disabled={starsCount === 0}
              onClick={() => setQuick('starred')}
              icon={<IconStar />}
              label="Starred"
              count={starsCount}
            />
            <QuickPill
              active={filter.quick === 'production'}
              onClick={() => setQuick('production')}
              icon={<IconShield />}
              label="Production"
            />
            <QuickPill
              active={filter.quick === 'recent'}
              onClick={() => setQuick('recent')}
              icon={<IconClock />}
              label="Recently updated"
            />
            <QuickPill
              active={filter.quick === 'attention'}
              disabled={attentionCount === 0}
              onClick={() => setQuick('attention')}
              icon={<IconAlert />}
              label="Needs attention"
              count={attentionCount}
              tone="amber"
            />
          </div>
        </FilterSection>

        <FilterSection title="Kind">
          <div className="grid grid-cols-2 gap-1">
            {ALL_KINDS.map((k) => {
              const c = kindCounts[k] ?? 0
              return (
                <CheckRow
                  key={k}
                  checked={filter.kinds.has(k)}
                  onChange={() => toggleKind(k)}
                  label={KIND_LABEL[k]}
                  count={c}
                  glyph={<KindGlyph kind={k} />}
                />
              )
            })}
          </div>
        </FilterSection>

        <FilterSection title="Lifecycle">
          <div className="flex flex-wrap gap-1.5">
            {ALL_LIFECYCLES.map((l) => (
              <LifecyclePill
                key={l}
                active={filter.lifecycles.has(l)}
                onClick={() => toggleLifecycle(l)}
                label={l}
                tone={LIFECYCLE_TONE[l]}
              />
            ))}
          </div>
        </FilterSection>

        <FilterSection title="Owner">
          <select
            value={filter.owner}
            onChange={(e) => setOwner(e.target.value)}
            className="w-full rounded-md border border-edge-default bg-surface-raised px-2 py-1.5 text-[12px]"
          >
            <option value="all">Any owner</option>
            {owners.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label} ({o.count})
              </option>
            ))}
          </select>
        </FilterSection>

        <FilterSection title="System">
          <select
            value={filter.system}
            onChange={(e) => setSystem(e.target.value)}
            className="w-full rounded-md border border-edge-default bg-surface-raised px-2 py-1.5 text-[12px]"
          >
            <option value="all">Any system</option>
            {systems.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label} ({s.count})
              </option>
            ))}
          </select>
        </FilterSection>

        {allTags.length > 0 ? (
          <FilterSection title={`Tags · ${allTags.length}`}>
            <div className="flex flex-wrap gap-1">
              {allTags.slice(0, 24).map((t) => (
                <TagPill
                  key={t.value}
                  active={filter.tags.has(t.value)}
                  onClick={() => toggleTag(t.value)}
                  label={t.value}
                  count={t.count}
                />
              ))}
            </div>
          </FilterSection>
        ) : null}

        <FilterSection title="Required signals">
          <div className="space-y-1">
            <TristateRow
              label="Has owner"
              value={filter.hasOwner}
              onChange={(v) => setHas('hasOwner', v)}
            />
            <TristateRow
              label="Has docs link"
              value={filter.hasDocs}
              onChange={(v) => setHas('hasDocs', v)}
            />
            <TristateRow
              label="Has runbook"
              value={filter.hasRunbook}
              onChange={(v) => setHas('hasRunbook', v)}
            />
          </div>
        </FilterSection>
      </div>
    </div>
  )
}

function FilterSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="border-b border-edge-subtle py-3 first:pt-0 last:border-b-0 last:pb-0">
      <div className="mb-2 text-[10px] font-semibold uppercase tracking-[0.08em] text-content-subtle">
        {title}
      </div>
      {children}
    </div>
  )
}

function CheckRow({
  checked,
  onChange,
  label,
  count,
  glyph,
}: {
  checked: boolean
  onChange(): void
  label: string
  count: number
  glyph: React.ReactNode
}) {
  return (
    <label
      className={cn(
        'flex cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-[12px] transition',
        checked ? 'bg-brand-500/10 text-brand-700 dark:text-brand-300' : 'text-content-muted hover:bg-surface-sunken',
      )}
    >
      <input
        type="checkbox"
        checked={checked}
        onChange={onChange}
        className="h-3.5 w-3.5 accent-brand-600"
      />
      {glyph}
      <span className="flex-1 truncate">{label}</span>
      <span className="rounded bg-surface-sunken px-1 text-[10px] tabular-nums text-content-subtle">
        {count}
      </span>
    </label>
  )
}

function QuickPill({
  active,
  disabled,
  onClick,
  icon,
  label,
  count,
  tone,
}: {
  active: boolean
  disabled?: boolean
  onClick(): void
  icon: React.ReactNode
  label: string
  count?: number
  tone?: 'amber'
}) {
  const isAmber = tone === 'amber' && active
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition disabled:cursor-not-allowed disabled:opacity-50',
        isAmber
          ? 'border-transparent bg-amber-50 dark:bg-amber-500/10 text-amber-800 dark:text-amber-300 shadow-sm'
          : active
            ? 'border-content bg-content text-surface-raised shadow-sm'
            : 'border-edge-default bg-surface-raised text-content-muted hover:border-content hover:text-content',
      )}
    >
      {icon}
      <span>{label}</span>
      {typeof count === 'number' && count > 0 ? (
        <span
          className={cn(
            'rounded-full px-1.5 text-[10px] tabular-nums',
            isAmber
              ? 'bg-amber-100 dark:bg-amber-500/15 text-amber-800 dark:text-amber-300'
              : active
                ? 'bg-surface-raised/20 text-surface-raised'
                : 'bg-surface-sunken text-content-subtle',
          )}
        >
          {count}
        </span>
      ) : null}
    </button>
  )
}

function LifecyclePill({
  active,
  onClick,
  label,
  tone,
}: {
  active: boolean
  onClick(): void
  label: string
  tone: 'healthy' | 'progressing' | 'info' | 'degraded'
}) {
  const cls = active
    ? tone === 'healthy'
      ? 'border-transparent bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
      : tone === 'progressing'
        ? 'border-transparent bg-brand-500/10 text-brand-700 dark:text-brand-300'
        : tone === 'info'
          ? 'border-transparent bg-sky-50 dark:bg-sky-500/10 text-sky-700 dark:text-sky-300'
          : 'border-transparent bg-amber-50 dark:bg-amber-500/10 text-amber-800 dark:text-amber-300'
    : 'border-edge-default bg-surface-raised text-content-muted hover:border-content hover:text-content'
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'rounded-full border px-2.5 py-0.5 text-[11px] font-medium capitalize transition',
        cls,
      )}
    >
      {label}
    </button>
  )
}

function TagPill({
  active,
  onClick,
  label,
  count,
}: {
  active: boolean
  onClick(): void
  label: string
  count: number
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium transition',
        active
          ? 'bg-brand-500/15 text-brand-700 dark:text-brand-300'
          : 'bg-surface-sunken text-content-muted hover:text-content',
      )}
    >
      {label}
      <span className="opacity-70">{count}</span>
    </button>
  )
}

function TristateRow({
  label,
  value,
  onChange,
}: {
  label: string
  value: Tristate
  onChange(v: Tristate): void
}) {
  return (
    <div className="flex items-center justify-between gap-2 rounded-md px-2 py-1 text-[12px]">
      <span className="text-content">{label}</span>
      <div className="inline-flex rounded-md border border-edge-default bg-surface-raised p-0.5">
        <TristateBtn active={value === null} onClick={() => onChange(null)}>
          Any
        </TristateBtn>
        <TristateBtn active={value === true} onClick={() => onChange(true)} tone="emerald">
          Yes
        </TristateBtn>
        <TristateBtn active={value === false} onClick={() => onChange(false)} tone="amber">
          No
        </TristateBtn>
      </div>
    </div>
  )
}

function TristateBtn({
  active,
  onClick,
  tone,
  children,
}: {
  active: boolean
  onClick(): void
  tone?: 'emerald' | 'amber'
  children: React.ReactNode
}) {
  const cls = active
    ? tone === 'emerald'
      ? 'bg-emerald-100 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
      : tone === 'amber'
        ? 'bg-amber-100 dark:bg-amber-500/15 text-amber-800 dark:text-amber-300'
        : 'bg-surface-sunken text-content'
    : 'text-content-subtle hover:bg-surface-sunken hover:text-content'
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'inline-flex h-6 items-center rounded px-2 text-[10px] font-medium transition',
        cls,
      )}
    >
      {children}
    </button>
  )
}

/* ─────────── active filter chips (under the toolbar) ─────────── */

function ActiveFilterChips({
  filter,
  onFilter,
}: {
  filter: FilterState
  onFilter(next: FilterState): void
}) {
  const chips: Array<{ key: string; label: string; clear: () => void }> = []

  filter.kinds.forEach((k) => {
    chips.push({
      key: `kind:${k}`,
      label: `Kind: ${k}`,
      clear: () => {
        const next = new Set(filter.kinds)
        next.delete(k)
        onFilter({ ...filter, kinds: next })
      },
    })
  })
  filter.lifecycles.forEach((l) => {
    chips.push({
      key: `life:${l}`,
      label: `Lifecycle: ${l}`,
      clear: () => {
        const next = new Set(filter.lifecycles)
        next.delete(l)
        onFilter({ ...filter, lifecycles: next })
      },
    })
  })
  if (filter.owner !== 'all') {
    chips.push({
      key: 'owner',
      label: `Owner: ${parseRef(filter.owner).name}`,
      clear: () => onFilter({ ...filter, owner: 'all' }),
    })
  }
  if (filter.system !== 'all') {
    chips.push({
      key: 'system',
      label: `System: ${parseRef(filter.system).name}`,
      clear: () => onFilter({ ...filter, system: 'all' }),
    })
  }
  filter.tags.forEach((t) => {
    chips.push({
      key: `tag:${t}`,
      label: `Tag: ${t}`,
      clear: () => {
        const next = new Set(filter.tags)
        next.delete(t)
        onFilter({ ...filter, tags: next })
      },
    })
  })
  if (filter.quick !== 'all') {
    chips.push({
      key: 'quick',
      label: `Quick: ${filter.quick}`,
      clear: () => onFilter({ ...filter, quick: 'all' }),
    })
  }
  if (filter.hasOwner !== null) {
    chips.push({
      key: 'hasOwner',
      label: filter.hasOwner ? 'Has owner' : 'Missing owner',
      clear: () => onFilter({ ...filter, hasOwner: null }),
    })
  }
  if (filter.hasDocs !== null) {
    chips.push({
      key: 'hasDocs',
      label: filter.hasDocs ? 'Has docs' : 'Missing docs',
      clear: () => onFilter({ ...filter, hasDocs: null }),
    })
  }
  if (filter.hasRunbook !== null) {
    chips.push({
      key: 'hasRunbook',
      label: filter.hasRunbook ? 'Has runbook' : 'Missing runbook',
      clear: () => onFilter({ ...filter, hasRunbook: null }),
    })
  }

  if (chips.length === 0) return null

  return (
    <div className="flex flex-wrap items-center gap-1.5 rounded-b-xl border-t border-edge-subtle bg-surface-sunken/40 px-3 py-2 text-[11px]">
      <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-content-subtle">
        Active
      </span>
      {chips.map((c) => (
        <button
          key={c.key}
          type="button"
          onClick={c.clear}
          className="inline-flex items-center gap-1 rounded-full border border-edge-default bg-surface-raised px-2 py-0.5 font-medium text-content-muted shadow-sm transition hover:text-brand-700 dark:hover:text-brand-300 hover:bg-surface-hover/50"
        >
          {c.label}
          <span className="text-content-subtle">×</span>
        </button>
      ))}
      <button
        type="button"
        onClick={() => onFilter(emptyFilter())}
        className="ml-1 rounded-full px-2 py-0.5 text-content-muted underline-offset-2 hover:text-content hover:underline"
      >
        clear all
      </button>
    </div>
  )
}

/* ─────────── compact + table views ─────────── */

function CompactRow({
  entity,
  starred,
  onClick,
  first,
}: {
  entity: Entity
  starred: boolean
  onClick(): void
  first?: boolean
}) {
  const ref = entityRef(entity)
  return (
    <li
      role="option"
      aria-selected={false}
      tabIndex={0}
      data-entity-card
      aria-label={`${entity.metadata.title ?? entity.metadata.name} — ${entity.kind}`}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onClick()
        }
      }}
      className={cn(
        'group flex cursor-pointer items-center gap-3 px-4 py-2.5 transition hover:bg-surface-sunken/60 focus-visible:bg-surface-sunken focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand-500',
        !first && 'border-t border-edge-subtle',
      )}
    >
      <KindGlyph kind={entity.kind} type={entity.spec.type} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate text-[13px] font-semibold text-content">
            {entity.metadata.title ?? entity.metadata.name}
          </span>
          <span className="font-mono text-[10px] text-content-subtle">
            {entity.kind.toLowerCase()}:{entity.metadata.name}
          </span>
          <OriginTag origin={entity.origin} />
        </div>
        {entity.metadata.description ? (
          <div className="mt-0.5 truncate text-[11px] text-content-muted">
            {entity.metadata.description}
          </div>
        ) : null}
      </div>
      <div className="hidden flex-shrink-0 items-center gap-3 text-[11px] text-content-muted md:flex">
        {entity.spec.owner ? (
          <span className="inline-flex items-center gap-1">
            <IconUsers />
            {parseRef(entity.spec.owner).name}
          </span>
        ) : null}
        {entity.spec.lifecycle ? (
          <StatusBadge kind={LIFECYCLE_TONE[entity.spec.lifecycle]}>
            {entity.spec.lifecycle}
          </StatusBadge>
        ) : null}
      </div>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation()
          toggleStar(ref)
        }}
        aria-label={starred ? 'Unstar' : 'Star'}
        className={cn(
          'flex h-7 w-7 items-center justify-center rounded-full transition',
          starred
            ? 'bg-amber-50 dark:bg-amber-500/10 text-amber-500'
            : 'text-content-subtle opacity-0 hover:bg-surface-sunken hover:text-amber-500 group-hover:opacity-100',
        )}
      >
        {starred ? <IconStarFilled /> : <IconStar />}
      </button>
    </li>
  )
}

function TableView({
  rows,
  stars,
  onPick,
}: {
  rows: Entity[]
  stars: readonly string[]
  onPick(e: Entity): void
}) {
  return (
    <div className="overflow-hidden rounded-xl border border-edge-default bg-surface-raised shadow-sm">
      <div className="overflow-x-auto">
        <table className="w-full text-[12px]">
          <thead className="bg-surface-sunken/40 text-[10px] font-semibold uppercase tracking-[0.08em] text-content-subtle">
            <tr>
              <th className="w-8 px-2 py-2"></th>
              <th className="px-3 py-2 text-left">Name</th>
              <th className="px-3 py-2 text-left">Kind</th>
              <th className="px-3 py-2 text-left">Type</th>
              <th className="px-3 py-2 text-left">Lifecycle</th>
              <th className="px-3 py-2 text-left">Owner</th>
              <th className="px-3 py-2 text-left">System</th>
              <th className="px-3 py-2 text-left">Updated</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-edge-subtle">
            {rows.map((e) => {
              const ref = entityRef(e)
              const starred = stars.includes(ref)
              return (
                <tr
                  key={ref}
                  onClick={() => onPick(e)}
                  // Rows open the entity; give keyboard users the same path.
                  tabIndex={0}
                  aria-label={`Open ${e.metadata.title ?? e.metadata.name}`}
                  onKeyDown={(ev) => {
                    if (ev.target !== ev.currentTarget) return
                    if (ev.key === 'Enter' || ev.key === ' ') {
                      ev.preventDefault()
                      onPick(e)
                    }
                  }}
                  className="cursor-pointer transition hover:bg-surface-sunken/40 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand-500"
                >
                  <td className="px-2 py-2.5">
                    <button
                      type="button"
                      onClick={(ev) => {
                        ev.stopPropagation()
                        toggleStar(ref)
                      }}
                      aria-label={starred ? 'Unstar' : 'Star'}
                      className={cn(
                        'flex h-6 w-6 items-center justify-center rounded transition',
                        starred ? 'text-amber-500' : 'text-content-subtle hover:text-amber-500',
                      )}
                    >
                      {starred ? <IconStarFilled /> : <IconStar />}
                    </button>
                  </td>
                  <td className="px-3 py-2.5">
                    <div className="flex items-center gap-2">
                      <KindGlyph kind={e.kind} type={e.spec.type} />
                      <div className="min-w-0">
                        <div className="truncate font-medium text-content">
                          {e.metadata.title ?? e.metadata.name}
                        </div>
                        <div className="truncate font-mono text-[10px] text-content-subtle">
                          {e.metadata.name}
                        </div>
                      </div>
                    </div>
                  </td>
                  <td className="px-3 py-2.5 text-content-muted">{e.kind}</td>
                  <td className="px-3 py-2.5">
                    {e.spec.type ? (
                      <code className="rounded bg-surface-sunken px-1.5 py-0.5 text-[11px] text-content-muted">
                        {e.spec.type}
                      </code>
                    ) : (
                      <span className="text-content-subtle">—</span>
                    )}
                  </td>
                  <td className="px-3 py-2.5">
                    {e.spec.lifecycle ? (
                      <StatusBadge kind={LIFECYCLE_TONE[e.spec.lifecycle]}>
                        {e.spec.lifecycle}
                      </StatusBadge>
                    ) : (
                      <span className="text-content-subtle">—</span>
                    )}
                  </td>
                  <td className="px-3 py-2.5 text-content-muted">
                    {e.spec.owner ? (
                      parseRef(e.spec.owner).name
                    ) : (
                      <span className="text-content-subtle">—</span>
                    )}
                  </td>
                  <td className="px-3 py-2.5 text-content-muted">
                    {e.spec.system ? (
                      parseRef(e.spec.system).name
                    ) : (
                      <span className="text-content-subtle">—</span>
                    )}
                  </td>
                  <td className="px-3 py-2.5 text-content-muted">
                    {relativeTime(e.metadata.updatedAt ?? e.metadata.createdAt) || '—'}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}

/* ─────────── sort helper ─────────── */

function sortEntities(rows: Entity[], by: SortKey): Entity[] {
  const out = rows.slice()
  if (by === 'name') {
    out.sort((a, b) =>
      (a.metadata.title ?? a.metadata.name).localeCompare(b.metadata.title ?? b.metadata.name),
    )
  } else if (by === 'recent') {
    out.sort((a, b) =>
      (b.metadata.updatedAt ?? b.metadata.createdAt ?? '').localeCompare(
        a.metadata.updatedAt ?? a.metadata.createdAt ?? '',
      ),
    )
  } else if (by === 'lifecycle') {
    const order: Record<string, number> = {
      production: 0,
      staging: 1,
      experimental: 2,
      deprecated: 3,
      '': 4,
    }
    out.sort((a, b) => (order[a.spec.lifecycle ?? ''] ?? 4) - (order[b.spec.lifecycle ?? ''] ?? 4))
  } else if (by === 'score') {
    // Worst first: the reason to sort by readiness is to find what to fix.
    // Unscoreable kinds (Groups, Domains) go last, alphabetically.
    // Score each entity once: calling the scorer inside the comparator ran
    // every check ~2·n·log n times on a large catalog.
    const scores = new Map<Entity, number>()
    for (const e of out) {
      const sc = scoreEntity(e)
      scores.set(e, sc.checks.length ? sc.score : 101)
    }
    const val = (e: Entity) => scores.get(e) ?? 101
    out.sort(
      (a, b) =>
        val(a) - val(b) ||
        (a.metadata.title ?? a.metadata.name).localeCompare(b.metadata.title ?? b.metadata.name),
    )
  }
  return out
}

/* ─────────── entity card ─────────── */

/* ─────────── tech-stack detection ─────────── */

// The vocabulary (TECH_MAP, tones, groups) and the catalog ⇄ repository merge
// live in ~/data/catalog-tech-badges.ts, where they are unit-tested.

function TechPill({ badge }: { badge: TechBadge }) {
  return (
    <span
      className={cn(
        'inline-flex items-center rounded-md px-1.5 py-0.5 text-[10px] font-semibold ring-1 ring-inset',
        TECH_PILL[badge.tone],
      )}
    >
      {badge.label}
      {badge.version ? <span className="ml-1 font-mono font-medium opacity-80">{badge.version}</span> : null}
    </span>
  )
}

function TechBadges({ stack, max = 4 }: { stack: TechBadge[]; max?: number }) {
  if (!stack.length) return null
  const shown = stack.slice(0, max)
  const extra = stack.length - shown.length
  return (
    <div className="flex flex-wrap items-center gap-1">
      {shown.map((b) => (
        <TechPill key={b.label} badge={b} />
      ))}
      {extra > 0 ? (
        <span className="inline-flex items-center rounded-md bg-surface-sunken px-1.5 py-0.5 text-[10px] font-semibold text-content-muted ring-1 ring-inset ring-edge-subtle">
          ＋{extra}
        </span>
      ) : null}
    </div>
  )
}

/* ─────────── version + health signal ─────────── */

/**
 * `Entity.metadata` has no `annotations` field in the core model, but live
 * k8s-derived entities may carry one structurally. Read it defensively — the
 * same approach the scorecard engine uses — so a value surfaces the moment the
 * live mapper forwards it, and stays honestly absent until then.
 */
function entityAnnotations(e: Entity): Record<string, string> {
  const meta = e.metadata as EntityMetadata & { annotations?: Record<string, string> }
  return meta.annotations && typeof meta.annotations === 'object' ? meta.annotations : {}
}

/**
 * A display version, derived honestly: an explicit version annotation first,
 * then a version-shaped tag (`v1.4.2` / `1.4`). `undefined` when unknown — the
 * caller shows nothing rather than inventing a number.
 */
function entityVersion(e: Entity): string | undefined {
  const ann = entityAnnotations(e)
  const fromAnn = (
    ann['adhar.io/version'] ??
    ann['backstage.io/version'] ??
    ann['app.kubernetes.io/version'] ??
    ''
  ).trim()
  const raw = fromAnn || (e.metadata.tags ?? []).find((t) => /^v?\d+\.\d+(\.\d+)?$/.test(t.trim()))
  if (!raw) return undefined
  const v = raw.trim()
  return /^v/i.test(v) ? v : `v${v}`
}

/** Same-origin techdocs/docs URL if one is registered (link or annotation). */
function techDocsUrl(e: Entity): string | undefined {
  const fromLink = (e.metadata.links ?? []).find((l) => l.icon === 'docs')?.url
  if (fromLink) return fromLink
  const ann = entityAnnotations(e)
  const raw = (ann['backstage.io/techdocs-ref'] ?? ann['adhar.io/docs'] ?? '').trim()
  return raw && /^https?:/.test(raw) ? raw : undefined
}

function hasDocsLink(e: Entity): boolean {
  return (e.metadata.links ?? []).some((l) => l.icon === 'docs')
}

interface Health {
  label: string
  kind: StatusKind
}

function isStale(iso?: string): boolean {
  if (!iso) return false
  const ms = Date.now() - new Date(iso).getTime()
  if (Number.isNaN(ms) || ms < 0) return false
  return ms > 1000 * 60 * 60 * 24 * 180 // stale after ~6 months untouched
}

/** Grade → status tone (A/B green, C amber, D/F red). */
function gradeKind(grade: Grade): StatusKind {
  if (grade === 'A' || grade === 'B') return 'healthy'
  if (grade === 'C') return 'paused'
  return 'degraded'
}

/**
 * One clear health signal per entity, folding the amber "needs attention" dot,
 * the scorecard grade, lifecycle, and staleness into a single chip.
 */
function entityHealth(e: Entity, score: Scorecard): Health {
  if (score.grade === 'D' || score.grade === 'F') return { label: 'At risk', kind: 'degraded' }
  if (
    needsAttention(e) ||
    score.grade === 'C' ||
    e.spec.lifecycle === 'deprecated' ||
    isStale(e.metadata.updatedAt)
  ) {
    return { label: 'Needs update', kind: 'paused' }
  }
  return { label: 'Healthy', kind: 'healthy' }
}

function EntityCard({
  entity,
  starred,
  deployment,
  onClick,
  onOpen,
  onAsk,
  onDelete,
}: {
  entity: Entity
  starred: boolean
  /** Matched Argo CD state, for kinds that can be deployed. */
  deployment?: EntityDeployment
  onClick(): void
  /** Open the drawer on a specific tab. */
  onOpen(tab: DrawerTab): void
  onAsk(): void
  /** Remove the entity from the platform — opens the confirm dialog. */
  onDelete(): void
}) {
  const ref = entityRef(entity)
  const links = entity.metadata.links ?? []
  // "Monitor" — the workload's Grafana dashboard, alongside Source/Docs.
  const { url: monitorUrl } = useGrafanaMonitorUrl(
    { name: workloadNameOf(entityAnnotations(entity), entity.metadata.name), namespace: (entityAnnotations(entity)['adhar.io/namespace'] ?? '').trim() || undefined },
    entityAnnotations(entity)['adhar.io/grafana-dashboard'],
  )
  const ageLabel = relativeTime(entity.metadata.updatedAt ?? entity.metadata.createdAt)
  const score = scoreEntity(entity)
  const stack = techStack(entity)
  const generics = genericTags(entity)
  const version = entityVersion(entity)
  const health = entityHealth(entity, score)
  const docs = hasDocsLink(entity)
  const toast = useToast()
  const scoreable = score.checks.length > 0
  // Delete is offered only to someone RBAC lets delete it (hidden, not disabled).
  const canDelete = useEntityDeleteMode(entity) !== 'forbidden'

  // Everything a person might do from the card without opening it. Items
  // that would open on an empty tab are not offered.
  const menu: CardMenuItem[] = [
    { label: 'Open details', onSelect: () => onOpen('overview') },
    ...(deployment ? [{ label: 'Deployment', onSelect: () => onOpen('deploy') }] : []),
    ...(scoreable ? [{ label: 'Scorecard', onSelect: () => onOpen('scorecard') }] : []),
    'sep',
    { label: 'Ask Adhar AI', onSelect: onAsk },
    {
      label: 'Copy ref',
      onSelect: () => {
        navigator.clipboard
          ?.writeText(ref)
          .then(() => toast.success('Copied', { description: ref }))
          .catch(() => toast.error('Could not copy', { description: ref }))
      },
    },
    {
      // The drawer header's copy-link icon gave way to the widen toggle; the
      // link to an entity is still one click away here.
      label: 'Copy link',
      onSelect: () => {
        const url = `${globalThis.location.origin}/catalog?entity=${encodeURIComponent(ref)}`
        navigator.clipboard
          ?.writeText(url)
          .then(() => toast.success('Link copied', { description: url }))
          .catch(() => toast.error('Could not copy link', { description: url }))
      },
    },
    { label: starred ? 'Unstar' : 'Star', onSelect: () => toggleStar(ref) },
    ...(canDelete ? (['sep', { label: 'Delete…', tone: 'danger', onSelect: onDelete }] as CardMenuItem[]) : []),
  ]

  return (
    <div
      role="button"
      tabIndex={0}
      data-entity-card
      aria-label={`${entity.metadata.title ?? entity.metadata.name} — ${entity.kind}`}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onClick()
        }
      }}
      className={cn(
        // A floor on the height: cards in one row stretch to the tallest, and
        // the floor keeps a sparse row from collapsing into a strip while the
        // next row is twice as tall.
        'group relative flex h-full min-h-72 flex-col items-stretch overflow-hidden rounded-xl text-left',
        // A card is a raised surface, so it gets a hairline ring and a soft
        // shadow rather than a 1px border. The border read as a table cell at
        // five-across, and the grid looked like a spreadsheet.
        'border border-edge-default bg-surface-raised shadow-sm',
        'transition-[border-color,background-color] duration-200 ease-out',
        'hover:bg-surface-hover/50',
        'active:translate-y-0 active:duration-75 motion-reduce:transform-none motion-reduce:transition-none',
        'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500',
      )}
    >
      {/*
        A soft top highlight. One CSS gradient is what separates a surface that
        looks lit from a flat swatch, and it costs nothing — no extra element in
        the accessibility tree, no layout.
      */}
      <span
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-0 h-px bg-linear-to-r from-transparent via-white/50 to-transparent dark:via-white/10"
      />

      {/* Star and the actions menu, top-right. Both appear on hover; a set
          star stays visible because it is state, not an affordance. */}
      <div className="absolute right-2.5 top-2.5 z-10 flex items-center gap-1">
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            toggleStar(ref)
          }}
          aria-label={starred ? 'Unstar' : 'Star'}
          title={starred ? 'Remove from starred' : 'Add to starred'}
          className={cn(
            'inline-flex h-7 w-7 items-center justify-center rounded-full transition',
            starred
              ? 'bg-amber-50 dark:bg-amber-500/10 text-amber-500 shadow-sm'
              : 'text-content-subtle opacity-0 hover:bg-surface-sunken hover:text-amber-500 focus-visible:opacity-100 group-hover:opacity-100',
          )}
        >
          {starred ? <IconStarFilled /> : <IconStar />}
        </button>
        <CardMenu items={menu} label={`Actions for ${entity.metadata.title ?? entity.metadata.name}`} />
      </div>

      <div className="flex items-start gap-3.5 p-5 pr-20">
        <KindGlyph kind={entity.kind} type={entity.spec.type} size="lg" />
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-[15px] font-semibold leading-tight text-content">
            {entity.metadata.title ?? entity.metadata.name}
          </h3>
          {/*
            What this thing IS, not its ref. The line used to read
            `component:adhar-kit` directly under the heading "adhar-kit" — the
            name twice, plus a kind the glyph beside it already shows. The
            entity's type ("service", "library") is the fact that was missing,
            and the raw name earns its place only when the title differs from
            it.
          */}
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="truncate text-[11px] font-medium capitalize text-content-muted">
              {entity.spec.type ?? entity.kind}
            </span>
            {(entity.metadata.title ?? entity.metadata.name) !== entity.metadata.name ? (
              <span className="truncate font-mono text-[11px] text-content-subtle">
                {entity.metadata.name}
              </span>
            ) : null}
            {entity.spec.lifecycle ? <LifecycleTag lifecycle={entity.spec.lifecycle} /> : null}
            <OriginTag origin={entity.origin} />
            {version ? (
              <span className="font-mono text-[11px] font-semibold text-content" title="Registered version">
                {version}
              </span>
            ) : null}
          </div>
        </div>
      </div>
      {/*
        The description block always reserves three lines and the chip row
        always reserves one, whether or not there is anything to put in them.
        Cards sit in a grid: when a short description let the rows below it
        ride up, the status line and the deployment line landed at a different
        height on every card and the eye had to re-find them each time.
      */}
      <p
        className={cn(
          '-mt-1 line-clamp-3 min-h-[4.9em] px-5 text-[12px] leading-relaxed',
          entity.metadata.description ? 'text-content-muted' : 'text-content-subtle/70 italic',
        )}
      >
        {entity.metadata.description || 'No description yet.'}
      </p>
      {/* Tech and tags share ONE wrapping row. As two stacked rows a card with
          a single language and a single tag spent two lines on two chips. */}
      <div className="mt-2.5 flex min-h-[22px] flex-wrap items-center gap-1 px-5">
        {stack.length > 0 || generics.length > 0 ? (
          <>
            <TechBadges stack={stack} max={3} />
            {generics.slice(0, 3).map((t) => (
              <span
                key={t}
                className="rounded bg-surface-sunken px-1.5 py-0.5 text-[10px] text-content-muted"
              >
                {t}
              </span>
            ))}
          </>
        ) : null}
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 px-5 text-[11px] text-content-muted">
        {/* Health and score sit together because they are the same judgement
            at two resolutions — "At risk" IS grade D/F. */}
        <StatusBadge kind={health.kind} className="px-1.5 py-0 text-[10px]">
          {health.label}
        </StatusBadge>
        {scoreable ? <ScoreBadge score={score} /> : null}
        {entity.spec.owner ? (
          <span className="inline-flex items-center gap-1" title={`Owned by ${parseRef(entity.spec.owner).name}`}>
            <IconUsers />
            <span className="font-medium text-content">{parseRef(entity.spec.owner).name}</span>
          </span>
        ) : (
          // Stated, not alarmed. The health chip to its left is already the
          // card's alarm — and it is red BECAUSE of this.
          <span className="inline-flex items-center gap-1 text-content-subtle" title="No owner set">
            <IconUsers />
            no owner
          </span>
        )}
        {docs ? (
          <span
            className="inline-flex items-center gap-1 rounded bg-surface-sunken px-1.5 py-0.5 text-[10px] font-medium text-content-muted ring-1 ring-inset ring-edge-subtle"
            title="TechDocs registered"
          >
            <LinkGlyph icon="docs" />
            Docs
          </span>
        ) : null}
        {entity.spec.system ? (
          <span className="inline-flex items-center gap-1" title="System">
            <IconBox />
            <span className="font-medium text-content">{parseRef(entity.spec.system).name}</span>
          </span>
        ) : null}
        {entity.spec.domain ? (
          <span className="inline-flex items-center gap-1" title="Domain">
            <span className="text-content-subtle">in</span>
            <span className="font-medium text-content">{parseRef(entity.spec.domain).name}</span>
          </span>
        ) : null}
      </div>

      {/* Where it is running, from Argo CD — the fact a card most often
          exists to answer, and the one the catalog could not show before. */}
      {deployment ? <DeployLine dep={deployment} /> : null}

      <CardFacts entity={entity} score={score} />
      <div className="mt-auto flex items-center justify-between gap-3 border-t border-edge-subtle bg-surface-sunken/40 px-3 py-2 text-[11px]">
        <QuickLinks links={links} monitorUrl={entity.kind === 'Component' || entity.kind === 'Resource' ? monitorUrl : undefined} />
        <div className="flex shrink-0 items-center gap-2">
          {/* Age lives here, not in the status row above. It is the least
              urgent fact on the card. */}
          {ageLabel ? (
            <span
              className="inline-flex items-center gap-1 text-[10px] text-content-subtle"
              title="Last updated"
            >
              <IconClock />
              {ageLabel}
            </span>
          ) : null}
          <span
            className={cn(
              'font-mono text-[10px] uppercase tracking-wider text-content-subtle',
              // Translate as well as fade: motion toward the edge the drawer
              // opens from reads as an invitation, where a fade alone just
              // appears.
              'translate-x-1 opacity-0 transition-[opacity,transform,color] duration-200',
              'group-hover:translate-x-0 group-hover:text-brand-700 group-hover:opacity-100 dark:group-hover:text-brand-300',
              'motion-reduce:transform-none motion-reduce:transition-none',
            )}
          >
            open →
          </span>
        </div>
      </div>
    </div>
  )
}

/**
 * The card's deployment line: primary app health, sync, the environments it
 * rolls out to, and when the last sync finished. A deployable entity with no
 * matched Application says so plainly — that is a finding, not an absence.
 */
function DeployLine({ dep }: { dep: EntityDeployment }) {
  if (dep.isLoading || dep.isError) return null
  if (!dep.apps.length) {
    return (
      <div className="mt-2.5 flex items-center gap-1.5 px-5 text-[11px] text-content-subtle" title="No Argo CD Application matches this entity's name or its adhar.io/argocd-app annotation">
        <span className="h-1.5 w-1.5 rounded-full bg-slate-300 dark:bg-slate-600" />
        Not deployed via Argo CD
      </div>
    )
  }
  const p = dep.primary ?? dep.apps[0]
  const healthStatus = p.status.health.status
  const syncStatus = p.status.sync.status
  const dot =
    healthStatus === 'Healthy'
      ? 'bg-emerald-500'
      : healthStatus === 'Progressing'
        ? 'bg-sky-500 animate-pulse'
        : healthStatus === 'Degraded' || healthStatus === 'Missing'
          ? 'bg-rose-500'
          : healthStatus === 'Suspended'
            ? 'bg-amber-500'
            : 'bg-slate-400'
  const finished = p.status.operationState?.finishedAt
  const when = finished ? relativeTime(finished) : ''
  const envs = dep.environments.map((e) => e.label)
  return (
    <div
      className="mt-2.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 px-5 text-[11px] text-content-muted"
      title={`${dep.apps.length} Argo CD ${dep.apps.length === 1 ? 'application' : 'applications'}: ${dep.apps.map((a) => a.metadata.name).join(', ')}`}
    >
      <span className={cn('h-1.5 w-1.5 rounded-full', dot)} />
      <span className="font-medium text-content">{healthStatus}</span>
      <span className="text-content-subtle">·</span>
      <span className={syncStatus === 'OutOfSync' ? 'text-amber-700 dark:text-amber-300' : undefined}>{syncStatus}</span>
      {envs.length ? (
        <>
          <span className="text-content-subtle">·</span>
          <span>
            {envs.slice(0, 3).join(', ')}
            {envs.length > 3 ? ` +${envs.length - 3}` : ''}
          </span>
        </>
      ) : null}
      {when ? <span className="text-content-subtle">· synced {when}</span> : null}
    </div>
  )
}

type CardMenuItem = { label: string; onSelect(): void; tone?: 'danger' } | 'sep'

/**
 * The card's ⋯ menu. Opens on click, closes on outside click, Esc, or a
 * pick; every click inside stops propagating so the card itself does not
 * open underneath it.
 */
function CardMenu({ items, label }: { items: CardMenuItem[]; label: string }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    globalThis.addEventListener('mousedown', onDown)
    globalThis.addEventListener('keydown', onKey)
    return () => {
      globalThis.removeEventListener('mousedown', onDown)
      globalThis.removeEventListener('keydown', onKey)
    }
  }, [open])
  return (
    <div ref={ref} className="relative" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      <button
        type="button"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={cn(
          'inline-flex h-7 w-7 items-center justify-center rounded-full text-content-subtle transition hover:bg-surface-sunken hover:text-content focus-visible:opacity-100 group-hover:opacity-100',
          open ? 'bg-surface-sunken text-content opacity-100' : 'opacity-0',
        )}
      >
        <IconDots />
      </button>
      {open ? (
        <div
          role="menu"
          className="pop-in absolute right-0 top-8 z-20 w-44 rounded-lg border border-edge-default bg-surface-raised p-1 shadow-lg"
        >
          {items.map((it, i) =>
            it === 'sep' ? (
              <div key={`sep-${i}`} className="my-1 border-t border-edge-subtle" />
            ) : (
              <button
                key={it.label}
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false)
                  it.onSelect()
                }}
                className={cn(
                  'flex w-full items-center rounded-md px-2.5 py-1.5 text-left text-[12px] transition-colors',
                  it.tone === 'danger'
                    ? 'text-rose-700 hover:bg-rose-50 dark:text-rose-300 dark:hover:bg-rose-500/10'
                    : 'text-content hover:bg-surface-sunken',
                )}
              >
                {it.label}
              </button>
            ),
          )}
        </div>
      ) : null}
    </div>
  )
}

/**
 * The second row of detail a wider card can afford: what the entity is wired
 * to, and how it scores per category.
 *
 * Relations show counts with a label, not the refs themselves — three API names
 * do not fit on a card, but "3 APIs · 2 deps" tells a reader whether this is a
 * leaf or a hub before they open it. The readiness row lists the categories
 * that are NOT fully passing, since the ones that pass carry no action.
 */
function CardFacts({ entity, score }: { entity: Entity; score: Scorecard }) {
  const provides = entity.spec.providesApis?.length ?? 0
  const consumes = entity.spec.consumesApis?.length ?? 0
  const deps = entity.spec.dependsOn?.length ?? 0
  const relations: string[] = []
  if (provides) relations.push(`${provides} API${provides === 1 ? '' : 's'} provided`)
  if (consumes) relations.push(`${consumes} consumed`)
  if (deps) relations.push(`${deps} ${deps === 1 ? 'dependency' : 'dependencies'}`)

  // Categories with at least one failing check, worst first.
  const weak = CHECK_CATEGORIES
    .map((cat) => ({ cat, s: score.byCategory[cat] }))
    .filter(({ s }) => s && s.total > 0 && s.pass < s.total)
    .sort((a, b) => a.s.pass / a.s.total - b.s.pass / b.s.total)
    .slice(0, 3)

  const scoreable = score.checks.length > 0
  if (!relations.length && !weak.length && !scoreable) return null
  return (
    <div className="mt-3 space-y-1.5 px-5 pb-1 text-[11px]">
      {/* One segment per category, coloured by its score — the whole
          scorecard in a glance, before the chips below say which ones need
          work. */}
      {scoreable ? (
        <div className="flex items-center gap-2" aria-label="Readiness by category">
          <span className="text-content-subtle">Readiness</span>
          <div className="flex flex-1 items-center gap-1">
            {CHECK_CATEGORIES.map((cat) => {
              const b = score.byCategory[cat]
              const na = !b || b.total === 0
              const pct = na ? 0 : b.score
              return (
                <span
                  key={cat}
                  title={na ? `${CATEGORY_LABEL[cat]}: not applicable` : `${CATEGORY_LABEL[cat]}: ${b.pass}/${b.total} checks (${pct}%)`}
                  className="relative h-1.5 flex-1 overflow-hidden rounded-full bg-surface-sunken ring-1 ring-inset ring-edge-subtle"
                >
                  {na ? null : (
                    <span
                      className={cn('absolute inset-y-0 left-0 rounded-full', scoreTone(pct).dot)}
                      style={{ width: `${Math.max(pct, 8)}%` }}
                    />
                  )}
                </span>
              )
            })}
          </div>
        </div>
      ) : null}
      {relations.length ? (
        <div className="flex flex-wrap items-center gap-x-2 text-content-muted">
          <span className="text-content-subtle">Relations</span>
          <span className="text-content">{relations.join(' · ')}</span>
        </div>
      ) : null}
      {weak.length ? (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-content-subtle">Needs work</span>
          {weak.map(({ cat, s }) => (
            <span
              key={cat}
              className="rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-500/10 dark:text-amber-300"
              title={`${CATEGORY_LABEL[cat]}: ${s.pass}/${s.total} checks passing`}
            >
              {CATEGORY_LABEL[cat]} {s.pass}/{s.total}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  )
}

function QuickLinks({ links, monitorUrl }: { links: Entity['metadata']['links']; monitorUrl?: string }) {
  if ((!links || !links.length) && !monitorUrl) {
    return <span className="text-content-subtle">no links</span>
  }
  return (
    <div className="flex flex-wrap items-center gap-1">
      {monitorUrl ? <MonitorButton url={monitorUrl} compact /> : null}
      {(links ?? []).slice(0, 4).map((l) => (
        <a
          key={l.url}
          href={l.url}
          target="_blank"
          rel="noreferrer"
          onClick={(e) => e.stopPropagation()}
          className="inline-flex min-h-8 items-center gap-1 rounded-md bg-surface-raised px-2 py-1 text-[10px] font-medium text-content-muted ring-1 ring-edge-default hover:bg-brand-500/10 hover:text-brand-700 dark:hover:text-brand-300 sm:min-h-0 sm:px-1.5"
          title={l.title}
        >
          <LinkGlyph icon={l.icon} />
          <span>{l.title}</span>
        </a>
      ))}
    </div>
  )
}

/* ─────────── scorecard + origin ─────────── */

/* Scoring now lives in the shared engine (`~/data/scorecard.ts`) so the
 * catalog badge, the drawer, and the /scorecards dashboard all agree. */

function scoreTone(pct: number): { dot: string; text: string; ring: string } {
  if (pct >= 80) {
    return { dot: 'bg-emerald-500', text: 'text-emerald-700 dark:text-emerald-300', ring: 'ring-edge-default' }
  }
  if (pct >= 50) return { dot: 'bg-amber-500', text: 'text-amber-800 dark:text-amber-300', ring: 'ring-edge-default' }
  return { dot: 'bg-rose-500', text: 'text-rose-700 dark:text-rose-300', ring: 'ring-edge-default' }
}

function ScoreBadge({ score }: { score: Scorecard }) {
  const t = scoreTone(score.score)
  const ok = score.checks.filter((c) => c.pass).length
  return (
    <span
      title={`Scorecard ${score.grade}: ${ok}/${score.checks.length} readiness checks passing`}
      aria-label={`Readiness score ${score.score} percent, grade ${score.grade}`}
      className={cn(
        'inline-flex items-center gap-1 rounded-full bg-surface-raised px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums ring-1',
        t.text,
        t.ring,
      )}
    >
      <span className={cn('h-1.5 w-1.5 rounded-full', t.dot)} />
      {score.score}
      {/* Without a denominator a red "14" in a card corner reads as a count of
          something wrong, not as a readiness score out of 100. */}
      <span className="font-normal opacity-60">/100</span>
    </span>
  )
}

const ORIGIN_LABEL: Record<EntityOrigin, string> = {
  live: 'Live',
  registered: 'Registered',
  seed: 'Sample',
}

const ORIGIN_HINT: Record<EntityOrigin, string> = {
  live: 'Live — discovered from the cluster',
  registered: 'Registered — added via catalog-info',
  seed: 'Sample entity',
}

/**
 * Provenance is a quiet signal, not a headline — a small coloured dot plus a
 * normal-case label rather than a loud uppercase pill, so it reads cleanly next
 * to the entity ref instead of competing with the title.
 */
function OriginTag({ origin }: { origin?: EntityOrigin }) {
  if (!origin || origin === 'seed') return null
  const dot = origin === 'live' ? 'bg-emerald-500' : 'bg-sky-500'
  return (
    <span
      title={ORIGIN_HINT[origin]}
      className="inline-flex shrink-0 items-center gap-1 text-[10px] font-medium text-content-subtle"
    >
      <span className={cn('h-1.5 w-1.5 rounded-full', dot)} />
      {ORIGIN_LABEL[origin]}
    </span>
  )
}

/* Lifecycle accent + tag — calm, consistent tones shared by card & drawer. */

const LIFECYCLE_TAG_CLS: Record<Lifecycle, string> = {
  production:
    'bg-emerald-50 text-emerald-700 ring-transparent dark:bg-emerald-500/10 dark:text-emerald-300',
  staging:
    'bg-sky-50 text-sky-700 ring-transparent dark:bg-sky-500/10 dark:text-sky-300',
  experimental:
    'bg-violet-50 text-violet-700 ring-transparent dark:bg-violet-500/10 dark:text-violet-300',
  deprecated:
    'bg-amber-50 text-amber-800 ring-transparent dark:bg-amber-500/10 dark:text-amber-300',
}

const LIFECYCLE_DOT_CLS: Record<Lifecycle, string> = {
  production: 'bg-emerald-500',
  staging: 'bg-sky-500',
  experimental: 'bg-violet-500',
  deprecated: 'bg-amber-500',
}

/** A calm lifecycle chip: coloured dot + lowercase label, subtle ring. */
function LifecycleTag({ lifecycle }: { lifecycle: Lifecycle }) {
  return (
    <span
      title={`Lifecycle: ${lifecycle}`}
      className={cn(
        'inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium capitalize ring-1 ring-inset',
        LIFECYCLE_TAG_CLS[lifecycle],
      )}
    >
      <span className={cn('h-1.5 w-1.5 rounded-full', LIFECYCLE_DOT_CLS[lifecycle])} />
      {lifecycle}
    </span>
  )
}

function relativeTime(iso?: string): string {
  if (!iso) return ''
  const ms = Date.now() - new Date(iso).getTime()
  if (Number.isNaN(ms) || ms < 0) return ''
  const s = Math.floor(ms / 1000)
  if (s < 60) return 'just now'
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h}h ago`
  const d = Math.floor(h / 24)
  if (d < 14) return `${d}d ago`
  const w = Math.floor(d / 7)
  if (w < 8) return `${w}w ago`
  const mo = Math.floor(d / 30)
  if (mo < 12) return `${mo}mo ago`
  const y = Math.floor(d / 365)
  return `${y}y ago`
}

/* ─────────── shared section header ─────────── */

const KIND_PLURAL: Record<EntityKind, string> = {
  Component: 'Components',
  API: 'APIs',
  Resource: 'Resources',
  System: 'Systems',
  Domain: 'Domains',
  Group: 'Groups',
  User: 'Users',
}

/**
 * "Ask Adhar AI" about one entity: a question already scoped to it, so the
 * answer comes back grounded in this thing rather than the whole cluster.
 */
function askAboutEntity(ai: ReturnType<typeof useAi>, e: Entity): void {
  const title = e.metadata.title ?? e.metadata.name
  ai.ask({
    title,
    prompt: `Tell me about ${entityRef(e)} (${title}, a ${e.spec.type ?? e.kind.toLowerCase()}). Summarise what it is and who owns it, its deployment and health right now, what its scorecard says needs fixing, and what I should look at first.`,
  })
}

/** Things that run somewhere, and so can have an Argo CD Application. */
function isDeployableKind(e: Entity): boolean {
  return e.kind === 'Component' || e.kind === 'Resource'
}

/**
 * Section the grid by a shared attribute. Entities without the attribute go
 * in a trailing "No system" / "No owner" group rather than vanishing — for
 * a catalog those gaps are the point.
 */
function groupEntities(
  rows: Entity[],
  by: GroupKey,
): Array<{ key: string; label: string; items: Entity[] }> {
  if (by === 'none') return [{ key: 'all', label: '', items: rows }]
  const keyOf = (e: Entity): string => {
    if (by === 'system') return e.spec.system ? parseRef(e.spec.system).name : ''
    if (by === 'owner') return e.spec.owner ? parseRef(e.spec.owner).name : ''
    if (by === 'kind') return KIND_PLURAL[e.kind]
    return e.spec.lifecycle ?? ''
  }
  const map = new Map<string, Entity[]>()
  for (const e of rows) {
    const k = keyOf(e)
    map.set(k, [...(map.get(k) ?? []), e])
  }
  const missing = by === 'system' ? 'No system' : by === 'owner' ? 'No owner' : 'No lifecycle'
  return [...map.entries()]
    .map(([k, items]) => ({
      key: k || '~',
      label: k ? (by === 'lifecycle' ? k.charAt(0).toUpperCase() + k.slice(1) : k) : missing,
      items,
    }))
    .sort((a, b) => Number(a.key === '~') - Number(b.key === '~') || a.label.localeCompare(b.label))
}

function SectionHeader({
  eyebrow,
  title,
  right,
}: {
  eyebrow: string
  title: string
  right?: React.ReactNode
}) {
  return (
    <div>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <div className="text-[10px] font-semibold uppercase tracking-[0.14em] text-content-subtle">
          {eyebrow}
        </div>
        {right ? <div className="text-[11px] text-content-muted">{right}</div> : null}
      </div>
      <h2 className="mt-1 text-[17px] font-semibold tracking-tight text-content sm:text-[18px]">{title}</h2>
    </div>
  )
}

/* ─────────── entity drawer ─────────── */

type DrawerTab = 'overview' | 'api' | 'deploy' | 'composition' | 'tech' | 'docs' | 'metrics' | 'relations' | 'scorecard' | 'raw'

function EntityDrawer({
  entity,
  initialTab,
  siblings,
  onNavigate,
  onClose,
  catalog,
  onPick,
  stars,
  onDelete,
}: {
  entity: Entity
  /** Open on this tab — a card's menu jumps straight to Deployment or Scorecard. */
  initialTab?: DrawerTab
  /** The list this entity was opened from, in its on-screen order, for ‹ › navigation. */
  siblings?: Entity[]
  onNavigate?(e: Entity): void
  onClose(): void
  catalog: Entity[]
  onPick(e: Entity): void
  stars: readonly string[]
  /** Remove the entity from the platform — opens the confirm dialog. */
  onDelete?(): void
}) {
  const ref = entityRef(entity)
  const starred = isStarred(stars, ref)
  const score = scoreEntity(entity)
  const activity = buildActivity(entity)
  const apiDef = entity.kind === 'API' ? parseApiDefinition(entity.spec.definition) : null
  const closeBtnRef = useRef<HTMLButtonElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const [metricRange, setMetricRange] = useState<RangeId>('1h')
  // Which environment the Metrics tab reads. Unset means the default: prod
  // when the service runs there (what the tab always showed), else its first
  // environment. The service runs once per environment, so the tab must say
  // which one it is charting and let you pick another.
  const [metricsEnvKey, setMetricsEnvKey] = useState<string | undefined>(undefined)
  const ai = useAi()
  // XR-backed apps get "Delete application…", others the teardown — each RBAC-gated.
  const deleteMode = useEntityDeleteMode(entity)

  // Where this entity sits in the list it was opened from.
  const position = useMemo(() => {
    if (!siblings?.length) return null
    const i = siblings.findIndex((e) => entityRef(e) === ref)
    return i < 0 ? null : { index: i, prev: siblings[i - 1], next: siblings[i + 1] }
  }, [siblings, ref])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Only the topmost dialog answers keys: with the delete confirmation
      // (portalled after this drawer) open, one Esc closed both.
      const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]')
      if (dialogs.length && dialogs[dialogs.length - 1] !== drawerRootRef.current) return
      if (e.key === 'Escape') {
        // A nested surface (the graph's full-screen overlay) already used it.
        if (e.defaultPrevented) return
        onClose()
        return
      }
      // ← → step through the list. Not while typing, and not with modifiers
      // (⌘← is "back" in the browser and should stay that way).
      if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const t = e.target as HTMLElement | null
        const tag = t?.tagName?.toLowerCase()
        if (tag === 'input' || tag === 'textarea' || tag === 'select' || t?.isContentEditable) return
        const target = e.key === 'ArrowLeft' ? position?.prev : position?.next
        if (target && onNavigate) {
          e.preventDefault()
          onNavigate(target)
        }
      }
    }
    globalThis.addEventListener('keydown', onKey)
    return () => globalThis.removeEventListener('keydown', onKey)
  }, [onClose, onNavigate, position])

  const drawerRootRef = useRef<HTMLDivElement | null>(null)

  // Focus management: move focus into the drawer on open, restore it to the
  // element that opened the drawer (the card) on close.
  useEffect(() => {
    const previouslyFocused =
      typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null
    closeBtnRef.current?.focus()
    return () => previouslyFocused?.focus?.()
  }, [])

  const linked = (refs: string[] | undefined): Entity[] =>
    (refs ?? []).map((r) => findEntity(catalog, r)).filter((e): e is Entity => Boolean(e))

  const provides = linked(entity.spec.providesApis)
  const consumes = linked(entity.spec.consumesApis)
  const dependsOn = linked(entity.spec.dependsOn)
  const ownerEnt = entity.spec.owner ? findEntity(catalog, entity.spec.owner) : undefined
  const systemEnt = entity.spec.system ? findEntity(catalog, entity.spec.system) : undefined
  const domainEnt = entity.spec.domain ? findEntity(catalog, entity.spec.domain) : undefined
  const ownedBy = catalog.filter((e) => e.spec.owner === entityRef(entity))
  const childComponents =
    entity.kind === 'System'
      ? catalog.filter((e) => e.spec.system === entityRef(entity))
      : entity.kind === 'Domain'
        ? catalog.filter((e) => e.spec.domain === entityRef(entity))
        : []
  // Reverse edges for API entities so the dependency view is navigable both ways.
  const selfRef = entityRef(entity)
  const definedBy =
    entity.kind === 'API' && entity.spec.definition && !apiDef
      ? [findEntity(catalog, entity.spec.definition)].filter((e): e is Entity => Boolean(e))
      : []
  const providedBy =
    entity.kind === 'API'
      ? catalog.filter((e) => (e.spec.providesApis ?? []).includes(selfRef))
      : []
  const consumedBy =
    entity.kind === 'API'
      ? catalog.filter((e) => (e.spec.consumesApis ?? []).includes(selfRef))
      : []

  // Tags and annotations, then whatever the repository's build files add —
  // that is where the Java and Spring Boot versions actually live.
  const giteaPublic = useToolPublicUrl('gitea')
  const generics = genericTags(entity)
  const version = entityVersion(entity)
  const health = entityHealth(entity, score)
  const docsUrl = techDocsUrl(entity)
  // Controlled so a link inside one panel can move the reader to another —
  // "Read here →" on the tech-stack panel opens the docs tab in place.
  // The Resources tab's id is `composition` (its first name); `?tab=resources`
  // — the Argo CD view's old id — is an alias for it.
  const [tab, setTab] = useState<DrawerTab>(drawerTabAlias(initialTab) ?? 'overview')
  // Wide mode: the header toggle (shared by every side drawer) and the
  // TechDocs "Wide view" button drive the same remembered preference. The
  // older TechDocs-only key seeds it the first time.
  const width = useDrawerWidth('catalog.entity', { base: 'max-w-4xl', legacy: () => readDocsLayout().wide })
  const docsWide = width.wide
  const setWide = width.setWide
  // A menu action on another card while this drawer is open asks for a tab;
  // plain navigation between entities keeps the tab you were on.
  useEffect(() => {
    if (initialTab) setTab(drawerTabAlias(initialTab) ?? 'overview')
  }, [initialTab, ref])
  useEffect(() => {
    bodyRef.current?.scrollTo({ top: 0 })
  }, [tab, ref])
  // Live metrics apply to anything that actually runs: a Component or Resource
  // the catalog resolved to a workload. `adhar.io/grafana-dashboard` pins a
  // dashboard when the team has one.
  const relationCount =
    provides.length +
    consumes.length +
    dependsOn.length +
    ownedBy.length +
    childComponents.length +
    definedBy.length +
    providedBy.length +
    consumedBy.length
  const hasRelations = relationCount > 0 || Boolean(apiDef)
  const isTechKind = entity.kind === 'Component' || entity.kind === 'API' || entity.kind === 'Resource'
  const scoreable = score.checks.length > 0

  // Live deployment / GitOps signals (ArgoCD, matched to this entity by name).
  // Only query ArgoCD for entities that can actually be deployed — Users,
  // Groups, Domains never hit the proxy.
  const ann = entityAnnotations(entity)
  const isDeployable = entity.kind === 'Component' || entity.kind === 'Resource'
  const wantsDeploy =
    isDeployable ||
    Boolean(repoUrlFor(entity)) ||
    Boolean(ann['adhar.io/argocd-app'] || ann['adhar.io/ci'] || ann['adhar.io/ci-pipeline'])
  const deployment = useEntityDeployment(entity, wantsDeploy)
  // The platform objects behind the entity (composite, claim, Argo apps) — the
  // Composition tab's roots and the Raw tab's resource picker.
  const composition = useCompositionRoots(entity, deployment.apps, entity.kind !== 'User')
  // The repository: the entity's own annotation or link when it has one,
  // otherwise the Argo CD source the control plane deploys it from. Without the
  // fallback a scaffolded service showed "No repository linked" and an empty
  // tech stack and docs, while its Argo CD app knew the repo all along.
  const repoUrl = repoUrlFor(entity) ?? repoUrlFromDeployment(deployment, giteaPublic)
  const enriched = useMemo(() => withRepoLink(entity, repoUrl), [entity, repoUrl])
  const repoTech = useRepoTechStack(enriched, giteaPublic)
  const stack = useMemo(() => withRepoTech(techStack(entity), repoTech.data?.tech), [entity, repoTech.data])
  // The API contract: the OpenAPI / Swagger document the service's repository
  // ships (catalog-info's kind: API, else api/openapi.yaml), or the definition
  // an API entity carries. A library or a docs repo serves no HTTP API.
  const wantsSpec = entity.kind === 'Component' && entity.spec.type !== 'library' && entity.spec.type !== 'documentation'
  const repoSpec = useRepoApiSpec(enriched, giteaPublic, wantsSpec)
  const inlineSpec = useMemo(() => (entity.kind === 'API' ? parseApiSpecText(entity.spec.definition) : null), [entity])
  const specDoc = repoSpec.data?.doc ?? inlineSpec
  // Where Prometheus should look. The namespace is pinned only when it is
  // KNOWN to be the Kubernetes one — the `adhar.io/namespace` annotation or
  // the Argo CD destination. The entity's own namespace is a catalog grouping
  // (every platform workload here runs in `adhar-system`), and scoping to it
  // was why the Metrics tab showed "No series" on every panel.
  const metricTarget = useMemo(() => {
    if (entity.kind !== 'Component' && entity.kind !== 'Resource') return null
    const ann = entityAnnotations(entity)
    const name = workloadNameOf(ann, entity.metadata.name)
    // Argo CD's managed resources say where the workload really runs; the
    // annotation and the destination are fallbacks (the destination is only a
    // default, and scaffolded services pin their own namespace).
    const chosen = metricsEnvKey ? deployment.environments.find((e) => e.key === metricsEnvKey) : undefined
    const namespace = (chosen ? workloadNamespace(chosen.app) : undefined) ||
      deployment.namespace || (ann['adhar.io/namespace'] ?? '').trim() || deployment.primary?.spec.destination.namespace || undefined
    return name ? { name, namespace } : null
  }, [entity, deployment.primary, deployment.namespace, deployment.environments, metricsEnvKey])
  // The environment the Metrics tab is showing, for the switcher's highlight.
  const metricsEnvShown = metricsEnvKey ??
    deployment.environments.find((e) => e.app === deployment.primary)?.key
  const { url: monitorUrl, grafanaBase } = useGrafanaMonitorUrl(
    metricTarget ?? { name: entity.metadata.name },
    entityAnnotations(entity)['adhar.io/grafana-dashboard'],
  )
  // Where the thing actually IS. Asked for the same entities as the deployment
  // query: a Group or a Domain has no HTTP surface, so it never hits the API.
  const routes = useEntityRoutes(entity, wantsDeploy, deployment.namespace)
  const pub = usePublicUrl()
  // Routes come from HTTPRoutes and Ingresses — public hostnames as a rule,
  // but a fallback that names the Service is still rewritten to something a
  // browser can open.
  const routeList = useMemo(() => routes.routes.map((r) => (pub(r.url) === r.url ? r : { ...r, url: pub(r.url) })), [routes.routes, pub])
  // The header offers only what a browser can open: a route still naming a
  // Service (`shop.apps.svc`) is listed on the Deployment tab, not as "Open".
  const headerRoutes = useMemo(() => routeList.filter((r) => isBrowsableUrl(r.url)), [routeList])
  // The running service's own Swagger UI, where its framework serves one (springdoc, Quarkus, FastAPI).
  const specLinks = useMemo((): ApiSpecLinks => {
    const ui = swaggerUiPath(stack.flatMap((b) => (b.key ? [b.key] : [])))
    const base = headerRoutes[0]?.url.replace(/\/+$/, '')
    return {
      ...(ui && base ? { swaggerUi: `${base}${ui}` } : {}),
      ...(repoSpec.data?.fileUrl ? { fileUrl: repoSpec.data.fileUrl } : {}),
      ...(repoSpec.data?.rawUrl ? { rawUrl: repoSpec.data.rawUrl } : {}),
    }
  }, [stack, headerRoutes, repoSpec.data])
  const headerLinks = entity.metadata.links ?? []
  // A library or a docs repo that runs nowhere has no workload dashboard to
  // open — Grafana would show an empty board. A pinned dashboard still shows.
  const runsNowhere = (entity.spec.type === 'library' || entity.spec.type === 'documentation') &&
    deployment.apps.length === 0 && routeList.length === 0 && !entityAnnotations(entity)['adhar.io/grafana-dashboard']
  const showMonitor = Boolean(monitorUrl) && !runsNowhere && !headerLinks.some((l) => l.icon === 'dashboard')
  const showDeploy = wantsDeploy || deployment.apps.length > 0
  const deployBadge =
    deployment.apps.length > 0
      ? { kind: argoHealthKind(deployment.primary?.status.health.status), value: deployment.apps.length }
      : undefined

  // Ordered by how often a person needs them: state first, reference last.
  const tabs: TabDef<DrawerTab>[] = [
    { id: 'overview', label: 'Overview' },
    {
      // Highlighted beside Overview: the contract is the first thing a consumer of a service needs.
      id: 'api',
      label: 'API',
      hidden: !specDoc,
      badge: specDoc ? { kind: 'healthy', value: specDoc.format === 'openapi' ? 'OpenAPI' : 'Swagger' } : undefined,
    },
    {
      id: 'deploy',
      label: 'Deployment',
      hidden: !showDeploy,
      badge: deployBadge,
    },
    {
      id: 'composition',
      label: 'Resources',
      // Composition graph + Argo CD app views. Hidden only when there is
      // neither a composite nor an Argo CD app — but a discovery failure
      // (RBAC) is shown, so the reason is visible rather than the tab missing.
      hidden: composition.roots.length === 0 && !composition.error && deployment.apps.length === 0,
      badge: compositionBadge(composition) ?? (deployment.apps.length ? deployBadge : undefined),
    },
    {
      id: 'scorecard',
      label: 'Scorecard',
      hidden: !scoreable,
      badge: { kind: gradeKind(score.grade), value: score.grade },
    },
    {
      id: 'relations',
      label: 'Relations',
      hidden: !hasRelations,
      badge: relationCount > 0 ? relationCount : undefined,
    },
    {
      id: 'metrics',
      label: 'Metrics',
      hidden: !metricTarget,
      badge: monitorUrl ? { kind: 'healthy', value: 'live' } : undefined,
    },
    { id: 'tech', label: 'Tech stack', hidden: !(stack.length || version || isTechKind) },
    {
      id: 'docs',
      label: 'TechDocs',
      hidden: !(docsUrl || entity.kind === 'Component'),
      badge: docsUrl ? { kind: 'healthy', value: '✓' } : undefined,
    },
    { id: 'raw', label: 'Raw' },
  ]
  // Following a relation chip to a Group while on Deployment would leave the
  // drawer on a tab that entity does not have; fall back to Overview.
  const effectiveTab: DrawerTab = tabs.some((t) => t.id === tab && !t.hidden) ? tab : 'overview'
  const failing = score.checks.filter((c) => !c.pass)
  const ownerName = ownerEnt
    ? (ownerEnt.metadata.title ?? ownerEnt.metadata.name)
    : entity.spec.owner
      ? parseRef(entity.spec.owner).name
      : undefined
  if (typeof document === 'undefined') return null

  return createPortal(
    <div ref={drawerRootRef} className="fixed inset-0 z-[60] flex justify-end" role="dialog" aria-modal="true">
      <button
        type="button"
        aria-label="Close"
        className="absolute inset-0 bg-scrim/40 backdrop-blur-[2px]"
        onClick={onClose}
      />
      <aside
        className={cn(
          'relative flex h-full w-full flex-col overflow-hidden shadow-xl sm:border-l sm:border-edge-default',
          // Raw reads as a document: white, not the tinted canvas the other tabs' cards sit on.
          effectiveTab === 'raw' ? 'bg-surface-raised' : 'bg-surface-canvas',
          width.className,
        )}
      >
        {/*
          The header is the drawer's anchor: it stays while the tabs change under
          it, so it carries a tint of its own. Flat and borderless, it read as
          the first row of the content rather than as the frame around it.
        */}
        <header className="relative border-b border-edge-default bg-surface-raised px-4 py-3 sm:px-6 sm:py-4">
          {/* On a phone the action cluster takes the first row on its own and the
              title gets the full width beneath it; from sm up it sits to the
              right of the title as before. */}
          <div className="flex flex-wrap items-start gap-x-3.5 gap-y-2 sm:flex-nowrap">
            <KindGlyph kind={entity.kind} type={entity.spec.type} size="lg" />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] font-semibold uppercase tracking-wider text-content-subtle">
                <span>
                  {entity.kind}
                  {entity.spec.type ? <span className="font-medium normal-case tracking-normal text-content-muted"> · {entity.spec.type}</span> : null}
                </span>
                {entity.spec.lifecycle ? (
                  <StatusBadge kind={LIFECYCLE_TONE[entity.spec.lifecycle]}>
                    {entity.spec.lifecycle}
                  </StatusBadge>
                ) : null}
                <StatusBadge kind={health.kind}>{health.label}</StatusBadge>
                {version ? (
                  <span className="rounded bg-surface-sunken px-1.5 py-0.5 font-mono text-[11px] font-semibold normal-case tracking-normal text-content">
                    {version}
                  </span>
                ) : null}
                <OriginTag origin={entity.origin} />
              </div>
              <h2 className="mt-1 text-[20px] font-semibold leading-tight tracking-tight text-content sm:truncate sm:text-[22px]">
                {entity.metadata.title ?? entity.metadata.name}
              </h2>
              <div className="mt-1 truncate font-mono text-[11px] text-content-muted" title={ref}>{ref}</div>
              {entity.metadata.description ? (
                <p className="mt-2 line-clamp-2 max-w-2xl text-[13px] leading-relaxed text-content-muted sm:line-clamp-none sm:text-sm">
                  {entity.metadata.description}
                </p>
              ) : null}
            </div>

            {/* Right cluster: where you are in the list, then what you can do
                to the entity, then what you can do to the drawer itself. */}
            <div className="order-first flex w-full shrink-0 items-center justify-end gap-1 sm:order-none sm:w-auto">
              {position && siblings && siblings.length > 1 ? (
                <div
                  role="group"
                  aria-label="Move through the list"
                  className="mr-1 hidden h-8 items-center rounded-lg border border-edge-default bg-surface-raised text-[11px] text-content-muted sm:flex"
                >
                  <button
                    type="button"
                    disabled={!position.prev}
                    onClick={() => position.prev && onNavigate?.(position.prev)}
                    aria-label="Previous entity"
                    aria-keyshortcuts="ArrowLeft"
                    title="Previous (←)"
                    className={cn(HEADER_ICON_BTN, 'h-full w-7 rounded-r-none disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-content-subtle')}
                  >
                    <IconChevronLeft />
                  </button>
                  <span className="px-1 font-mono tabular-nums" aria-live="polite">
                    {position.index + 1}
                    <span className="text-content-subtle"> / {siblings.length}</span>
                  </span>
                  <button
                    type="button"
                    disabled={!position.next}
                    onClick={() => position.next && onNavigate?.(position.next)}
                    aria-label="Next entity"
                    aria-keyshortcuts="ArrowRight"
                    title="Next (→)"
                    className={cn(HEADER_ICON_BTN, 'h-full w-7 rounded-l-none disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-content-subtle')}
                  >
                    <IconChevronRight />
                  </button>
                </div>
              ) : null}
              <button
                type="button"
                onClick={() => askAboutEntity(ai, entity)}
                aria-label="Ask Adhar AI about this entity"
                title="Ask Adhar AI"
                className={cn(HEADER_ICON_BTN, 'hover:bg-brand-500/10 hover:text-brand-700 dark:hover:text-brand-300')}
              >
                <IconSparkle />
              </button>
              <button
                type="button"
                onClick={() => toggleStar(ref)}
                aria-pressed={starred}
                aria-label={starred ? 'Remove from starred' : 'Add to starred'}
                title={starred ? 'Remove from starred' : 'Add to starred'}
                className={cn(
                  HEADER_ICON_BTN,
                  starred
                    ? 'bg-amber-50 text-amber-500 hover:bg-amber-50 hover:text-amber-600 dark:bg-amber-500/10 dark:text-amber-400 dark:hover:bg-amber-500/15'
                    : 'hover:text-amber-500',
                )}
              >
                {starred ? <IconStarFilled /> : <IconStar />}
              </button>
              {onDelete && deleteMode !== 'forbidden' ? (
                <button
                  type="button"
                  onClick={onDelete}
                  aria-label={deleteMode === 'application' ? 'Delete application' : 'Delete from platform'}
                  title={deleteMode === 'application' ? 'Delete application…' : 'Delete from platform…'}
                  className={cn(HEADER_ICON_BTN, 'hover:bg-rose-50 hover:text-rose-600 focus-visible:ring-rose-500/50 dark:hover:bg-rose-500/10 dark:hover:text-rose-300')}
                >
                  <IconTrash />
                </button>
              ) : null}
              <span aria-hidden className="mx-1 hidden h-5 w-px bg-edge-default lg:block" />
              <DrawerWidenButton wide={width.wide} onToggle={width.toggle} />
              <button
                ref={closeBtnRef}
                type="button"
                onClick={onClose}
                aria-label="Close"
                aria-keyshortcuts="Escape"
                title="Close (Esc)"
                className={HEADER_ICON_BTN}
              >
                <IconClose />
              </button>
            </div>
          </div>
          {/*
            The things a person opens a drawer to DO, in the frame that
            stays while the tabs change: open the running thing, go to its
            source, its docs, its dashboard. The row wraps: a scroller with
            its scrollbar hidden put the last links past the drawer's edge
            with nothing to say they were there.
          */}
          {headerRoutes.length || headerLinks.length || showMonitor ? (
            <nav aria-label="Quick links" className="mt-3 flex flex-wrap items-center gap-2">
              <EntityRoutesBar routes={headerRoutes} onSeeAll={() => setTab('deploy')} />
              {headerLinks.map((l) => (
                <a
                  key={l.url}
                  href={l.url}
                  target={l.url.startsWith('/') ? undefined : '_blank'}
                  rel={l.url.startsWith('/') ? undefined : 'noopener noreferrer'}
                  title={l.url}
                  className={cn(HEADER_CHIP, 'max-w-full sm:max-w-72')}
                >
                  <LinkGlyph icon={l.icon} />
                  <span className="truncate">{l.title}</span>
                  {l.url.startsWith('/') ? null : <span className="sr-only"> (opens in a new tab)</span>}
                </a>
              ))}
              {showMonitor ? <MonitorButton url={monitorUrl} /> : null}
            </nav>
          ) : null}
        </header>

        {/*
          The tab bar sticks to the top of the scrolling body (the Tabs
          component's first child is its tab list), so a long Scorecard or
          Deployment tab can be switched away from without scrolling back up.
        */}
        <div
          ref={bodyRef}
          className="flex-1 overflow-y-auto bg-surface-canvas px-4 pb-24 sm:px-6 sm:pb-6 [&>div>div:first-child]:sticky [&>div>div:first-child]:top-0 [&>div>div:first-child]:z-10 [&>div>div:first-child]:bg-surface-canvas"
        >
          <Tabs<DrawerTab> tabs={tabs} value={effectiveTab} onChange={setTab} ariaLabel="Entity details">
            {(active) => (
              <div className="space-y-5">
                {active === 'overview' ? (
                  <>
                    <StatusStrip
                      health={health}
                      score={score}
                      scoreable={scoreable}
                      failing={failing.length}
                      deployment={showDeploy ? deployment : undefined}
                      ownerName={ownerName}
                      ownerEnt={ownerEnt}
                      systemEnt={systemEnt}
                      domainEnt={domainEnt}
                      entity={entity}
                      catalog={catalog}
                      onTab={setTab}
                      onPick={onPick}
                    />

                    {specDoc ? <ApiSpecHighlight spec={repoSpec.data ?? undefined} doc={specDoc} links={specLinks} onOpen={() => setTab('api')} /> : null}

                    {/* Identity first, full width: every declared fact in one
                        grid, so the answer to "what is this" never needs the
                        scrollbar. */}
                    <PropertiesPanel
                      entity={entity}
                      ownerEnt={ownerEnt}
                      systemEnt={systemEnt}
                      domainEnt={domainEnt}
                      stack={stack}
                      generics={generics}
                      version={version}
                      onPick={onPick}
                    />

                    {/* Signals as pictures: readiness by category, how often
                        it ships, and the last hour of its resources. Only the
                        ones that apply render; a Group has none. */}
                    {scoreable || (showDeploy && deployment) || metricTarget ? (
                      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
                        {scoreable ? <ReadinessByCategory score={score} onOpen={() => setTab('scorecard')} /> : null}
                        {showDeploy && deployment ? <DeployFrequencyCard deployment={deployment} onOpen={() => setTab('deploy')} /> : null}
                        {metricTarget ? (
                          <DrawerSection
                            title="Last hour"
                            aside={
                              <button type="button" onClick={() => setTab('metrics')} className="inline-flex min-h-9 items-center text-[11px] font-medium text-brand-700 hover:underline dark:text-brand-300 sm:min-h-0">
                                Metrics →
                              </button>
                            }
                          >
                            <EntitySparklines target={metricTarget} onOpen={() => setTab('metrics')} />
                          </DrawerSection>
                        ) : null}
                      </div>
                    ) : null}

                    {/*
                      Left: how it is doing (what to fix, every health signal,
                      what it is wired to, what happened). Right rail: who and
                      what (the team and its contacts, the stack with versions).
                    */}
                    <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_292px]">
                      <div className="min-w-0 space-y-5">
                        {scoreable ? (
                          <FixNext failing={failing} total={score.checks.length} onAll={() => setTab('scorecard')} />
                        ) : null}
                        <HealthChecks
                          entity={entity}
                          health={health}
                          score={score}
                          scoreable={scoreable}
                          deployment={showDeploy ? deployment : undefined}
                          monitorUrl={monitorUrl}
                          docsUrl={docsUrl}
                          onTab={setTab}
                        />
                        {relationCount > 0 ? (
                          <DrawerSection
                            title="Relations"
                            aside={
                              <button
                                type="button"
                                onClick={() => setTab('relations')}
                                className="inline-flex min-h-9 items-center text-[11px] font-medium text-brand-700 hover:underline dark:text-brand-300 sm:min-h-0"
                              >
                                All {relationCount} →
                              </button>
                            }
                          >
                            <div className="space-y-3">
                              {provides.length ? <RelationRow label="Provides APIs" entities={provides.slice(0, 6)} onPick={onPick} /> : null}
                              {consumes.length ? <RelationRow label="Consumes APIs" entities={consumes.slice(0, 6)} onPick={onPick} /> : null}
                              {dependsOn.length ? <RelationRow label="Depends on" entities={dependsOn.slice(0, 6)} onPick={onPick} /> : null}
                              {providedBy.length ? <RelationRow label="Provided by" entities={providedBy.slice(0, 6)} onPick={onPick} /> : null}
                              {consumedBy.length ? <RelationRow label="Consumed by" entities={consumedBy.slice(0, 6)} onPick={onPick} /> : null}
                              {childComponents.length ? (
                                <RelationRow
                                  label={entity.kind === 'Domain' ? 'In this domain' : 'In this system'}
                                  entities={childComponents.slice(0, 8)}
                                  onPick={onPick}
                                />
                              ) : null}
                              {ownedBy.length ? <RelationRow label="Owns" entities={ownedBy.slice(0, 8)} onPick={onPick} /> : null}
                            </div>
                          </DrawerSection>
                        ) : null}
                        <ActivityCard events={activity} />
                      </div>
                      <div className="min-w-0 space-y-5">
                        <TeamPanel entity={entity} ownerEnt={ownerEnt} catalog={catalog} onPick={onPick} onTab={setTab} />
                        {isTechKind ? (
                          <TechPanel stack={stack} version={version} deployment={showDeploy ? deployment : undefined} onTab={setTab} />
                        ) : null}
                        {routeList.length ? <EndpointsPanel routes={routeList} onTab={setTab} /> : null}
                        <LinksPanel entity={entity} docsUrl={docsUrl} monitorUrl={monitorUrl} onTab={setTab} />
                        <SiblingsPanel entity={entity} ownerEnt={ownerEnt} catalog={catalog} onPick={onPick} />
                      </div>
                    </div>
                  </>
                ) : null}

                {active === 'deploy' ? (
                  <CatalogDeploymentTab
                    entity={entity}
                    deployment={deployment}
                    repoUrl={repoUrl}
                    routes={routeList}
                    monitorUrl={monitorUrl}
                    onMetrics={metricTarget ? () => setTab('metrics') : undefined}
                    onComposition={composition.roots.length || composition.error ? () => setTab('composition') : undefined}
                  />
                ) : null}

                {active === 'tech' ? (
                  <TechStackTab
                    stack={stack}
                    version={version}
                    entity={entity}
                    repoUrl={repoUrl}
                    scan={{ source: repoTech.source, data: repoTech.data, isLoading: repoTech.isLoading, isError: repoTech.isError }}
                    docsUrl={docsUrl}
                    deployment={showDeploy ? deployment : undefined}
                    onOpenDocs={() => setTab('docs')}
                  />
                ) : null}

                {active === 'api' ? (
                  <ApiSpecTab spec={repoSpec.data ?? undefined} doc={specDoc} links={specLinks} loading={repoSpec.isLoading} error={repoSpec.error} />
                ) : null}

                {active === 'docs' ? <TechDocsTab url={docsUrl} entity={enriched} monitorUrl={monitorUrl} wide={docsWide} onWide={setWide} /> : null}
                {active === 'metrics' && metricTarget ? (
                  <EntityMetrics
                    key={metricTarget.namespace ?? 'any'}
                    target={metricTarget}
                    range={metricRange}
                    onRange={setMetricRange}
                    grafanaUrl={monitorUrl || grafanaBase}
                    environments={deployment.environments.map((e) => ({ key: e.key, label: e.label }))}
                    environment={metricsEnvShown}
                    onEnvironment={setMetricsEnvKey}
                  />
                ) : null}

                {active === 'relations' ? (
                  <>
                    {apiDef ? <ApiDefinitionCard api={apiDef} /> : null}
                    {relationCount > 0 ? (
                      <Card>
                        <CardHeader>
                          <h3 className="text-sm font-semibold text-content">Relations</h3>
                        </CardHeader>
                        <CardBody className="space-y-3">
                          {provides.length ? (
                            <RelationRow label="Provides APIs" entities={provides} onPick={onPick} />
                          ) : null}
                          {consumes.length ? (
                            <RelationRow label="Consumes APIs" entities={consumes} onPick={onPick} />
                          ) : null}
                          {definedBy.length ? (
                            <RelationRow label="Defined by" entities={definedBy} onPick={onPick} />
                          ) : null}
                          {providedBy.length ? (
                            <RelationRow label="Provided by" entities={providedBy} onPick={onPick} />
                          ) : null}
                          {consumedBy.length ? (
                            <RelationRow label="Consumed by" entities={consumedBy} onPick={onPick} />
                          ) : null}
                          {dependsOn.length ? (
                            <RelationRow label="Depends on" entities={dependsOn} onPick={onPick} />
                          ) : null}
                          {childComponents.length ? (
                            <RelationRow
                              label={entity.kind === 'Domain' ? 'In this domain' : 'In this system'}
                              entities={childComponents}
                              onPick={onPick}
                            />
                          ) : null}
                          {ownedBy.length ? (
                            <RelationRow label="Owns" entities={ownedBy} onPick={onPick} />
                          ) : null}
                        </CardBody>
                      </Card>
                    ) : null}
                  </>
                ) : null}

                {active === 'scorecard' ? <ScorecardTab score={score} onAsk={() => askAboutEntity(ai, entity)} /> : null}

                {active === 'composition' ? <ResourcesTab entity={entity} deployment={deployment} roots={composition} /> : null}

                {active === 'raw' ? <RawTab entity={entity} roots={composition} relationCount={relationCount} /> : null}
              </div>
            )}
          </Tabs>
        </div>
      </aside>
    </div>,
    document.body,
  )
}

function RelationRow({
  label,
  entities,
  onPick,
}: {
  label: string
  entities: Entity[]
  onPick(e: Entity): void
}) {
  return (
    <div>
      <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-content-subtle">
        {label}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {entities.map((e) => (
          <RefChip key={entityRef(e)} ent={e} onPick={onPick} />
        ))}
      </div>
    </div>
  )
}

function RefChip({ ent, onPick }: { ent: Entity; onPick(e: Entity): void }) {
  return (
    <button
      type="button"
      onClick={() => onPick(ent)}
      className="inline-flex items-center gap-1.5 rounded-md border border-edge-default bg-surface-raised px-2 py-1 text-[11px] text-content-muted shadow-sm hover:text-brand-700 dark:hover:text-brand-300 hover:bg-surface-hover/50"
    >
      <KindGlyph kind={ent.kind} type={ent.spec.type} />
      <span className="font-medium text-content">{ent.metadata.title ?? ent.metadata.name}</span>
      <span className="text-content-subtle">· {ent.kind.toLowerCase()}</span>
    </button>
  )
}

/**
 * The entity's properties — the side panel of the Overview tab.
 *
 * A key/value list, one row per fact, in the order a reader looks for them:
 * who owns it, where it sits, what it is, then provenance. A fact that is
 * not set is shown as "not set" in place — the scorecard grades exactly
 * those gaps, so naming them where the value would be is the useful thing;
 * facts that are optional (tags, tech) simply do not render when empty.
 */
function PropertiesPanel({
  entity,
  ownerEnt,
  systemEnt,
  domainEnt,
  stack,
  generics,
  version,
  onPick,
}: {
  entity: Entity
  ownerEnt?: Entity
  systemEnt?: Entity
  domainEnt?: Entity
  stack: TechBadge[]
  generics: string[]
  version?: string
  onPick(e: Entity): void
}) {
  const unset = <span className="text-[12px] italic text-content-subtle">not set</span>
  const text = (v: string) => <span className="text-[13px] text-content">{v}</span>
  const cells: Array<{ label: string; node: React.ReactNode; wide?: boolean }> = [
    {
      label: 'Owner',
      node: ownerEnt
        ? <RefChip ent={ownerEnt} onPick={onPick} />
        : entity.spec.owner
          ? text(parseRef(entity.spec.owner).name)
          : unset,
    },
    { label: 'System', node: systemEnt ? <RefChip ent={systemEnt} onPick={onPick} /> : entity.spec.system ? text(parseRef(entity.spec.system).name) : unset },
    { label: 'Domain', node: domainEnt ? <RefChip ent={domainEnt} onPick={onPick} /> : entity.spec.domain ? text(parseRef(entity.spec.domain).name) : unset },
    {
      label: 'Lifecycle',
      node: entity.spec.lifecycle
        ? <StatusBadge kind={LIFECYCLE_TONE[entity.spec.lifecycle]}>{entity.spec.lifecycle}</StatusBadge>
        : unset,
    },
    { label: 'Kind · type', node: text(`${entity.kind}${entity.spec.type ? ` · ${entity.spec.type}` : ''}`) },
    { label: 'Version', node: version ? <code className="rounded bg-surface-sunken px-1.5 py-0.5 font-mono text-[12px] font-semibold text-content">{version}</code> : unset },
    { label: 'Origin', node: text(ORIGIN_LABEL[entity.origin ?? 'seed']) },
    { label: 'Namespace', node: <code className="font-mono text-[12px] text-content">{entity.metadata.namespace ?? 'default'}</code> },
  ]
  if (stack.length) cells.push({ label: 'Tech stack', node: <TechBadges stack={stack} max={6} />, wide: true })
  if (generics.length) {
    cells.push({
      label: 'Tags',
      wide: true,
      node: (
        <div className="flex flex-wrap gap-1">
          {generics.map((t) => (
            <span key={t} className="rounded bg-surface-sunken px-1.5 py-0.5 text-[10px] text-content-muted">
              {t}
            </span>
          ))}
        </div>
      ),
    })
  }
  cells.push({ label: 'Created', node: <span className="text-[12px] text-content-muted">{formatDate(entity.metadata.createdAt)}</span> })
  cells.push({ label: 'Updated', node: <span className="text-[12px] text-content-muted">{formatDate(entity.metadata.updatedAt)}{relativeTime(entity.metadata.updatedAt) ? ` · ${relativeTime(entity.metadata.updatedAt)}` : ''}</span> })

  return (
    <DrawerSection title="Properties">
      <dl className="grid grid-cols-2 gap-x-6 gap-y-3.5 sm:grid-cols-3 lg:grid-cols-4">
        {cells.map((c) => (
          <div key={c.label} className={cn('min-w-0', c.wide && 'col-span-2')}>
            <dt className="text-[10px] font-semibold uppercase tracking-[0.1em] text-content-subtle">{c.label}</dt>
            <dd className="mt-1 min-w-0 truncate">{c.node}</dd>
          </div>
        ))}
      </dl>
    </DrawerSection>
  )
}

/* ─────────── overview graphs ─────────── */

/** Readiness per category as bars — the shape of the score, not just the number. */
function ReadinessByCategory({ score, onOpen }: { score: Scorecard; onOpen(): void }) {
  const cats = CHECK_CATEGORIES.map((cat) => ({ cat, c: score.byCategory[cat] })).filter(({ c }) => c.total > 0)
  return (
    <DrawerSection
      title="Readiness by category"
      aside={
        <button type="button" onClick={onOpen} className="inline-flex min-h-9 items-center text-[11px] font-medium text-brand-700 hover:underline dark:text-brand-300 sm:min-h-0">
          Scorecard →
        </button>
      }
    >
      <ul className="space-y-2">
        {cats.map(({ cat, c }) => (
          <li key={cat}>
            <div className="flex items-baseline justify-between text-[11px]">
              <span className="font-medium text-content-muted">{CATEGORY_LABEL[cat]}</span>
              <span className="font-mono tabular-nums text-content">
                {c.pass}/{c.total} <span className="text-content-subtle">· {c.score}%</span>
              </span>
            </div>
            <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-surface-sunken">
              <div className={cn('h-full rounded-full transition-[width] duration-300', scoreTone(c.score).dot)} style={{ width: `${c.score}%` }} />
            </div>
          </li>
        ))}
      </ul>
    </DrawerSection>
  )
}

/* ─────────── overview rail: endpoints, links, siblings ─────────── */

/** The URLs it answers on, compact. The Deployment tab has them in full with how each was matched. */
function EndpointsPanel({ routes, onTab }: { routes: EntityRoute[]; onTab(t: DrawerTab): void }) {
  return (
    <DrawerSection
      title={`Endpoints · ${routes.length}`}
      aside={
        <button type="button" onClick={() => onTab('deploy')} className="inline-flex min-h-9 items-center text-[11px] font-medium text-brand-700 hover:underline dark:text-brand-300 sm:min-h-0">
          Details →
        </button>
      }
    >
      <ul className="space-y-1.5">
        {routes.slice(0, 5).map((r) => (
          <li key={r.url} className="flex items-center gap-2">
            <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', r.via === 'backend' ? 'bg-emerald-500' : 'bg-amber-500')} title={r.via === 'backend' ? 'matched by backend' : 'matched by name'} />
            <a href={r.url} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate font-mono text-[11px] text-brand-700 hover:underline dark:text-brand-300" title={r.url}>
              {r.url.replace(/^https?:\/\//, '')}
            </a>
            <CopyButton text={r.url} />
          </li>
        ))}
        {routes.length > 5 ? <li className="text-[10px] text-content-subtle">+{routes.length - 5} more</li> : null}
      </ul>
    </DrawerSection>
  )
}

/**
 * Every link the entity carries, plus the ones the console derives (docs,
 * the Grafana dashboard). The header shows the first few as buttons; this is
 * the complete list, each with what kind of thing it is.
 */
function LinksPanel({
  entity,
  docsUrl,
  monitorUrl,
  onTab,
}: {
  entity: Entity
  docsUrl?: string
  monitorUrl?: string
  onTab(t: DrawerTab): void
}) {
  const links = entity.metadata.links ?? []
  const kindLabel: Record<NonNullable<(typeof links)[number]['icon']>, string> = {
    docs: 'Documentation',
    dashboard: 'Dashboard',
    repo: 'Repository',
    runbook: 'Runbook',
    chat: 'Chat',
    'on-call': 'On-call',
  }
  const rows: Array<{ key: string; title: string; kind: string; url: string; icon?: (typeof links)[number]['icon']; internal?: DrawerTab }> = links.map((l) => ({
    key: l.url,
    title: l.title,
    kind: l.icon ? kindLabel[l.icon] : 'Link',
    url: l.url,
    icon: l.icon,
  }))
  if (docsUrl && !links.some((l) => l.url === docsUrl)) rows.push({ key: 'docs', title: 'TechDocs', kind: 'Documentation', url: docsUrl, icon: 'docs', internal: 'docs' })
  if (monitorUrl && !links.some((l) => l.url === monitorUrl)) rows.push({ key: 'monitor', title: 'Grafana dashboard', kind: 'Dashboard', url: monitorUrl, icon: 'dashboard', internal: 'metrics' })

  return (
    <DrawerSection title={`Links · ${rows.length}`}>
      {rows.length === 0 ? (
        <p className="text-[11px] leading-relaxed text-content-subtle">
          No links. Add <code className="font-mono text-content-muted">metadata.links</code> with an icon of <code className="font-mono text-content-muted">docs</code>, <code className="font-mono text-content-muted">runbook</code>, <code className="font-mono text-content-muted">dashboard</code>, <code className="font-mono text-content-muted">repo</code>, <code className="font-mono text-content-muted">chat</code> or <code className="font-mono text-content-muted">on-call</code>.
        </p>
      ) : (
        <ul className="-my-1 divide-y divide-edge-subtle">
          {rows.map((r) => (
            <li key={r.key} className="flex items-center gap-2.5 py-2">
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-surface-sunken text-content-muted">
                <LinkGlyph icon={r.icon} />
              </span>
              <span className="min-w-0 flex-1">
                <a href={r.url} target="_blank" rel="noreferrer" className="block truncate text-[12px] font-medium text-content hover:text-brand-700 hover:underline dark:hover:text-brand-300" title={r.url}>
                  {r.title}
                </a>
                <span className="block truncate text-[10px] text-content-subtle">{r.kind} · {r.url.replace(/^https?:\/\//, '').slice(0, 48)}</span>
              </span>
              {r.internal ? (
                <button type="button" onClick={() => onTab(r.internal!)} className="shrink-0 text-[10px] font-medium text-brand-700 hover:underline dark:text-brand-300">
                  open here
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </DrawerSection>
  )
}

/** What else the same team owns — the neighbours you usually need next. */
function SiblingsPanel({
  entity,
  ownerEnt,
  catalog,
  onPick,
}: {
  entity: Entity
  ownerEnt?: Entity
  catalog: Entity[]
  onPick(e: Entity): void
}) {
  const self = entityRef(entity)
  const owner = entity.kind === 'Group' ? self : entity.spec.owner
  if (!owner) return null
  const siblings = catalog.filter((e) => e.spec.owner === owner && entityRef(e) !== self && e.kind !== 'User')
  if (!siblings.length) return null
  const name = ownerEnt ? (ownerEnt.metadata.title ?? ownerEnt.metadata.name) : parseRef(owner).name
  const byKind = new Map<EntityKind, number>()
  for (const e of siblings) byKind.set(e.kind, (byKind.get(e.kind) ?? 0) + 1)
  return (
    <DrawerSection
      title={entity.kind === 'Group' ? `Owned by this team · ${siblings.length}` : `Also owned by ${name}`}
      aside={<span className="text-[11px] text-content-subtle">{[...byKind.entries()].map(([k, n]) => `${n} ${KIND_PLURAL[k].toLowerCase()}`).join(' · ')}</span>}
    >
      <div className="flex flex-wrap gap-1.5">
        {siblings.slice(0, 8).map((e) => <RefChip key={entityRef(e)} ent={e} onPick={onPick} />)}
        {siblings.length > 8 ? <span className="self-center text-[11px] text-content-subtle">+{siblings.length - 8} more</span> : null}
      </div>
    </DrawerSection>
  )
}

/* ─────────── scorecard tab ─────────── */

const GRADE_FLOOR: Array<{ grade: Grade; min: number }> = [
  { grade: 'A', min: 90 },
  { grade: 'B', min: 75 },
  { grade: 'C', min: 60 },
  { grade: 'D', min: 40 },
]

/**
 * The scorecard as a plan, not a report card: the score as a gauge with the
 * distance to the next grade, the categories as bars, the failing checks as
 * the points each would earn (largest first), and every check grouped by
 * category with its fix. "What would it take to get to B?" is answered
 * without arithmetic.
 */
function ScorecardTab({ score, onAsk }: { score: Scorecard; onAsk(): void }) {
  const checks = score.checks
  const ok = checks.filter((c) => c.pass).length
  const failing = checks.filter((c) => !c.pass)
  const totalWeight = checks.reduce((a, c) => a + c.weight, 0) || 1
  const pointsFor = (c: Check) => Math.round((c.weight / totalWeight) * 100)
  const next = GRADE_FLOOR.filter((g) => g.min > score.score).sort((a, b) => a.min - b.min)[0]
  const tone = score.grade === 'A' || score.grade === 'B' ? 'var(--color-emerald-500)' : score.grade === 'C' ? 'var(--color-amber-500)' : 'var(--color-rose-500)'
  // The cheapest path to the next grade: failing checks by points, largest
  // first, until the gap is covered.
  const path: Check[] = []
  if (next) {
    let need = next.min - score.score
    for (const c of [...failing].sort((a, b) => b.weight - a.weight)) {
      if (need <= 0) break
      path.push(c)
      need -= pointsFor(c)
    }
  }
  const gainBars = [...failing]
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 8)
    .map((c) => ({ label: c.label.length > 14 ? `${c.label.slice(0, 13)}…` : c.label, value: pointsFor(c) }))

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
        <DrawerSection title="Production readiness">
          <div className="flex items-center gap-5">
            <DonutGauge
              value={score.score}
              size={128}
              thickness={12}
              color={tone}
              label={
                <span className="flex flex-col items-center leading-none">
                  <span className="text-[26px] font-semibold tabular-nums text-content">{score.score}</span>
                  <span className="mt-1 text-[10px] font-semibold uppercase tracking-wider text-content-subtle">of 100</span>
                </span>
              }
            />
            <div className="min-w-0 space-y-2">
              <div className="flex items-center gap-2">
                <span
                  className={cn(
                    'inline-flex h-9 w-9 items-center justify-center rounded-lg text-[18px] font-bold ring-1 ring-inset',
                    TECH_PILL[score.grade === 'A' || score.grade === 'B' ? 'emerald' : score.grade === 'C' ? 'amber' : 'rose'],
                  )}
                >
                  {score.grade}
                </span>
                <span className="text-[13px] text-content-muted">
                  <span className="font-mono font-semibold tabular-nums text-content">{ok}/{checks.length}</span> checks passing
                </span>
              </div>
              {next ? (
                <p className="text-[12px] leading-relaxed text-content-muted">
                  <span className="font-semibold text-content">{next.min - score.score} points</span> to grade {next.grade}
                  {path.length ? (
                    <> — {path.length === 1 ? 'one fix' : `${path.length} fixes`}: {path.map((c) => c.label).join(', ')}.</>
                  ) : null}
                </p>
              ) : (
                <p className="text-[12px] text-content-muted">Top grade — keep it there.</p>
              )}
              <button type="button" onClick={onAsk} className="inline-flex items-center gap-1.5 text-[11px] font-medium text-brand-700 hover:underline dark:text-brand-300">
                <IconSparkle /> Ask Adhar AI how to raise it
              </button>
            </div>
          </div>
        </DrawerSection>
        <ReadinessByCategoryBars score={score} />
      </div>

      {failing.length ? (
        <DrawerSection title="Points to gain" aside={<span className="text-[11px] text-content-subtle">per failing check · largest first</span>}>
          {/* Every failing check crammed into a phone's width left each bar
              labelled with four letters and an ellipsis. The chart scrolls
              instead, with each bar given room for a readable label. */}
          <div className="-mx-1 overflow-x-auto px-1 [scrollbar-width:thin]">
            <div style={{ minWidth: `${Math.max(1, gainBars.length) * 64}px` }}>
              <BarChart bars={gainBars} height={88} color="var(--color-amber-500)" formatY={(v) => `${Math.round(v)} pts`} />
            </div>
          </div>
        </DrawerSection>
      ) : null}

      {CHECK_CATEGORIES.map((cat) => {
        const bucket = score.byCategory[cat]
        if (!bucket || bucket.total === 0) return null
        const rows = checks.filter((c) => c.category === cat)
        return (
          <DrawerSection
            key={cat}
            title={CATEGORY_LABEL[cat]}
            aside={
              <span className="inline-flex items-center gap-2 text-[11px] text-content-muted">
                <span className="font-mono tabular-nums">{bucket.pass}/{bucket.total}</span>
                <span className="h-1.5 w-20 overflow-hidden rounded-full bg-surface-sunken">
                  <span className={cn('block h-full rounded-full', scoreTone(bucket.score).dot)} style={{ width: `${bucket.score}%` }} />
                </span>
                <span className={cn('font-mono font-semibold tabular-nums', scoreTone(bucket.score).text)}>{bucket.score}%</span>
              </span>
            }
          >
            <ul className="divide-y divide-edge-subtle">
              {rows.map((c) => (
                <li key={c.id} className="flex items-start gap-3 py-2.5 first:pt-0 last:pb-0">
                  <span
                    className={cn(
                      'mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full ring-1 ring-inset',
                      c.pass
                        ? 'bg-emerald-50 text-emerald-700 ring-transparent dark:bg-emerald-500/10 dark:text-emerald-300'
                        : 'bg-rose-50 text-rose-700 ring-transparent dark:bg-rose-500/10 dark:text-rose-300',
                    )}
                  >
                    {c.pass ? <IconCheck /> : <IconAlert />}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-[13px] font-medium text-content">{c.label}</span>
                      <span className={cn('shrink-0 font-mono text-[10px] tabular-nums', c.pass ? 'text-content-subtle' : 'text-amber-700 dark:text-amber-300')}>
                        {c.pass ? `${pointsFor(c)} pts` : `+${pointsFor(c)} pts`}
                      </span>
                    </div>
                    {c.detail ? <div className="mt-0.5 break-words text-[11px] text-content-muted">{c.detail}</div> : null}
                    {!c.pass && c.hint ? (
                      <div className="mt-1 rounded-md bg-surface-sunken px-2 py-1 text-[11px] leading-relaxed text-content-muted">
                        <span className="font-semibold text-content">Fix:</span> {c.hint}
                      </div>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          </DrawerSection>
        )
      })}
    </div>
  )
}

/** Category bars for the scorecard tab's header row (the Overview has its own with a jump link). */
function ReadinessByCategoryBars({ score }: { score: Scorecard }) {
  const cats = CHECK_CATEGORIES.map((cat) => ({ cat, c: score.byCategory[cat] })).filter(({ c }) => c && c.total > 0)
  return (
    <DrawerSection title="By category">
      <ul className="space-y-2.5">
        {cats.map(({ cat, c }) => (
          <li key={cat}>
            <div className="flex items-baseline justify-between text-[11px]">
              <span className="font-medium text-content-muted">{CATEGORY_LABEL[cat]}</span>
              <span className="font-mono tabular-nums text-content">{c.pass}/{c.total} <span className="text-content-subtle">· {c.score}%</span></span>
            </div>
            <div className="mt-1 h-2 w-full overflow-hidden rounded-full bg-surface-sunken">
              <div className={cn('h-full rounded-full transition-[width] duration-300', scoreTone(c.score).dot)} style={{ width: `${c.score}%` }} />
            </div>
          </li>
        ))}
      </ul>
    </DrawerSection>
  )
}

/* ─────────── team & contacts ─────────── *//* ─────────── team & contacts ─────────── */

/** A User entity's initials, for the avatar. */
function userInitials(u: Entity): string {
  const name = (u.metadata.title ?? u.metadata.name).trim()
  const parts = name.split(/[\s._-]+/).filter(Boolean)
  return (parts.length > 1 ? parts[0][0] + parts[parts.length - 1][0] : name.slice(0, 2)).toUpperCase()
}

/**
 * Who to talk to about this entity.
 *
 * The owning team is the answer everyone needs first, so it leads; the
 * contact person is the next question, so it is named — explicitly when the
 * entity or its team says who (`adhar.io/contact`, `adhar.io/lead`, or an
 * `on-call` link), and honestly labelled as "first listed member" when the
 * only thing known is the roster. Members and the team's channels follow.
 * No owner at all is the most common real gap in a catalog, so it is said
 * in amber with the fix, not left as an empty panel.
 */
function TeamPanel({
  entity,
  ownerEnt,
  catalog,
  onPick,
  onTab,
}: {
  entity: Entity
  ownerEnt?: Entity
  catalog: Entity[]
  onPick(e: Entity): void
  onTab(t: DrawerTab): void
}) {
  const team = entity.kind === 'Group' ? entity : ownerEnt
  const ann = entityAnnotations(entity)
  const teamAnn = team ? entityAnnotations(team) : {}

  if (entity.kind === 'User') {
    const memberOf = catalog.filter((g) => g.kind === 'Group' && (g.spec.members ?? []).includes(entityRef(entity)))
    return (
      <DrawerSection title="Contact">
        <div className="space-y-3">
          {entity.spec.email ? (
            <a href={`mailto:${entity.spec.email}`} className="block truncate text-[12px] font-medium text-brand-700 hover:underline dark:text-brand-300">
              {entity.spec.email}
            </a>
          ) : (
            <span className="text-[12px] italic text-content-subtle">no email recorded</span>
          )}
          {memberOf.length ? (
            <div>
              <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-content-subtle">Member of</div>
              <div className="flex flex-wrap gap-1.5">
                {memberOf.map((g) => <RefChip key={entityRef(g)} ent={g} onPick={onPick} />)}
              </div>
            </div>
          ) : null}
        </div>
      </DrawerSection>
    )
  }

  if (!team) {
    const named = entity.spec.owner ? parseRef(entity.spec.owner).name : undefined
    return (
      <DrawerSection title="Team & contacts">
        <div className="rounded-lg bg-amber-50/60 px-3 py-2.5 text-[12px] leading-relaxed text-amber-900 dark:bg-amber-500/10 dark:text-amber-100">
          {named ? (
            <>
              Owned by <span className="font-semibold">{named}</span>, but that Group is not in the catalog — nobody can be contacted from here.
            </>
          ) : (
            <>
              <span className="font-semibold">No owning team.</span> Set <code className="font-mono">spec.owner</code> to a Group so people know who to ask.
            </>
          )}
          {entity.kind !== 'Group' && entity.kind !== 'Domain' ? (
            <button type="button" onClick={() => onTab('scorecard')} className="mt-1 block text-[11px] font-medium underline-offset-2 hover:underline">
              See the ownership check →
            </button>
          ) : null}
        </div>
      </DrawerSection>
    )
  }

  const members = (team.spec.members ?? [])
    .map((r) => findEntity(catalog, r))
    .filter((u): u is Entity => Boolean(u))

  // Explicit contact first: on the entity, then on the team. A `user:` ref
  // resolves to a member; an email matches a member or is shown as-is.
  const explicit = (ann['adhar.io/contact'] ?? ann['adhar.io/lead'] ?? teamAnn['adhar.io/lead'] ?? teamAnn['adhar.io/contact'] ?? '').trim()
  let contact: { user?: Entity; email?: string; label: string } | undefined
  if (explicit) {
    const byRef = explicit.startsWith('user:') ? findEntity(catalog, explicit) : undefined
    const byEmail = explicit.includes('@') ? members.find((m) => m.spec.email?.toLowerCase() === explicit.toLowerCase()) : undefined
    const u = byRef ?? byEmail
    contact = { user: u, email: u?.spec.email ?? (explicit.includes('@') ? explicit : undefined), label: ann['adhar.io/lead'] || teamAnn['adhar.io/lead'] ? 'Lead' : 'Contact' }
  } else if (members.length) {
    contact = { user: members[0], email: members[0].spec.email, label: 'First listed member' }
  }

  const channels = [...(team.metadata.links ?? []), ...(entity.metadata.links ?? [])]
    .filter((l) => l.icon === 'chat' || l.icon === 'on-call')
    .filter((l, i, arr) => arr.findIndex((x) => x.url === l.url) === i)

  return (
    <DrawerSection title="Team & contacts">
      <div className="space-y-3.5">
        <div>
          {entity.kind === 'Group' ? (
            <div className="text-[13px] font-semibold text-content">{team.metadata.title ?? team.metadata.name}</div>
          ) : (
            <RefChip ent={team} onPick={onPick} />
          )}
          {team.metadata.description ? (
            <p className="mt-1.5 text-[11px] leading-relaxed text-content-muted">{team.metadata.description}</p>
          ) : null}
        </div>

        {contact ? (
          <div className="flex items-start gap-2.5 rounded-lg border border-edge-subtle bg-surface-sunken/50 px-2.5 py-2">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-linear-to-br from-brand-500 to-accent-500 text-[11px] font-semibold text-white">
              {contact.user ? userInitials(contact.user) : (contact.email ?? '?').slice(0, 2).toUpperCase()}
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-content-subtle">{contact.label}</div>
              {contact.user ? (
                <button type="button" onClick={() => onPick(contact!.user!)} className="block truncate text-[12px] font-medium text-content hover:underline">
                  {contact.user.metadata.title ?? contact.user.metadata.name}
                </button>
              ) : null}
              {contact.email ? (
                <a href={`mailto:${contact.email}`} className="block truncate text-[11px] text-brand-700 hover:underline dark:text-brand-300">
                  {contact.email}
                </a>
              ) : null}
            </div>
          </div>
        ) : null}

        {members.length ? (
          <div>
            <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-content-subtle">
              {members.length} {members.length === 1 ? 'member' : 'members'}
            </div>
            <div className="flex flex-wrap items-center gap-1">
              {members.slice(0, 8).map((u) => (
                <button
                  key={entityRef(u)}
                  type="button"
                  onClick={() => onPick(u)}
                  title={`${u.metadata.title ?? u.metadata.name}${u.spec.email ? ` · ${u.spec.email}` : ''}`}
                  className="flex h-7 w-7 items-center justify-center rounded-full bg-surface-sunken text-[10px] font-semibold text-content-muted ring-1 ring-inset ring-edge-default transition-colors hover:bg-brand-500/10 hover:text-brand-700 dark:hover:text-brand-300"
                >
                  {userInitials(u)}
                </button>
              ))}
              {members.length > 8 ? <span className="pl-1 text-[11px] text-content-subtle">+{members.length - 8}</span> : null}
            </div>
          </div>
        ) : (
          <div className="text-[11px] italic text-content-subtle">No members listed on the team.</div>
        )}

        {channels.length ? (
          <div className="flex flex-wrap gap-1.5">
            {channels.map((l) => (
              <a
                key={l.url}
                href={l.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 rounded-md border border-edge-default bg-surface-raised px-2 py-1 text-[11px] font-medium text-content-muted transition-colors hover:text-brand-700 dark:hover:text-brand-300 hover:bg-surface-hover/50"
              >
                <LinkGlyph icon={l.icon} />
                {l.title}
              </a>
            ))}
          </div>
        ) : null}
      </div>
    </DrawerSection>
  )
}

/* ─────────── tech stack with versions ─────────── */

/** `registry/org/name:tag` → `name:tag` — the part a person recognises. */
function shortImage(image: string): string {
  const noDigest = image.split('@')[0]
  const last = noDigest.split('/').pop() ?? noDigest
  return last
}

/**
 * The stack, with versions where they are known — the language, framework
 * and datastore versions a person needs when they ask "is this on a
 * supported Java?". Two sources: what the entity declares (tags such as
 * `java-21`, or the `adhar.io/tech-stack` annotation) and what is actually
 * running (the images Argo CD deploys, with their tags). When nothing is
 * recorded the panel says how to record it, because a blank here is a gap
 * to close, not a fact.
 */
function TechPanel({
  stack,
  version,
  deployment,
  onTab,
}: {
  stack: TechBadge[]
  version?: string
  deployment?: EntityDeployment
  onTab(t: DrawerTab): void
}) {
  const grouped = TECH_GROUP_ORDER
    .map((g) => ({ group: g, items: stack.filter((b) => b.group === g) }))
    .filter((x) => x.items.length > 0)
  const images = deployment?.primary?.status.images ?? []
  const versioned = stack.filter((b) => b.version).length

  return (
    <DrawerSection
      title="Tech stack"
      aside={
        stack.length ? (
          <button type="button" onClick={() => onTab('tech')} className="inline-flex min-h-9 items-center text-[11px] font-medium text-brand-700 hover:underline dark:text-brand-300 sm:min-h-0">
            Details →
          </button>
        ) : undefined
      }
    >
      {stack.length === 0 && !version && images.length === 0 ? (
        <p className="text-[11px] leading-relaxed text-content-subtle">
          Nothing recorded. Tag the entity with its stack and versions (e.g.{' '}
          <code className="font-mono text-content-muted">java-21</code>,{' '}
          <code className="font-mono text-content-muted">spring-boot-3.3</code>) or set{' '}
          <code className="font-mono text-content-muted">adhar.io/tech-stack</code>.
        </p>
      ) : (
        <div className="space-y-3">
          {grouped.map(({ group, items }) => (
            <div key={group}>
              <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-content-subtle">
                {TECH_GROUP_LABEL[group]}
              </div>
              <ul className="divide-y divide-edge-subtle">
                {items.map((b) => (
                  <li key={b.label} className="flex items-center justify-between gap-2 py-1.5">
                    <span className="flex min-w-0 items-center gap-2">
                      <span className={cn('h-2 w-2 shrink-0 rounded-sm ring-1 ring-inset', TECH_PILL[b.tone])} />
                      <span className="truncate text-[12px] text-content">{b.label}</span>
                    </span>
                    {b.version ? (
                      <span className="shrink-0 rounded bg-surface-sunken px-1.5 py-0.5 font-mono text-[11px] font-semibold text-content">{b.version}</span>
                    ) : (
                      <span className="shrink-0 text-[11px] italic text-content-subtle">version unknown</span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ))}
          {version ? (
            <div className="flex items-center justify-between gap-2 border-t border-edge-subtle pt-2.5">
              <span className="text-[12px] text-content-muted">App version</span>
              <span className="rounded bg-surface-sunken px-1.5 py-0.5 font-mono text-[11px] font-semibold text-content">{version}</span>
            </div>
          ) : null}
          {images.length ? (
            <div className="border-t border-edge-subtle pt-2.5">
              <div className="mb-1 flex items-baseline justify-between">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-content-subtle">Running now</span>
                <span className="text-[10px] text-content-subtle">from Argo CD</span>
              </div>
              <ul className="space-y-1">
                {images.slice(0, 4).map((img) => (
                  <li key={img} title={img} className="truncate font-mono text-[11px] text-content">
                    {shortImage(img)}
                  </li>
                ))}
                {images.length > 4 ? <li className="text-[10px] text-content-subtle">+{images.length - 4} more</li> : null}
              </ul>
            </div>
          ) : null}
          {stack.length && versioned < stack.length ? (
            <p className="text-[10px] leading-relaxed text-content-subtle">
              {stack.length - versioned} without a version — add it to the tag (<code className="font-mono">java-21</code>) or to <code className="font-mono">adhar.io/tech-stack</code>.
            </p>
          ) : null}
        </div>
      )}
    </DrawerSection>
  )
}

/* ─────────── health checks ─────────── */

type CheckState = 'ok' | 'warn' | 'bad' | 'na'

interface HealthRow {
  id: string
  label: string
  state: CheckState
  detail: string
  /** Where the row is explained. */
  tab?: DrawerTab
}

/**
 * Every health signal the console has for this entity, in one list — the
 * catalog's own verdict, Argo CD's, the resource counts, the readiness
 * score, and the operational hygiene checks (owner, runbook, docs,
 * dashboard, on-call, freshness). Each row says its state, the fact behind
 * it, and — where a tab explains it — is the way there. Rows the console
 * cannot know are "n/a", never guessed.
 */
function HealthChecks({
  entity,
  health,
  score,
  scoreable,
  deployment,
  monitorUrl,
  docsUrl,
  onTab,
}: {
  entity: Entity
  health: Health
  score: Scorecard
  scoreable: boolean
  deployment?: EntityDeployment
  monitorUrl?: string
  docsUrl?: string
  onTab(t: DrawerTab): void
}) {
  const links = entity.metadata.links ?? []
  const prod = entity.spec.lifecycle === 'production'
  const failing = score.checks.filter((c) => !c.pass).length
  const rows: HealthRow[] = []

  rows.push({
    id: 'catalog',
    label: 'Catalog health',
    state: health.kind === 'healthy' ? 'ok' : health.kind === 'degraded' ? 'bad' : 'warn',
    detail: health.label,
    tab: scoreable ? 'scorecard' : undefined,
  })

  if (deployment) {
    const p = deployment.primary
    if (deployment.isLoading) {
      rows.push({ id: 'argo', label: 'Argo CD', state: 'na', detail: 'reading…', tab: 'deploy' })
    } else if (deployment.isError) {
      rows.push({ id: 'argo', label: 'Argo CD', state: 'na', detail: 'not reachable', tab: 'deploy' })
    } else if (!p) {
      rows.push({ id: 'argo', label: 'Argo CD', state: 'warn', detail: 'no application matched', tab: 'deploy' })
    } else {
      const h = p.status.health.status
      rows.push({
        id: 'argo-health',
        label: 'Deployment health',
        state: h === 'Healthy' ? 'ok' : h === 'Progressing' || h === 'Suspended' ? 'warn' : h === 'Unknown' ? 'na' : 'bad',
        detail: `${h}${deployment.apps.length > 1 ? ` · ${deployment.apps.length} apps` : ''}`,
        tab: 'deploy',
      })
      const sy = p.status.sync.status
      rows.push({ id: 'argo-sync', label: 'Sync', state: sy === 'Synced' ? 'ok' : sy === 'OutOfSync' ? 'warn' : 'na', detail: sy, tab: 'deploy' })
      const r = p.status.resources
      if (r.total > 0) {
        rows.push({
          id: 'resources',
          label: 'Resources',
          state: r.unhealthy > 0 ? 'bad' : r.outOfSync > 0 ? 'warn' : 'ok',
          detail: `${r.total - r.unhealthy}/${r.total} healthy${r.outOfSync ? ` · ${r.outOfSync} out of sync` : ''}`,
          tab: 'composition',
        })
      }
      const fin = p.status.operationState?.finishedAt
      const phase = p.status.operationState?.phase
      rows.push({
        id: 'last-sync',
        label: 'Last sync',
        state: !phase ? 'na' : phase === 'Succeeded' ? 'ok' : phase === 'Running' ? 'warn' : 'bad',
        detail: phase ? `${phase}${fin ? ` · ${relativeTime(fin)}` : ''}` : 'no operation recorded',
        tab: 'deploy',
      })
    }
  }

  if (scoreable) {
    rows.push({
      id: 'score',
      label: 'Readiness',
      state: score.grade === 'A' || score.grade === 'B' ? 'ok' : score.grade === 'C' ? 'warn' : 'bad',
      detail: `${score.score}/100 · grade ${score.grade}${failing ? ` · ${failing} to fix` : ''}`,
      tab: 'scorecard',
    })
  }
  if (entity.kind !== 'User' && entity.kind !== 'Group' && entity.kind !== 'Domain') {
    rows.push({ id: 'owner', label: 'Owner', state: entity.spec.owner ? 'ok' : 'bad', detail: entity.spec.owner ? parseRef(entity.spec.owner).name : 'none set' })
  }
  if (entity.kind === 'Component' || entity.kind === 'Resource' || entity.kind === 'API') {
    const runbook = links.some((l) => l.icon === 'runbook')
    rows.push({ id: 'runbook', label: 'Runbook', state: runbook ? 'ok' : prod ? 'warn' : 'na', detail: runbook ? 'linked' : prod ? 'missing for a production entity' : 'none linked' })
    rows.push({ id: 'docs', label: 'Documentation', state: docsUrl ? 'ok' : 'warn', detail: docsUrl ? 'linked' : 'none linked', tab: 'docs' })
    const dash = Boolean(monitorUrl) || links.some((l) => l.icon === 'dashboard')
    rows.push({ id: 'dash', label: 'Dashboard', state: dash ? 'ok' : 'warn', detail: dash ? 'linked' : 'none linked', tab: monitorUrl ? 'metrics' : undefined })
    const oncall = links.some((l) => l.icon === 'on-call')
    rows.push({ id: 'oncall', label: 'On-call', state: oncall ? 'ok' : prod ? 'warn' : 'na', detail: oncall ? 'linked' : 'no on-call link' })
  }
  const stamp = entity.metadata.updatedAt ?? entity.metadata.createdAt
  rows.push({
    id: 'fresh',
    label: 'Freshness',
    state: !stamp ? 'na' : isStale(stamp) ? 'warn' : 'ok',
    detail: stamp ? `updated ${relativeTime(stamp) || formatDate(stamp)}${isStale(stamp) ? ' · stale' : ''}` : 'no timestamp',
  })

  const tone: Record<CheckState, { dot: string; icon: React.ReactNode }> = {
    ok: { dot: 'bg-emerald-500', icon: <IconCheck /> },
    warn: { dot: 'bg-amber-500', icon: <IconAlert /> },
    bad: { dot: 'bg-rose-500', icon: <IconAlert /> },
    na: { dot: 'bg-slate-300 dark:bg-slate-600', icon: <IconDash /> },
  }
  const counts = rows.reduce(
    (acc, r) => ({ ...acc, [r.state]: (acc[r.state] ?? 0) + 1 }),
    {} as Partial<Record<CheckState, number>>,
  )

  return (
    <DrawerSection
      title="Health checks"
      aside={
        <span className="inline-flex items-center gap-2 text-[11px] text-content-muted">
          {counts.ok ? <span className="inline-flex items-center gap-1"><span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />{counts.ok} ok</span> : null}
          {counts.warn ? <span className="inline-flex items-center gap-1"><span className="h-1.5 w-1.5 rounded-full bg-amber-500" />{counts.warn} warn</span> : null}
          {counts.bad ? <span className="inline-flex items-center gap-1"><span className="h-1.5 w-1.5 rounded-full bg-rose-500" />{counts.bad} failing</span> : null}
        </span>
      }
    >
      <ul className="grid grid-cols-1 gap-x-6 sm:grid-cols-2">
        {rows.map((r) => {
          const Tag = r.tab ? 'button' : 'div'
          return (
            <li key={r.id} className="border-b border-edge-subtle last:border-b-0 sm:[&:nth-last-child(2)]:border-b-0">
              <Tag
                type={r.tab ? 'button' : undefined}
                onClick={r.tab ? () => onTab(r.tab!) : undefined}
                className={cn('group/row flex w-full items-center gap-2.5 py-2 text-left', r.tab && 'cursor-pointer')}
              >
                <span
                  className={cn(
                    'inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full ring-1 ring-inset',
                    r.state === 'ok'
                      ? 'bg-emerald-50 text-emerald-700 ring-transparent dark:bg-emerald-500/10 dark:text-emerald-300'
                      : r.state === 'warn'
                        ? 'bg-amber-50 text-amber-700 ring-transparent dark:bg-amber-500/10 dark:text-amber-300'
                        : r.state === 'bad'
                          ? 'bg-rose-50 text-rose-700 ring-transparent dark:bg-rose-500/10 dark:text-rose-300'
                          : 'bg-surface-sunken text-content-subtle ring-edge-subtle',
                  )}
                >
                  {tone[r.state].icon}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[12px] font-medium text-content">{r.label}</span>
                  <span className="block truncate text-[11px] text-content-muted">{r.detail}</span>
                </span>
                {r.tab ? (
                  <span className="shrink-0 text-content-subtle opacity-0 transition-opacity group-hover/row:opacity-100">
                    <IconChevronRight />
                  </span>
                ) : null}
              </Tag>
            </li>
          )
        })}
      </ul>
    </DrawerSection>
  )
}

/**
 * The four facts a person opens a drawer for, before the tabs: how the
 * thing is doing, how ready it is, whether it is running, who to ask. Each
 * tile is the way into the tab (or entity) that explains it.
 */
function StatusStrip({
  health,
  score,
  scoreable,
  failing,
  deployment,
  ownerName,
  ownerEnt,
  systemEnt,
  domainEnt,
  entity,
  catalog,
  onTab,
  onPick,
}: {
  health: Health
  score: Scorecard
  scoreable: boolean
  failing: number
  deployment?: EntityDeployment
  ownerName?: string
  ownerEnt?: Entity
  systemEnt?: Entity
  domainEnt?: Entity
  entity: Entity
  catalog: Entity[]
  onTab(t: DrawerTab): void
  onPick(e: Entity): void
}) {
  const ok = score.checks.length - failing
  const dotFor = (kind: StatusKind) =>
    kind === 'healthy'
      ? 'bg-emerald-500'
      : kind === 'degraded' || kind === 'failed'
        ? 'bg-rose-500'
        : kind === 'paused'
          ? 'bg-amber-500'
          : kind === 'progressing'
            ? 'bg-sky-500'
            : 'bg-slate-400'

  const tiles: Array<{
    key: string
    label: string
    value: React.ReactNode
    sub: string
    dot?: string
    onClick?(): void
    hint?: string
  }> = []

  tiles.push({
    key: 'health',
    label: 'Health',
    value: health.label,
    dot: dotFor(health.kind),
    sub:
      health.kind === 'healthy'
        ? 'No findings'
        : scoreable && failing
          ? `${failing} ${failing === 1 ? 'check' : 'checks'} to fix`
          : needsAttention(entity)
            ? 'Missing owner, lifecycle or runbook'
            : 'Needs an update',
    onClick: scoreable ? () => onTab('scorecard') : undefined,
    hint: scoreable ? 'See the scorecard' : undefined,
  })

  if (scoreable) {
    tiles.push({
      key: 'readiness',
      label: 'Readiness',
      value: (
        <span className="inline-flex items-baseline gap-1.5">
          <span>{score.score}</span>
          <span className="text-[11px] font-normal text-content-subtle">/100</span>
          <span
            className={cn(
              'ml-0.5 inline-flex h-5 min-w-5 items-center justify-center rounded px-1 font-mono text-[11px] font-bold ring-1 ring-inset',
              TECH_PILL[score.grade === 'A' || score.grade === 'B' ? 'emerald' : score.grade === 'C' ? 'amber' : 'rose'],
            )}
          >
            {score.grade}
          </span>
        </span>
      ),
      sub: `${ok}/${score.checks.length} checks passing`,
      onClick: () => onTab('scorecard'),
      hint: 'See every check',
    })
  }

  if (deployment) {
    const p = deployment.primary
    const envs = deployment.environments.map((e) => e.label)
    tiles.push({
      key: 'deploy',
      label: 'Deployment',
      value: deployment.isLoading ? '…' : deployment.isError ? 'Unknown' : p ? p.status.health.status : 'Not deployed',
      dot: deployment.isLoading || deployment.isError ? 'bg-slate-400' : p ? dotFor(argoHealthKind(p.status.health.status)) : 'bg-slate-300 dark:bg-slate-600',
      sub: deployment.isLoading
        ? 'Reading Argo CD…'
        : deployment.isError
          ? 'Argo CD not reachable'
          : p
            ? `${p.status.sync.status}${envs.length ? ` · ${envs.slice(0, 3).join(', ')}${envs.length > 3 ? ` +${envs.length - 3}` : ''}` : ''}`
            : 'No Argo CD application matched',
      onClick: () => onTab('deploy'),
      hint: 'See environments and history',
    })
  }

  if (entity.kind === 'Group') {
    const members = entity.spec.members?.length ?? 0
    const owns = catalog.filter((e) => e.spec.owner === entityRef(entity)).length
    tiles.push({ key: 'team', label: 'Team', value: `${members} ${members === 1 ? 'member' : 'members'}`, sub: `owns ${owns} ${owns === 1 ? 'entity' : 'entities'}` })
  } else if (entity.kind === 'System' || entity.kind === 'Domain') {
    const self = entityRef(entity)
    const n = catalog.filter((e) => (entity.kind === 'System' ? e.spec.system : e.spec.domain) === self).length
    tiles.push({
      key: 'contains',
      label: 'Contains',
      value: `${n} ${n === 1 ? 'entity' : 'entities'}`,
      sub: ownerName ? `owned by ${ownerName}` : 'no owner',
      onClick: ownerEnt ? () => onPick(ownerEnt) : undefined,
    })
  } else {
    tiles.push({
      key: 'owner',
      label: 'Owner',
      value: ownerName ?? 'Unowned',
      dot: ownerName ? undefined : 'bg-amber-500',
      sub: systemEnt
        ? `in ${systemEnt.metadata.title ?? systemEnt.metadata.name}`
        : domainEnt
          ? `in ${domainEnt.metadata.title ?? domainEnt.metadata.name}`
          : ownerName
            ? 'no system set'
            : 'assign a Group to own this',
      onClick: ownerEnt ? () => onPick(ownerEnt) : undefined,
      hint: ownerEnt ? 'Open the owning team' : undefined,
    })
  }

  return (
    <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
      {tiles.map((t) => {
        const Tag = t.onClick ? 'button' : 'div'
        return (
          <Tag
            key={t.key}
            type={t.onClick ? 'button' : undefined}
            onClick={t.onClick}
            title={t.hint}
            className={cn(
              'group/tile min-w-0 rounded-xl border border-edge-default bg-surface-raised px-3.5 py-3 text-left shadow-sm',
              t.onClick && 'transition-colors hover:bg-brand-500/5',
            )}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] font-semibold uppercase tracking-[0.1em] text-content-subtle">{t.label}</span>
              {t.onClick ? (
                <span className="text-content-subtle opacity-0 transition-opacity group-hover/tile:opacity-100">
                  <IconChevronRight />
                </span>
              ) : null}
            </div>
            <div className="mt-1.5 flex items-center gap-2 text-[15px] font-semibold leading-tight text-content">
              {t.dot ? <span className={cn('h-2 w-2 shrink-0 rounded-full', t.dot)} /> : null}
              <span className="truncate">{t.value}</span>
            </div>
            <div className="mt-1 truncate text-[11px] text-content-muted">{t.sub}</div>
          </Tag>
        )
      })}
    </div>
  )
}

/**
 * The three checks worth fixing first — highest weight among those failing,
 * each with its fix. The Scorecard tab has all of them; this is the answer
 * to "what should I do about this?" without going there.
 */
function FixNext({ failing, total, onAll }: { failing: Check[]; total: number; onAll(): void }) {
  if (!failing.length) {
    return (
      <div className="flex items-center gap-2.5 rounded-xl bg-emerald-50/60 px-4 py-3 text-[12px] text-emerald-800 dark:bg-emerald-500/10 dark:text-emerald-200">
        <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300">
          <IconCheck />
        </span>
        All {total} readiness checks pass.
      </div>
    )
  }
  const top = [...failing].sort((a, b) => b.weight - a.weight).slice(0, 3)
  return (
    <DrawerSection
      title="Fix next"
      aside={
        <button
          type="button"
          onClick={onAll}
          className="inline-flex min-h-9 items-center text-[11px] font-medium text-brand-700 hover:underline dark:text-brand-300 sm:min-h-0"
        >
          All {failing.length} failing of {total} →
        </button>
      }
    >
      <ol className="space-y-2.5">
        {top.map((c, i) => (
          <li key={c.id} className="flex items-start gap-3">
            <span className="mt-0.5 flex h-5 w-5 flex-none items-center justify-center rounded-full bg-amber-50 text-[10px] font-bold text-amber-700 dark:bg-amber-500/10 dark:text-amber-300">
              {i + 1}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-baseline gap-x-2">
                <span className="text-[13px] font-medium text-content">{c.label}</span>
                <span className="text-[10px] uppercase tracking-wider text-content-subtle">
                  {CATEGORY_LABEL[c.category]} · +{c.weight} pts
                </span>
              </div>
              {c.hint ? (
                <div className="mt-0.5 text-[12px] leading-relaxed text-content-muted">{c.hint}</div>
              ) : c.detail ? (
                <div className="mt-0.5 text-[12px] leading-relaxed text-content-muted">{c.detail}</div>
              ) : null}
            </div>
          </li>
        ))}
      </ol>
    </DrawerSection>
  )
}

/**
 * A block of the drawer's Overview tab.
 *
 * A quiet eyebrow, not a bordered header row: three stacked cards each with a
 * title bar read as three separate panels in a dashboard, when the drawer is
 * one document about one thing. `aside` is for the section's summary (the
 * readiness score), set on the same line as the label.
 */
function DrawerSection({
  title,
  aside,
  children,
}: {
  title: string
  aside?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <section className="rounded-xl border border-edge-default bg-surface-raised px-5 py-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-[10px] font-semibold uppercase tracking-[0.12em] text-content-subtle">
          {title}
        </h3>
        {aside}
      </div>
      {children}
    </section>
  )
}

function formatDate(iso?: string): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toISOString().split('T')[0]
}

/* ─────────── deployment tab: see ~/components/catalog-deployment-tab.tsx ─────────── */

/** Best-known source repository URL for an entity (link or annotation). */
function repoUrlFor(e: Entity): string | undefined {
  const fromLink = (e.metadata.links ?? []).find((l) => l.icon === 'repo')?.url
  const a = entityAnnotations(e)
  const raw = (
    fromLink ??
    a['adhar.io/source-repo'] ??
    a['adhar.io/git-repo'] ??
    a['backstage.io/source-location'] ??
    ''
  )
    .trim()
    .replace(/^url:\s*/, '')
  return raw && /^https?:/.test(raw) ? raw : undefined
}

function argoHealthKind(status?: string): StatusKind {
  switch (status) {
    case 'Healthy':
      return 'healthy'
    case 'Progressing':
      return 'progressing'
    case 'Degraded':
      return 'degraded'
    case 'Suspended':
      return 'paused'
    case 'Missing':
      return 'failed'
    default:
      return 'unknown'
  }
}

/** A subtle copy-to-clipboard button used for clone commands. */
function CopyButton({ text, label = 'Copy', ariaLabel, className, iconOnly = false }: {
  text: string
  label?: string
  ariaLabel?: string
  className?: string
  /** Icon only; the label (and "Copied") is still read out. */
  iconOnly?: boolean
}) {
  const [copied, setCopied] = useState(false)
  const toast = useToast()
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  return (
    <button
      type="button"
      onClick={() => {
        // `writeText` rejects (permission, insecure context) rather than
        // throwing, so the old try/catch never saw a failure and the button
        // said "Copied" regardless.
        const write = navigator.clipboard?.writeText(text) ?? Promise.reject(new Error('Clipboard unavailable'))
        write
          .then(() => {
            setCopied(true)
            clearTimeout(timer.current)
            timer.current = setTimeout(() => setCopied(false), 1500)
          })
          .catch(() => toast.error('Could not copy'))
      }}
      aria-label={copied ? undefined : ariaLabel}
      title={ariaLabel}
      className={className ??
        'inline-flex min-h-8 shrink-0 items-center gap-1 rounded-md border border-edge-default bg-surface-raised px-2 py-1 text-[11px] font-medium text-content-muted transition hover:text-brand-700 dark:hover:text-brand-300 sm:min-h-0 hover:bg-surface-hover/50'}
    >
      {copied ? <IconCheck /> : <IconCopy />}
      <span className={iconOnly ? 'sr-only' : undefined}>{copied ? 'Copied' : label}</span>
    </button>
  )
}

/**
 * The Overview tab's primary action: open the running thing.
 *
 * This is the top of the drawer because it is the question the catalog is most
 * often opened to answer, and until now the drawer could tell you a service was
 * Healthy without telling you where it was — so people guessed hostnames or
 * went digging in Argo CD's resource tree.
 *
 * One button, not a list. Additional hosts are summarised behind a count that
 * jumps to the Deployment tab, where every URL is listed in full with its route
 * and backend. A row of six equally-weighted links is not a primary action.
 */
/*
 * The drawer header's two button shapes, shared so the row reads as one set:
 * every control 32px (44px under a finger), one focus ring. Links out are
 * neutral chips — the drawer has no single primary action, and a tinted
 * button among plain ones read as a call to action rather than one more link.
 */
const HEADER_FOCUS = 'outline-none focus-visible:ring-2 focus-visible:ring-brand-500/50 focus-visible:ring-offset-1 focus-visible:ring-offset-surface-raised'
const HEADER_ICON_BTN =
  `inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-content-subtle transition-colors hover:bg-surface-sunken hover:text-content ${HEADER_FOCUS}`
const HEADER_CHIP =
  `inline-flex h-8 min-w-0 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-edge-default bg-surface-raised px-3 text-xs font-medium text-content-muted shadow-xs transition-colors hover:border-edge-strong hover:bg-surface-sunken hover:text-content ${HEADER_FOCUS}`

function EntityRoutesBar({ routes, onSeeAll }: { routes: EntityRoute[]; onSeeAll(): void }) {
  // No routes is a normal answer, not a failure: a library, a database or a
  // queue consumer has no HTTP surface. Say nothing rather than showing an
  // empty state for something that was never expected to exist.
  if (!routes.length) return null
  const [primary, ...rest] = routes
  // A fragment: the buttons wrap with the links after them instead of
  // travelling as one unbreakable block.
  return (
    <>
      {/* Open and Copy travel together: a copy button wrapped onto the next
          line on its own no longer says what it copies. */}
      <span className="inline-flex min-w-0 max-w-full items-center gap-1">
        <a
          href={primary.url}
          target="_blank"
          rel="noopener noreferrer"
          className={cn(HEADER_CHIP, 'shrink font-semibold text-content')}
          title={primary.url}
        >
          <IconGlobe />
          <span className="truncate">Open {routeLabel(primary)}</span>
          <IconArrowUpRight />
          <span className="sr-only"> (opens in a new tab)</span>
        </a>
        <CopyButton
          text={primary.url}
          label="Copy URL"
          ariaLabel={`Copy ${primary.url}`}
          iconOnly
          className={cn(HEADER_CHIP, 'w-8 justify-center px-0')}
        />
      </span>
      {rest.length ? (
        <button
          type="button"
          onClick={onSeeAll}
          title="List every endpoint on the Deployment tab"
          className={HEADER_CHIP}
        >
          +{rest.length} more {rest.length === 1 ? 'endpoint' : 'endpoints'}
        </button>
      ) : null}
    </>
  )
}

/* ─────────── API definition (compact OpenAPI view) ─────────── */

const METHOD_TONE: Record<string, string> = {
  GET: 'bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 ring-transparent',
  POST: 'bg-brand-500/10 text-brand-700 dark:text-brand-300 ring-transparent',
  PUT: 'bg-amber-50 dark:bg-amber-500/10 text-amber-800 dark:text-amber-300 ring-transparent',
  PATCH: 'bg-violet-50 dark:bg-violet-500/10 text-violet-700 dark:text-violet-300 ring-transparent',
  DELETE: 'bg-rose-50 dark:bg-rose-500/10 text-rose-700 dark:text-rose-300 ring-transparent',
}

function ApiDefinitionCard({ api }: { api: ParsedApi }) {
  return (
    <Card>
      <CardHeader>
        <div className="flex items-baseline justify-between gap-3">
          <h3 className="text-sm font-semibold text-content">API definition</h3>
          <span className="text-[11px] text-content-muted">
            {api.operations.length} {api.operations.length === 1 ? 'operation' : 'operations'}
          </span>
        </div>
      </CardHeader>
      <CardBody className="space-y-3">
        {api.servers.length ? (
          <div className="flex flex-wrap gap-1.5">
            {api.servers.map((s) => (
              <code
                key={s}
                className="rounded bg-surface-sunken px-1.5 py-0.5 text-[11px] text-content-muted"
              >
                {s}
              </code>
            ))}
          </div>
        ) : null}
        {api.operations.length ? (
          <ul className="divide-y divide-edge-subtle overflow-hidden rounded-lg border border-edge-subtle">
            {api.operations.slice(0, 40).map((op) => (
              <li key={`${op.method} ${op.path}`} className="flex items-center gap-2 px-2.5 py-1.5">
                <span
                  className={cn(
                    'inline-flex w-14 justify-center rounded px-1 py-0.5 text-center font-mono text-[10px] font-bold ring-1',
                    METHOD_TONE[op.method] ??
                      'bg-surface-sunken text-content-muted ring-edge-subtle',
                  )}
                >
                  {op.method}
                </span>
                <code className="truncate font-mono text-[12px] text-content">{op.path}</code>
                {op.summary ? (
                  <span className="ml-auto hidden truncate text-[11px] text-content-muted sm:inline">
                    {op.summary}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-[12px] text-content-muted">
            No operations declared in the definition.
          </p>
        )}
        {api.schemas.length ? (
          <div>
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-content-subtle">
              Schemas · {api.schemas.length}
            </div>
            <div className="flex flex-wrap gap-1">
              {api.schemas.slice(0, 40).map((s) => (
                <span
                  key={s}
                  className="rounded bg-surface-sunken px-1.5 py-0.5 font-mono text-[10px] text-content-muted"
                >
                  {s}
                </span>
              ))}
            </div>
          </div>
        ) : null}
      </CardBody>
    </Card>
  )
}

/* ─────────── activity (from the entity's own timestamps) ─────────── */

interface Activity {
  at: string
  title: string
  detail?: string
  kind: 'created' | 'updated' | 'deployed' | 'incident' | 'review'
}

/**
 * The activity the entity's own metadata can vouch for: when it was registered
 * and when its manifest last changed. This used to synthesise "Deployed 1.4.2 /
 * Auto-promoted from staging" events between those two dates so the section
 * "felt alive" — invented history that read as real. Deployments live on the
 * Deployments tab, which reads Argo CD.
 */
function buildActivity(e: Entity): Activity[] {
  const out: Activity[] = []
  const created = e.metadata.createdAt
  const updated = e.metadata.updatedAt
  if (created) {
    out.push({
      at: created,
      title: 'Registered in catalog',
      detail: `Created as ${e.kind.toLowerCase()}:${e.metadata.name}`,
      kind: 'created',
    })
  }
  if (e.spec.lifecycle === 'deprecated' && updated) {
    out.push({
      at: updated,
      title: 'Marked deprecated',
      detail: 'Schedule retirement and plan migration',
      kind: 'incident',
    })
  } else if (updated && updated !== created) {
    out.push({
      at: updated,
      title: 'Manifest updated',
      detail: 'Metadata or relations changed',
      kind: 'updated',
    })
  }
  return out.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 6)
}

function ActivityCard({ events }: { events: Activity[] }) {
  if (!events.length) return null
  return (
    <DrawerSection title="Activity">
      <ol className="relative space-y-3 border-l border-edge-subtle pl-4">
          {events.map((ev, i) => (
            <li key={i} className="relative">
              <span
                className={cn(
                  'absolute -left-[19px] top-1 inline-flex h-2.5 w-2.5 rounded-full ring-2 ring-surface-raised',
                  ev.kind === 'created'
                    ? 'bg-brand-500'
                    : ev.kind === 'deployed'
                      ? 'bg-emerald-500'
                      : ev.kind === 'updated'
                        ? 'bg-sky-500'
                        : ev.kind === 'incident'
                          ? 'bg-rose-500'
                          : 'bg-violet-500',
                )}
              />
              <div className="text-[13px] font-medium text-content">{ev.title}</div>
              {ev.detail ? (
                <div className="mt-0.5 text-[11px] text-content-muted">{ev.detail}</div>
              ) : null}
              <div className="mt-0.5 text-[10px] uppercase tracking-wider text-content-subtle">
                {relativeTime(ev.at) || formatDate(ev.at)}
              </div>
            </li>
          ))}
      </ol>
    </DrawerSection>
  )
}

/* The drawer's Tech stack tab lives in ~/components/catalog-tech-stack.tsx. */

/* ─────────── lightweight markdown renderer (no deps, XSS-safe) ─────────── */

/** Allow only safe link/image targets — http(s), mailto, in-page, relative. */
function safeHref(url: string): string | undefined {
  const u = url.trim()
  return /^(https?:\/\/|mailto:|#|\/|\.\/|\.\.\/)/i.test(u) ? u : undefined
}

/** Resolve a doc-relative link/image against the document's own URL. */
function resolveDocUrl(raw: string, base?: string): string | undefined {
  const safe = safeHref(raw)
  if (!safe) return undefined
  if (!base || /^(https?:\/\/|mailto:|#)/i.test(safe)) return safe
  try {
    return new URL(safe, new URL(base, globalThis.location?.href ?? 'http://localhost')).toString()
  } catch {
    return safe
  }
}

/** Parse inline markdown (bold, italic, code, links, images) into React nodes. */
function inlineMd(text: string, base: string | undefined, keyer: () => number): React.ReactNode[] {
  const out: React.ReactNode[] = []
  const re =
    /(`[^`]+`)|(!\[[^\]]*\]\([^)]+\))|(\[[^\]]+\]\([^)]+\))|(\*\*[^*]+\*\*|__[^_]+__)|(\*[^*]+\*|_[^_]+_)/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index))
    const tok = m[0]
    if (tok.startsWith('`')) {
      out.push(
        <code
          key={keyer()}
          className="rounded bg-surface-sunken px-1 py-0.5 font-mono text-[0.85em] text-content"
        >
          {tok.slice(1, -1)}
        </code>,
      )
    } else if (tok.startsWith('![')) {
      const mm = /!\[([^\]]*)\]\(([^)]+)\)/.exec(tok)
      const src = mm ? resolveDocUrl(mm[2], base) : undefined
      out.push(
        src ? (
          <img
            key={keyer()}
            src={src}
            alt={mm![1]}
            className="my-4 inline-block h-auto max-w-full rounded-lg border border-edge-subtle"
          />
        ) : (
          mm?.[1] ?? tok
        ),
      )
    } else if (tok.startsWith('[')) {
      const mm = /\[([^\]]+)\]\(([^)]+)\)/.exec(tok)
      const href = mm ? resolveDocUrl(mm[2], base) : undefined
      out.push(
        href ? (
          <a
            key={keyer()}
            href={href}
            target="_blank"
            rel="noreferrer"
            className="font-medium text-brand-700 underline decoration-brand-300 underline-offset-2 hover:text-brand-800 dark:text-brand-300"
          >
            {mm![1]}
          </a>
        ) : (
          mm?.[1] ?? tok
        ),
      )
    } else if (tok.startsWith('**') || tok.startsWith('__')) {
      out.push(
        <strong key={keyer()} className="font-semibold text-content">
          {tok.slice(2, -2)}
        </strong>,
      )
    } else {
      out.push(
        <em key={keyer()} className="italic">
          {tok.slice(1, -1)}
        </em>,
      )
    }
    last = re.lastIndex
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

/** GitHub-style alert blockquotes (`> [!WARNING]`) → a tinted callout. */
const MD_ALERT: Record<string, { label: string; cls: string }> = {
  NOTE: { label: 'Note', cls: 'border-sky-400 bg-sky-50/70 dark:bg-sky-500/10 [&>div:first-child]:text-sky-800 dark:[&>div:first-child]:text-sky-300' },
  TIP: { label: 'Tip', cls: 'border-emerald-400 bg-emerald-50/70 dark:bg-emerald-500/10 [&>div:first-child]:text-emerald-800 dark:[&>div:first-child]:text-emerald-300' },
  IMPORTANT: { label: 'Important', cls: 'border-violet-400 bg-violet-50/70 dark:bg-violet-500/10 [&>div:first-child]:text-violet-800 dark:[&>div:first-child]:text-violet-300' },
  WARNING: { label: 'Warning', cls: 'border-amber-400 bg-amber-50/70 dark:bg-amber-500/10 [&>div:first-child]:text-amber-800 dark:[&>div:first-child]:text-amber-300' },
  CAUTION: { label: 'Caution', cls: 'border-red-400 bg-red-50/70 dark:bg-red-500/10 [&>div:first-child]:text-red-800 dark:[&>div:first-child]:text-red-300' },
}

/** A fenced code block: language label and a copy button, scrolling sideways rather than wrapping. */
function MdCodeBlock({ code, lang }: { code: string; lang: string }) {
  const toast = useToast()
  const copy = () => {
    navigator.clipboard
      ?.writeText(code)
      .then(() => toast.success('Copied to clipboard'))
      .catch(() => toast.error('Could not copy'))
  }
  return (
    <div className="group/code relative my-5 overflow-hidden rounded-lg border border-edge-subtle bg-code">
      <div className="flex items-center justify-between gap-2 border-b border-white/5 px-4 py-1.5">
        <span className="font-mono text-[10px] font-semibold uppercase tracking-wider text-code-fg/60">{lang || 'text'}</span>
        <button
          type="button"
          onClick={copy}
          className="rounded px-1.5 py-0.5 text-[10px] font-medium text-code-fg/70 transition-opacity hover:bg-white/10 hover:text-code-fg sm:opacity-0 sm:group-hover/code:opacity-100 sm:focus-visible:opacity-100"
        >
          Copy
        </button>
      </div>
      <pre className="overflow-x-auto px-4 py-3.5 font-mono text-[12.5px] leading-[1.7] text-code-fg">
        <code>{code}</code>
      </pre>
    </div>
  )
}

/**
 * Block-level markdown → React. Supports headings, lists (nested by
 * indent, task items), quotes and GitHub alerts, fenced code, tables (with
 * column alignment) and hr. Typography is set for reading: a 15px body on a
 * 1.75 line height, headings with room above them, code that scrolls.
 */
function Markdown({ source, base }: { source: string; base?: string }) {
  const nodes = useMemo(() => {
    let k = 0
    const keyer = () => k++
    const lines = source.replace(/\r\n?/g, '\n').split('\n')
    const blocks: React.ReactNode[] = []
    const inline = (t: string) => inlineMd(t, base, keyer)
    let i = 0

    const HEAD_CLS = [
      'mt-10 mb-4 border-b border-edge-subtle pb-2 text-[1.75em] font-bold leading-tight tracking-tight text-content',
      'mt-10 mb-3 border-b border-edge-subtle pb-1.5 text-[1.35em] font-semibold leading-snug tracking-tight text-content',
      'mt-8 mb-2.5 text-[1.12em] font-semibold leading-snug text-content',
      'mt-6 mb-2 text-[1em] font-semibold text-content',
      'mt-5 mb-1.5 text-[0.92em] font-semibold text-content-muted',
      'mt-5 mb-1.5 text-[0.8em] font-semibold uppercase tracking-wide text-content-muted',
    ]
    const BLOCK_START = /^(#{1,6}\s|\s*(```|~~~)|>\s?|\s*([-*+]|\d+\.)\s+|(-{3,}|\*{3,}|_{3,})\s*$)/

    while (i < lines.length) {
      const line = lines[i]

      // fenced code
      const fence = /^\s*(```|~~~)\s*([\w+#.-]*)/.exec(line)
      if (fence) {
        const close = new RegExp(`^\\s*${fence[1]}\\s*$`)
        const buf: string[] = []
        i++
        while (i < lines.length && !close.test(lines[i])) buf.push(lines[i++])
        i++ // closing fence
        blocks.push(<MdCodeBlock key={keyer()} code={buf.join('\n')} lang={fence[2]} />)
        continue
      }

      // heading
      const h = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line)
      if (h) {
        const level = h[1].length
        const Tag = (`h${Math.min(level + 1, 6)}` as unknown) as keyof React.JSX.IntrinsicElements
        // Anchor ids let the TechDocs table of contents scroll to a section.
        const anchor = slugifyHeading(h[2].replace(/[*_`]/g, ''))
        blocks.push(
          <Tag key={keyer()} id={anchor} className={cn(HEAD_CLS[level - 1], 'scroll-mt-20')}>
            {inline(h[2])}
          </Tag>,
        )
        i++
        continue
      }

      // horizontal rule
      if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
        blocks.push(<hr key={keyer()} className="my-8 border-edge-subtle" />)
        i++
        continue
      }

      // blank
      if (/^\s*$/.test(line)) {
        i++
        continue
      }

      // table: header row + separator row
      if (/\|/.test(line) && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i + 1])) {
        const splitRow = (r: string) =>
          r
            .trim()
            .replace(/^\||\|$/g, '')
            .split('|')
            .map((c) => c.trim())
        const header = splitRow(line)
        const align = splitRow(lines[i + 1]).map((c) => (/^:-+:$/.test(c) ? 'text-center' : /^-+:$/.test(c) ? 'text-right' : 'text-left'))
        i += 2
        const rows: string[][] = []
        while (i < lines.length && /\|/.test(lines[i]) && !/^\s*$/.test(lines[i])) {
          rows.push(splitRow(lines[i]))
          i++
        }
        blocks.push(
          <div key={keyer()} className="my-5 overflow-x-auto rounded-lg border border-edge-default">
            <table className="w-full border-collapse text-[0.9em] [&_tbody_tr:last-child>td]:border-b-0">
              <thead>
                <tr>
                  {header.map((c, ci) => (
                    <th
                      key={ci}
                      className={cn('whitespace-nowrap border-b border-edge-default bg-surface-sunken px-3 py-2 font-semibold text-content', align[ci] ?? 'text-left')}
                    >
                      {inline(c)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((r, ri) => (
                  <tr key={ri} className="even:bg-surface-sunken/40">
                    {header.map((_, ci) => (
                      <td key={ci} className={cn('border-b border-edge-subtle px-3 py-2 align-top leading-relaxed text-content-muted', align[ci] ?? 'text-left')}>
                        {inline(r[ci] ?? '')}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>,
        )
        continue
      }

      // blockquote (and GitHub alerts)
      if (/^>\s?/.test(line)) {
        const buf: string[] = []
        while (i < lines.length && /^>\s?/.test(lines[i])) buf.push(lines[i++].replace(/^>\s?/, ''))
        const alert = /^\[!(\w+)\]\s*$/.exec(buf[0] ?? '')
        const kind = alert ? MD_ALERT[alert[1].toUpperCase()] : undefined
        const body = (kind ? buf.slice(1) : buf).join('\n').split(/\n\s*\n/).map((p) => p.replace(/\n/g, ' ').trim()).filter(Boolean)
        blocks.push(
          <blockquote
            key={keyer()}
            className={cn('my-5 rounded-r-lg border-l-4 px-4 py-3 text-content-muted', kind ? kind.cls : 'border-brand-300 bg-surface-sunken/60 dark:border-brand-500/50')}
          >
            {kind ? <div className="mb-1 text-[0.8em] font-semibold uppercase tracking-wider">{kind.label}</div> : null}
            {body.map((p, pi) => <p key={pi} className="my-1.5 first:mt-0 last:mb-0">{inline(p)}</p>)}
          </blockquote>,
        )
        continue
      }

      // lists (unordered / ordered) — nesting follows indentation
      if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
        const ordered = /^\s*\d+\.\s+/.test(line)
        const baseIndent = /^\s*/.exec(line)![0].length
        const items: Array<{ text: string; depth: number; task?: boolean; done?: boolean }> = []
        while (i < lines.length) {
          const l = lines[i]
          const m = /^(\s*)([-*+]|\d+\.)\s+(.*)$/.exec(l)
          if (m) {
            const depth = Math.max(0, Math.floor((m[1].length - baseIndent) / 2))
            const task = /^\[( |x|X)\]\s+(.*)$/.exec(m[3])
            items.push(task ? { text: task[2], depth, task: true, done: task[1] !== ' ' } : { text: m[3], depth })
            i++
          } else if (/^\s{2,}\S/.test(l) && items.length) {
            // A wrapped continuation line belongs to the item above it.
            items[items.length - 1].text += ` ${l.trim()}`
            i++
          } else break
        }
        const cls = 'my-4 space-y-1.5 pl-6 text-content marker:text-content-subtle'
        const renderItem = (it: (typeof items)[number], ii: number) => (
          <li
            key={ii}
            className={cn('pl-1 leading-[1.7]', it.task && 'list-none -ml-5')}
            style={it.depth ? { marginLeft: `${it.depth * 1.4}rem` } : undefined}
          >
            {it.task ? (
              <span className="mr-2 inline-flex h-3.5 w-3.5 translate-y-0.5 items-center justify-center rounded border border-edge-strong text-[9px] text-brand-700 dark:text-brand-300" aria-hidden>
                {it.done ? '✓' : ''}
              </span>
            ) : null}
            {inline(it.text)}
          </li>
        )
        blocks.push(
          ordered ? (
            <ol key={keyer()} className={cn(cls, 'list-decimal')}>
              {items.map(renderItem)}
            </ol>
          ) : (
            <ul key={keyer()} className={cn(cls, 'list-disc')}>
              {items.map(renderItem)}
            </ul>
          ),
        )
        continue
      }

      // paragraph (gather until blank / block start)
      const para: string[] = []
      while (i < lines.length && !/^\s*$/.test(lines[i]) && !BLOCK_START.test(lines[i])) {
        para.push(lines[i++])
      }
      if (!para.length) {
        // A line that looks like a block start but did not parse as one — keep it as text.
        para.push(lines[i++])
      }
      blocks.push(
        <p key={keyer()} className="my-4 leading-[1.75] text-content">
          {inline(para.join(' '))}
        </p>,
      )
    }
    return blocks
  }, [source, base])

  return <div className="text-[14px] text-content sm:text-[15px] [&>:first-child]:mt-0">{nodes}</div>
}

/* ─────────── techdocs card (drawer) — embedded markdown ─────────── */

/** Candidate doc paths to probe when only a repo/base is known. */
function docCandidates(url: string): string[] {
  const clean = url.replace(/[?#].*$/, '')
  if (/\.mdx?$/i.test(clean)) return [url]
  const baseNoSlash = clean.replace(/\/$/, '')
  return [`${baseNoSlash}/index.md`, `${baseNoSlash}/README.md`, `${baseNoSlash}/docs/index.md`]
}

/** Reader layout choices that should outlive the drawer: page sidebar open, drawer widened. */
const DOCS_LAYOUT_KEY = 'adhar.catalog.techdocs.layout'

function readDocsLayout(): { nav?: boolean; wide?: boolean } {
  try {
    const v = JSON.parse(globalThis.localStorage?.getItem(DOCS_LAYOUT_KEY) ?? '{}')
    return v && typeof v === 'object' ? v : {}
  } catch {
    return {}
  }
}

function writeDocsLayout(patch: { nav?: boolean; wide?: boolean }) {
  try {
    globalThis.localStorage?.setItem(DOCS_LAYOUT_KEY, JSON.stringify({ ...readDocsLayout(), ...patch }))
  } catch {
    /* storage unavailable — the choice lasts for this session only */
  }
}

/** A toolbar toggle in the TechDocs header — quiet, with a pressed state. */
function DocToolButton({ onClick, pressed, label, title, className, children }: { onClick(): void; pressed?: boolean; label: string; title?: string; className?: string; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={pressed}
      title={title ?? label}
      className={cn(
        'inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-[11px] font-medium transition-colors',
        pressed
          ? 'border-transparent bg-brand-500/10 text-brand-800 dark:text-brand-200'
          : 'border-edge-default bg-surface-raised text-content-muted hover:bg-surface-sunken hover:text-content',
        className,
      )}
    >
      {children}
      <span>{label}</span>
    </button>
  )
}

function DocGlyph({ d }: { d: string }) {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={d} />
    </svg>
  )
}
const GLYPH_SIDEBAR = 'M3 5h18v14H3zM9 5v14'
const GLYPH_WIDE = 'M3 12h18M7 8l-4 4 4 4M17 8l4 4-4 4'
const GLYPH_EXPAND = 'M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7'
const GLYPH_COLLAPSE = 'M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7'

/**
 * TechDocs as a site, not a file.
 *
 * When the docs live in a repository the console can read (the platform's
 * Gitea through the BFF, GitHub best-effort), every Markdown page under the
 * docs root becomes a page here. A published docs site is framed in place;
 * a single Markdown file falls back to the one-document reader; nothing at
 * all says what to add.
 *
 * Layout is sized to the reader, not the viewport — the drawer is narrower
 * than the screen, so the breakpoints are container queries. The text sits
 * in a ~78ch measure centred in the page; the page list is a compact,
 * collapsible sidebar once there is room for one (a select otherwise, and
 * on a phone), and "On this page" becomes a right rail only when the
 * reader is wide enough to keep the measure beside it. "Wide view" widens
 * the drawer itself; "Full screen" lifts the reader over the console.
 */
function TechDocsTab({ url, entity, monitorUrl, wide, onWide }: { url?: string; entity: Entity; monitorUrl?: string; wide?: boolean; onWide?(next: boolean): void }) {
  const giteaBase = useToolPublicUrl('gitea')
  const source = useDocsSource(entity, giteaBase)
  const isRepo = source?.kind === 'gitea' || source?.kind === 'github'
  const pagesQ = useDocsPages(isRepo ? source : null)
  const pages = useMemo(() => pagesQ.data ?? [], [pagesQ.data])
  const [slug, setSlug] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [navOpen, setNavOpen] = useState(() => readDocsLayout().nav ?? true)
  const [fullscreen, setFullscreen] = useState(false)
  const current = useMemo(() => pages.find((p) => p.slug === slug) ?? pages[0], [pages, slug])
  const pageQ = useDocPage(isRepo ? source : null, current?.path)
  const text = pageQ.data ?? null
  const bodyRef = useRef<HTMLDivElement>(null)
  const articleRef = useRef<HTMLElement>(null)
  const lastPath = useRef<string | undefined>(undefined)

  // A new page starts at its top; the first page opens where the tab is.
  useEffect(() => {
    if (lastPath.current && lastPath.current !== current?.path) articleRef.current?.scrollIntoView({ block: 'start' })
    lastPath.current = current?.path
  }, [current?.path])

  // Escape leaves full screen — and only that: the drawer's own Escape
  // handler (close the drawer) must not also fire, so this one runs in the
  // capture phase and stops the event there.
  useEffect(() => {
    if (!fullscreen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      setFullscreen(false)
    }
    globalThis.addEventListener('keydown', onKey, true)
    return () => globalThis.removeEventListener('keydown', onKey, true)
  }, [fullscreen])

  const sections = useMemo(() => {
    const q = query.trim().toLowerCase()
    const list = q ? pages.filter((p) => p.title.toLowerCase().includes(q) || p.slug.toLowerCase().includes(q)) : pages
    const map = new Map<string, DocPage[]>()
    for (const p of list) map.set(p.section, [...(map.get(p.section) ?? []), p])
    return [...map.entries()]
  }, [pages, query])
  const allSections = useMemo(() => {
    const map = new Map<string, DocPage[]>()
    for (const p of pages) map.set(p.section, [...(map.get(p.section) ?? []), p])
    return [...map.entries()]
  }, [pages])

  const toc = useMemo(() => {
    if (!text) return [] as Array<{ level: number; title: string; id: string }>
    const out: Array<{ level: number; title: string; id: string }> = []
    let inFence = false
    for (const line of text.split('\n')) {
      if (/^\s*(```|~~~)/.test(line)) inFence = !inFence
      if (inFence) continue
      const m = /^(#{2,3})\s+(.+?)\s*#*$/.exec(line)
      if (!m) continue
      const title = m[2].replace(/[*_`]/g, '').trim()
      out.push({ level: m[1].length, title, id: slugifyHeading(title) })
    }
    return out
  }, [text])

  // Every hook above runs on every render; only now do the other shapes
  // of docs take over — a site is framed, a single file uses the reader.
  if (!source || source.kind === 'markdown') return <TechDocsCard url={url} entity={entity} monitorUrl={monitorUrl} />
  if (source.kind === 'site') return <DocsSiteFrame url={source.url} entity={entity} monitorUrl={monitorUrl} />

  const title = text ? headingOf(text) ?? current?.title : current?.title
  const edit = current ? editUrl(source, current.path) : undefined
  const base = current ? rawBase(source, current.path) : undefined
  const words = text ? text.split(/\s+/).length : 0
  const repoLabel = `${source.org}/${source.repo}${source.dir ? `/${source.dir}` : ''} @ ${source.ref}`
  const showNav = pages.length > 1
  const showSearch = pages.length > 8
  const showToc = toc.length > 2
  const index = current ? pages.findIndex((p) => p.slug === current.slug) : -1
  const prev = index > 0 ? pages[index - 1] : undefined
  const next = index >= 0 && index < pages.length - 1 ? pages[index + 1] : undefined
  const toggleNav = () => {
    setNavOpen((v) => {
      writeDocsLayout({ nav: !v })
      return !v
    })
  }
  const goTo = (id: string) => bodyRef.current?.querySelector(`#${CSS.escape(id)}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  // Rails stick below whatever scrolls above them: the drawer's tab bar, or the full-screen toolbar.
  const stickTop = fullscreen ? 'top-16' : 'top-14'

  const toolbar = (
    <div className={cn('flex flex-wrap items-center justify-between gap-2 border-edge-default bg-surface-raised px-4 py-2.5', fullscreen ? 'sticky top-0 z-10 border-b' : 'rounded-xl border shadow-sm')}>
      <div className="flex min-w-0 items-center gap-2">
        <LinkGlyph icon="docs" />
        <span className="text-[13px] font-semibold text-content">TechDocs</span>
        <span className="truncate font-mono text-[11px] text-content-subtle" title={source.url}>{repoLabel}</span>
        {pages.length ? <span className="rounded-full bg-surface-sunken px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-content-muted">{pages.length} {pages.length === 1 ? 'page' : 'pages'}</span> : null}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {showNav ? (
          <DocToolButton onClick={toggleNav} pressed={navOpen} label="Pages" title={navOpen ? 'Hide the page list' : 'Show the page list'} className="hidden @3xl:inline-flex">
            <DocGlyph d={GLYPH_SIDEBAR} />
          </DocToolButton>
        ) : null}
        {!fullscreen && onWide ? (
          <DocToolButton onClick={() => onWide(!wide)} pressed={wide} label="Wide view" title={wide ? 'Back to the standard drawer width' : 'Widen the drawer for reading'} className="hidden lg:inline-flex">
            <DocGlyph d={GLYPH_WIDE} />
          </DocToolButton>
        ) : null}
        <DocToolButton onClick={() => setFullscreen((v) => !v)} pressed={fullscreen} label={fullscreen ? 'Exit full screen' : 'Full screen'} title={fullscreen ? 'Exit full screen (Esc)' : 'Read in full screen'}>
          <DocGlyph d={fullscreen ? GLYPH_COLLAPSE : GLYPH_EXPAND} />
        </DocToolButton>
        {edit ? <DocAction href={edit} icon="repo" label="Edit this page" /> : null}
        <DocAction href={source.url} icon="docs" label={source.kind === 'gitea' ? 'Open in Gitea' : 'Open on GitHub'} primary />
        {monitorUrl ? <MonitorButton url={monitorUrl} compact /> : null}
      </div>
    </div>
  )

  const pageSelect = showNav ? (
    <select
      value={current?.slug ?? ''}
      onChange={(e) => setSlug(e.target.value)}
      aria-label="Documentation page"
      className={cn(
        'h-9 w-full min-w-0 rounded-lg border border-edge-default bg-surface-raised px-2.5 text-[13px] text-content focus:border-brand-400 focus:outline-none focus:ring-2 focus:ring-brand-400/20 @lg:w-64',
        navOpen && '@3xl:hidden',
      )}
    >
      {allSections.map(([section, list]) =>
        section ? (
          <optgroup key={section} label={section.replace(/[-_]+/g, ' ')}>
            {list.map((p) => <option key={p.slug} value={p.slug}>{p.title}</option>)}
          </optgroup>
        ) : (
          list.map((p) => <option key={p.slug} value={p.slug}>{p.title}</option>)
        ),
      )}
    </select>
  ) : null

  const reader = pagesQ.isLoading ? (
    <div className="flex items-center gap-2 rounded-xl border border-edge-default bg-surface-raised px-4 py-6 text-xs text-content-muted"><Spinner /> Reading the docs tree…</div>
  ) : pagesQ.isError ? (
    <EmptyState
      compact
      title="Couldn't read the repository"
      description={source.kind === 'github' ? 'GitHub did not answer (private repository, or the API rate limit). Open it on GitHub instead.' : `Gitea did not answer for ${repoLabel} — the repository may be private to another team, or the branch may not exist.`}
    />
  ) : pages.length === 0 ? (
    <EmptyState
      compact
      title="No documentation in the repository"
      description={<>Add a <code>docs/</code> folder with Markdown pages (an <code>index.md</code> first), or a <code>README.md</code>, and it renders here. Point <code>backstage.io/techdocs-ref</code> at another folder if the docs live elsewhere.</>}
    />
  ) : (
    <div className={cn('grid items-start gap-5', showNav && navOpen && '@3xl:grid-cols-[12.5rem_minmax(0,1fr)]')}>
      {/* The page list: a compact sidebar once the reader has room for it beside the measure; a select (below) otherwise. */}
      {showNav && navOpen ? (
        <nav className={cn('hidden max-h-[calc(100vh-9rem)] overflow-y-auto rounded-xl border border-edge-default bg-surface-raised p-2 @3xl:sticky @3xl:block', stickTop)} aria-label="Documentation pages">
          {showSearch ? (
            <div className="relative mb-2 flex items-center">
              <span className="pointer-events-none absolute left-2.5 text-content-subtle"><DocSearchGlyph /></span>
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Find a page…"
                className="h-8 w-full rounded-lg border border-edge-default bg-surface-app pl-8 pr-2 text-[12px] text-content placeholder:text-content-subtle focus:border-brand-400 focus:outline-none focus:ring-2 focus:ring-brand-400/20"
              />
            </div>
          ) : null}
          {sections.map(([section, list]) => (
            <div key={section || '~'} className="mb-1.5">
              {section ? <div className="px-2 pb-0.5 pt-1.5 text-[10px] font-semibold uppercase tracking-wider text-content-subtle">{section.replace(/[-_]+/g, ' ')}</div> : null}
              <ul>
                {list.map((p) => {
                  const on = p.slug === current?.slug
                  return (
                    <li key={p.slug}>
                      <button
                        type="button"
                        onClick={() => setSlug(p.slug)}
                        aria-current={on ? 'page' : undefined}
                        className={cn(
                          'block w-full truncate rounded-md px-2 py-1.5 text-left text-[12px] transition-colors',
                          on ? 'bg-brand-500/10 font-medium text-brand-800 dark:text-brand-200' : 'text-content-muted hover:bg-surface-sunken hover:text-content',
                        )}
                        title={p.path}
                      >
                        {p.title}
                      </button>
                    </li>
                  )
                })}
              </ul>
            </div>
          ))}
          {sections.length === 0 ? <div className="px-2 py-2 text-[11px] text-content-subtle">No page matches.</div> : null}
        </nav>
      ) : null}

      <article ref={articleRef} className="min-w-0 scroll-mt-16">
        <div className="mb-3 flex flex-col gap-2 px-1 @lg:flex-row @lg:items-end @lg:justify-between">
          <div className="min-w-0">
            <h3 className="truncate text-[17px] font-semibold text-content">{title}</h3>
            <div className="truncate font-mono text-[10px] text-content-subtle">{current?.path}{words ? ` · ${words.toLocaleString()} words · ~${Math.max(1, Math.round(words / 220))} min read` : ''}</div>
          </div>
          {pageSelect}
        </div>
        <div className={cn('grid items-start gap-8', showToc && '@6xl:grid-cols-[minmax(0,1fr)_13rem]')}>
          <div ref={bodyRef} className="min-w-0 rounded-xl border border-edge-default bg-surface-raised px-5 py-6 shadow-sm sm:px-8 sm:py-8 @5xl:px-12 @5xl:py-10">
            {/* Until the right rail fits, the outline folds above the page instead of eating its width. */}
            {showToc && text ? (
              <details className="group/toc mx-auto mb-6 max-w-[78ch] rounded-lg border border-edge-subtle bg-surface-sunken/50 @6xl:hidden">
                <summary className="flex cursor-pointer list-none items-center justify-between px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-content-subtle">
                  On this page <span className="text-[10px] normal-case tracking-normal transition-transform group-open/toc:rotate-180">▾</span>
                </summary>
                <ul className="space-y-0.5 px-3 pb-2.5">
                  {toc.map((h, i) => (
                    <li key={`${h.id}-${i}`}>
                      <button type="button" onClick={() => goTo(h.id)} className={cn('block w-full truncate py-0.5 text-left text-[12px] text-content-muted hover:text-content', h.level === 3 && 'pl-3')}>
                        {h.title}
                      </button>
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
            <div className="mx-auto max-w-[78ch]">
              {pageQ.isLoading ? (
                <div className="flex items-center gap-2 text-xs text-content-muted"><Spinner /> Loading page…</div>
              ) : pageQ.isError ? (
                <div className="text-xs text-content-muted">Couldn&apos;t load {current?.path}.</div>
              ) : text ? (
                <Markdown source={text} base={base} />
              ) : null}
            </div>
            {prev || next ? (
              <div className="mx-auto mt-10 grid max-w-[78ch] grid-cols-2 gap-3 border-t border-edge-subtle pt-5">
                {prev ? (
                  <button type="button" onClick={() => setSlug(prev.slug)} className="min-w-0 rounded-lg border border-edge-default px-3 py-2.5 text-left transition-colors hover:bg-surface-sunken">
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-content-subtle">← Previous</div>
                    <div className="truncate text-[13px] font-medium text-content">{prev.title}</div>
                  </button>
                ) : <span />}
                {next ? (
                  <button type="button" onClick={() => setSlug(next.slug)} className="col-start-2 min-w-0 rounded-lg border border-edge-default px-3 py-2.5 text-right transition-colors hover:bg-surface-sunken">
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-content-subtle">Next →</div>
                    <div className="truncate text-[13px] font-medium text-content">{next.title}</div>
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
          {showToc ? (
            <nav className={cn('hidden max-h-[calc(100vh-9rem)] overflow-y-auto @6xl:sticky @6xl:block', stickTop)} aria-label="On this page">
              <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-content-subtle">On this page</div>
              <ul className="space-y-0.5 border-l border-edge-subtle">
                {toc.map((h, i) => (
                  <li key={`${h.id}-${i}`}>
                    <button
                      type="button"
                      onClick={() => goTo(h.id)}
                      className={cn('-ml-px block w-full border-l-2 border-transparent py-1 pl-2.5 text-left text-[12px] leading-snug text-content-muted transition-colors hover:border-brand-400 hover:text-content', h.level === 3 && 'pl-5 text-[11px]')}
                    >
                      {h.title}
                    </button>
                  </li>
                ))}
              </ul>
            </nav>
          ) : null}
        </div>
      </article>
    </div>
  )

  if (fullscreen && typeof document !== 'undefined') {
    return (
      <>
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-edge-default bg-surface-raised px-4 py-3 text-[12px] text-content-muted">
          <span>Reading <span className="font-medium text-content">{title}</span> in full screen.</span>
          <DocToolButton onClick={() => setFullscreen(false)} label="Exit full screen"><DocGlyph d={GLYPH_COLLAPSE} /></DocToolButton>
        </div>
        {createPortal(
          <div className="fixed inset-0 z-[60] overflow-y-auto bg-surface-canvas" role="dialog" aria-modal="true" aria-label={`Documentation for ${entity.metadata.title ?? entity.metadata.name}`}>
            <div className="@container">
              {toolbar}
              <div className="mx-auto max-w-[96rem] px-4 pb-16 pt-5 sm:px-8">{reader}</div>
            </div>
          </div>,
          document.body,
        )}
      </>
    )
  }

  return (
    <div className="@container space-y-3">
      {toolbar}
      {reader}
    </div>
  )
}

/** A published documentation site, framed in place. */
function DocsSiteFrame({ url, entity, monitorUrl }: { url: string; entity: Entity; monitorUrl?: string }) {
  const sourceUrl = (entity.metadata.links ?? []).find((l) => l.icon === 'repo')?.url
  // The docs URL is entity data. `allow-scripts allow-same-origin` on a page
  // served from the console's OWN origin cancels the sandbox (the frame can
  // reach the console's cookies and DOM), so only another http(s) origin is
  // framed; anything else is offered as a link only.
  const framable = isHttpUrl(url) && new URL(url).origin !== globalThis.location?.origin
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-edge-default bg-surface-raised px-4 py-2.5 shadow-sm">
        <div className="flex min-w-0 items-center gap-2">
          <LinkGlyph icon="docs" />
          <span className="text-[13px] font-semibold text-content">TechDocs</span>
          <span className="truncate font-mono text-[11px] text-content-subtle" title={url}>{url.replace(/^https?:\/\//, '')}</span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {sourceUrl ? <DocAction href={sourceUrl} icon="repo" label="Source" /> : null}
          <DocAction href={url} icon="docs" label="Open in new tab" primary />
          {monitorUrl ? <MonitorButton url={monitorUrl} compact /> : null}
        </div>
      </div>
      {framable ? (
      <div className="overflow-hidden rounded-xl border border-edge-default bg-surface-raised shadow-sm">
        <iframe
          src={url}
          title={`Documentation for ${entity.metadata.title ?? entity.metadata.name}`}
          className="h-[40rem] w-full bg-white"
          sandbox="allow-scripts allow-same-origin allow-popups allow-forms"
          referrerPolicy="no-referrer"
        />
      </div>
      ) : null}
      <p className="text-[11px] text-content-subtle">
        {framable
          ? 'If the frame stays blank the site refuses to be embedded (X-Frame-Options) — use "Open in new tab".'
          : 'This documentation site is not shown in place — use "Open in new tab".'}
        {' '}A Markdown docs folder in the repository renders natively here instead.
      </p>
    </div>
  )
}

/**
 * TechDocs — a real documentation reader, not a link with a preview.
 *
 * Layout: a sticky action bar (Source · Docs · **Monitor**), a generated
 * table of contents from the document's own headings, the rendered Markdown
 * in a readable measure, and honest states when docs aren't registered,
 * can't be embedded (external origin / CORS) or fail to load. Reading
 * position and heading anchors work, so long runbooks are navigable.
 */
function TechDocsCard({ url, entity, monitorUrl }: { url?: string; entity?: Entity; monitorUrl?: string }) {
  const [text, setText] = useState<string | null>(null)
  const [resolvedUrl, setResolvedUrl] = useState<string | undefined>(url)
  const [state, setState] = useState<'idle' | 'loading' | 'error' | 'external'>('idle')
  const [query, setQuery] = useState('')
  const bodyRef = useRef<HTMLDivElement>(null)

  const sourceUrl = (entity?.metadata.links ?? []).find((l) => l.icon === 'repo')?.url
  const runbookUrl = (entity?.metadata.links ?? []).find((l) => l.icon === 'runbook')?.url

  useEffect(() => {
    setText(null)
    setResolvedUrl(url)
    if (!url || typeof globalThis.location === 'undefined') {
      setState('idle')
      return
    }
    let sameOrigin = false
    try {
      const u = new URL(url, globalThis.location.href)
      sameOrigin = u.origin === globalThis.location.origin
    } catch {
      sameOrigin = false
    }
    // External docs can't be fetched from the browser (CORS) — offer the link.
    if (!sameOrigin) {
      setState('external')
      return
    }
    let cancelled = false
    setState('loading')
    const candidates = docCandidates(url)
    ;(async () => {
      for (const cand of candidates) {
        try {
          const r = await fetch(cand)
          if (!r.ok) continue
          const ct = r.headers.get('content-type') ?? ''
          if (/text\/html/i.test(ct)) continue // SPA fallback, not a doc
          const body = await r.text()
          if (!cancelled) {
            setText(body)
            setResolvedUrl(cand)
            setState('idle')
          }
          return
        } catch {
          /* try next candidate */
        }
      }
      if (!cancelled) setState('error')
    })()
    return () => {
      cancelled = true
    }
  }, [url])

  // Table of contents straight from the document's headings.
  const toc = useMemo(() => {
    if (!text) return [] as Array<{ level: number; title: string; id: string }>
    const out: Array<{ level: number; title: string; id: string }> = []
    let inFence = false
    for (const line of text.split('\n')) {
      if (/^\s*```/.test(line)) inFence = !inFence
      if (inFence) continue
      const m = /^(#{1,3})\s+(.+?)\s*#*$/.exec(line)
      if (!m) continue
      const title = m[2].replace(/[*_`]/g, '').trim()
      out.push({ level: m[1].length, title, id: slugifyHeading(title) })
    }
    return out
  }, [text])

  const filtered = useMemo(() => {
    if (!text || !query.trim()) return text
    // Keep sections whose heading or body matches, so search reads as an
    // outline filter rather than a highlight-only toy.
    const q = query.trim().toLowerCase()
    const blocks = text.split(/\n(?=#{1,3}\s)/)
    const hits = blocks.filter((b) => b.toLowerCase().includes(q))
    return hits.length ? hits.join('\n\n') : text
  }, [text, query])

  const actions = (
    <div className="flex flex-wrap items-center gap-1.5">
      {sourceUrl ? <DocAction href={sourceUrl} icon="repo" label="Source" /> : null}
      {runbookUrl ? <DocAction href={runbookUrl} icon="runbook" label="Runbook" /> : null}
      {url ? <DocAction href={resolvedUrl ?? url} icon="docs" label="Docs" primary /> : null}
      {monitorUrl ? <MonitorButton url={monitorUrl} compact /> : null}
    </div>
  )

  if (!url) {
    return (
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-content">TechDocs</h3>
            {actions}
          </div>
        </CardHeader>
        <CardBody>
          <EmptyState
            compact
            title="No tech docs registered"
            description={
              <>
                Add a <code>docs</code> link to <code>metadata.links</code> or set the{' '}
                <code>backstage.io/techdocs-ref</code> / <code>adhar.io/docs</code> annotation to
                publish documentation here. Markdown in the repo renders inline; an external docs
                site opens in a new tab.
              </>
            }
          />
        </CardBody>
      </Card>
    )
  }

  const words = text ? text.split(/\s+/).length : 0

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <h3 className="text-sm font-semibold text-content">TechDocs</h3>
            {text != null ? (
              <StatusBadge kind="healthy" className="px-1.5 py-0 text-[10px]">
                embedded
              </StatusBadge>
            ) : null}
            {words > 0 ? (
              <span className="font-mono text-[10px] text-content-subtle">
                {words.toLocaleString()} words · ~{Math.max(1, Math.round(words / 220))} min read
              </span>
            ) : null}
          </div>
          {actions}
        </div>
      </CardHeader>
      <CardBody className="space-y-3">
        {text != null ? (
          <div className="relative flex items-center">
            <span className="pointer-events-none absolute left-2.5 text-content-subtle">
              <DocSearchGlyph />
            </span>
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter sections…"
              className="h-8 w-full rounded-lg border border-edge-default bg-surface-app pl-8 pr-2 text-[12px] text-content placeholder:text-content-subtle focus:border-brand-400 focus:outline-none focus:ring-2 focus:ring-brand-400/20"
            />
          </div>
        ) : null}

        {state === 'loading' ? (
          <div className="flex items-center gap-2 text-xs text-content-muted">
            <Spinner /> Loading documentation…
          </div>
        ) : null}
        {state === 'error' ? (
          <div className="rounded-lg border border-dashed border-edge-default px-3 py-2.5 text-xs text-content-muted">
            Couldn&apos;t load the document inline (it may need auth, or the path doesn&apos;t serve
            raw Markdown). Use <span className="font-medium text-content">Docs</span> above to open it.
          </div>
        ) : null}
        {state === 'external' ? (
          <div className="rounded-lg border border-dashed border-edge-default px-3 py-2.5 text-xs text-content-muted">
            Documentation is hosted on another origin, so the browser can&apos;t embed it. Use{' '}
            <span className="font-medium text-content">Docs</span> to open it in a new tab.
          </div>
        ) : null}

        {text != null ? (
          <div className={cn('grid gap-4', toc.length > 2 ? 'lg:grid-cols-[180px_minmax(0,1fr)]' : '')}>
            {toc.length > 2 ? (
              <nav className="hidden max-h-[28rem] overflow-y-auto lg:block">
                <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-content-subtle">
                  On this page
                </div>
                <ul className="space-y-0.5 border-l border-edge-subtle">
                  {toc.map((h, i) => (
                    <li key={`${h.id}-${i}`}>
                      <button
                        type="button"
                        onClick={() => {
                          const el = bodyRef.current?.querySelector(`#${CSS.escape(h.id)}`)
                          el?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                        }}
                        className={cn(
                          '-ml-px block w-full border-l-2 border-transparent py-0.5 pl-2.5 text-left text-[11px] text-content-muted transition-colors hover:border-brand-400 hover:text-content',
                          h.level === 1 && 'font-medium text-content',
                          h.level === 3 && 'pl-5 text-[11px]',
                        )}
                      >
                        {h.title}
                      </button>
                    </li>
                  ))}
                </ul>
              </nav>
            ) : null}
            <div
              ref={bodyRef}
              className="max-h-[32rem] overflow-y-auto rounded-lg border border-edge-subtle bg-surface-raised px-5 py-4"
            >
              <Markdown source={filtered ?? text} base={resolvedUrl ?? url} />
            </div>
          </div>
        ) : null}

        <div className="truncate font-mono text-[10px] text-content-subtle">{resolvedUrl ?? url}</div>
      </CardBody>
    </Card>
  )
}

/** GitHub-style heading anchor, matching what `Markdown` renders. */
function slugifyHeading(t: string): string {
  return t.toLowerCase().replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-')
}

function DocAction({ href, icon, label, primary = false }: { href: string; icon: 'repo' | 'docs' | 'runbook'; label: string; primary?: boolean }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className={cn(
        'inline-flex items-center gap-1.5 rounded-md font-semibold transition-colors',
        // No tint at all: these are links out of the console, and any colour
        // on one of them made it read as the page's own primary action. The
        // "primary" one is only bigger.
        primary
          ? 'px-3 py-1.5 text-xs border border-edge-default bg-surface-raised text-content shadow-sm hover:border-edge-strong hover:bg-surface-sunken'
          : 'bg-surface-raised px-1.5 py-1 text-[10px] text-content-muted ring-1 ring-edge-default hover:bg-surface-sunken hover:text-content',
      )}
    >
      <LinkGlyph icon={icon} />
      {label}
    </a>
  )
}

function DocSearchGlyph() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="11" cy="11" r="7" />
      <path d="m21 21-4.35-4.35" />
    </svg>
  )
}

/* ─────────── scorecard breakdown (drawer) ─────────── */

/* ─────────── icons / glyphs ─────────── */

function KindGlyph({
  kind,
  type,
  size = 'md',
}: {
  kind: EntityKind
  type?: string
  size?: 'md' | 'lg'
}) {
  const tone = KIND_TONES[kind]
  const letter = LETTER_FOR[kind][type ?? ''] ?? KIND_LABEL[kind][0]
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center justify-center rounded-lg font-bold tracking-tight',
        tone,
        size === 'lg' ? 'h-10 w-10 text-[11px]' : 'h-6 w-6 text-[10px]',
      )}
    >
      {letter}
    </span>
  )
}

/**
 * Entity KIND is a category, not a status — so it does not get status colours.
 *
 * These were seven arbitrary hues, and three of them were the console's status
 * palette: emerald for API, amber for Domain, rose for Group. On this very
 * page emerald/amber/rose already mean healthy / needs-attention / failed —
 * the "Needs attention" tile is amber, and it sits directly above a row of
 * amber Domain chips that are not warnings at all. Colour was doing two
 * contradictory jobs at once, which is what made the page read as noisy and
 * the chips read as alarming.
 *
 * Two families now, and the LETTER does the distinguishing within each:
 *
 *   software you build and run  → brand tint   (Component, API, Resource)
 *   how the org is arranged     → neutral tint (System, Domain, Group, User)
 *
 * That leaves emerald / amber / rose free to mean only what they mean
 * everywhere else in the console.
 */
const KIND_SOFTWARE =
  'bg-brand-500/10 dark:bg-brand-500/12 text-brand-700 dark:text-brand-300'
const KIND_ORG =
  'bg-surface-sunken text-content-muted ring-1 ring-edge-default'

const KIND_TONES: Record<EntityKind, string> = {
  Component: KIND_SOFTWARE,
  API: KIND_SOFTWARE,
  Resource: KIND_SOFTWARE,
  System: KIND_ORG,
  Domain: KIND_ORG,
  Group: KIND_ORG,
  User: KIND_ORG,
}

const LETTER_FOR: Record<EntityKind, Record<string, string>> = {
  Component: {
    service: 'SV',
    website: 'WB',
    library: 'LB',
    'mobile-app': 'MB',
    documentation: 'DC',
  },
  API: { openapi: 'OA', asyncapi: 'AS', graphql: 'GQ', grpc: 'GR', trpc: 'TR' },
  Resource: {
    database: 'DB',
    cache: 'CA',
    queue: 'QQ',
    topic: 'TP',
    bucket: 'BK',
    cdn: 'CD',
    cluster: 'CL',
    's3-bucket': 'S3',
  },
  System: {},
  Domain: {},
  Group: {},
  User: {},
}

function LinkGlyph({
  icon,
}: {
  icon?: 'docs' | 'dashboard' | 'repo' | 'runbook' | 'chat' | 'on-call'
}) {
  switch (icon) {
    case 'docs':
      return (
        <Svg>
          <path d="M4 4h12a2 2 0 0 1 2 2v14H6a2 2 0 0 1-2-2V4z" />
          <path d="M9 8h6" />
          <path d="M9 12h6" />
          <path d="M9 16h4" />
        </Svg>
      )
    case 'dashboard':
      return (
        <Svg>
          <rect x="3" y="3" width="7" height="9" rx="1" />
          <rect x="14" y="3" width="7" height="5" rx="1" />
          <rect x="14" y="12" width="7" height="9" rx="1" />
          <rect x="3" y="16" width="7" height="5" rx="1" />
        </Svg>
      )
    case 'repo':
      return (
        <Svg>
          <path d="M3 7v12a2 2 0 0 0 2 2h14V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v2z" />
          <path d="M3 7h16" />
        </Svg>
      )
    case 'runbook':
      return (
        <Svg>
          <path d="M2 6h20v12H2z" />
          <path d="M6 10h12" />
          <path d="M6 14h8" />
        </Svg>
      )
    case 'chat':
      return (
        <Svg>
          <path d="M21 12a9 9 0 1 1-3.5-7.1L21 4l-1 4.5A9 9 0 0 1 21 12z" />
        </Svg>
      )
    case 'on-call':
      return (
        <Svg>
          <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.37 1.9.72 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.35 1.85.59 2.81.72A2 2 0 0 1 22 16.92z" />
        </Svg>
      )
    default:
      return (
        <Svg>
          <path d="M10 13a5 5 0 0 0 7 0l4-4a5 5 0 0 0-7-7l-1 1" />
          <path d="M14 11a5 5 0 0 0-7 0l-4 4a5 5 0 0 0 7 7l1-1" />
        </Svg>
      )
  }
}

const Svg = ({ children }: { children: React.ReactNode }) => (
  <svg
    width="12"
    height="12"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden
  >
    {children}
  </svg>
)

function IconGlobe({ size = 14 }: { size?: number } = {}) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18M12 3c2.5 2.6 2.5 15.4 0 18M12 3c-2.5 2.6-2.5 15.4 0 18" />
    </svg>
  )
}

function IconArrowUpRight({ size = 12 }: { size?: number } = {}) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden className="shrink-0 opacity-70">
      <path d="M7 17 17 7M9 7h8v8" />
    </svg>
  )
}

function IconCopy() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  )
}

function IconSearchLg() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <circle cx="11" cy="11" r="7" />
      <path d="m21 21-4.35-4.35" />
    </svg>
  )
}

function IconSparkle() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <path d="M12 2l1.9 5.6L19.5 9l-5.6 1.9L12 16.5l-1.9-5.6L4.5 9l5.6-1.4L12 2z" />
      <path d="M19 15l.9 2.6 2.6.9-2.6.9L19 22l-.9-2.6-2.6-.9 2.6-.9L19 15z" opacity="0.7" />
    </svg>
  )
}

function IconChevronLeft() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="m15 6-6 6 6 6" />
    </svg>
  )
}

function IconChevronRight() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="m9 6 6 6-6 6" />
    </svg>
  )
}

function IconDots() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <circle cx="5" cy="12" r="1.8" />
      <circle cx="12" cy="12" r="1.8" />
      <circle cx="19" cy="12" r="1.8" />
    </svg>
  )
}

function IconTrash() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3 6h18" />
      <path d="M8 6V4h8v2" />
      <path d="M19 6l-1 14H6L5 6" />
      <path d="M10 11v6M14 11v6" />
    </svg>
  )
}

function IconClose() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.25"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  )
}

function IconPlus() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </svg>
  )
}

function IconRegister() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M12 19V5" />
      <path d="m5 12 7-7 7 7" />
      <path d="M5 21h14" />
    </svg>
  )
}

function IconUsers() {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
      <path d="M16 3.13a4 4 0 0 1 0 7.75" />
    </svg>
  )
}

function IconBookOpen({ size = 14 }: { size?: number } = {}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M2 4h7a3 3 0 0 1 3 3v13a2 2 0 0 0-2-2H2z" />
      <path d="M22 4h-7a3 3 0 0 0-3 3v13a2 2 0 0 1 2-2h8z" />
    </svg>
  )
}

function IconStar() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
    </svg>
  )
}

function IconStarFilled() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
    </svg>
  )
}

function IconAlert() {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" />
      <path d="M12 9v4" />
      <path d="M12 17h.01" />
    </svg>
  )
}

function IconClock() {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <circle cx="12" cy="12" r="10" />
      <path d="M12 6v6l4 2" />
    </svg>
  )
}

function IconBox() {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M21 16V8a2 2 0 0 0-1-1.73L13 2.27a2 2 0 0 0-2 0L4 6.27A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4.04a2 2 0 0 0 2 0l7-4.04A2 2 0 0 0 21 16z" />
      <path d="m3.27 6.96 8.73 5.05 8.73-5.05" />
      <path d="M12 22.08V12" />
    </svg>
  )
}

function IconShield() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
    </svg>
  )
}

function IconDash() {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M5 12h14" />
    </svg>
  )
}

function IconCheck() {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <polyline points="20 6 9 17 4 12" />
    </svg>
  )
}

function IconFilter() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3" />
    </svg>
  )
}

function IconGrid() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <rect x="3" y="3" width="7" height="7" rx="1" />
      <rect x="14" y="3" width="7" height="7" rx="1" />
      <rect x="14" y="14" width="7" height="7" rx="1" />
      <rect x="3" y="14" width="7" height="7" rx="1" />
    </svg>
  )
}

function IconList() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M8 6h13" />
      <path d="M8 12h13" />
      <path d="M8 18h13" />
      <path d="M3 6h.01" />
      <path d="M3 12h.01" />
      <path d="M3 18h.01" />
    </svg>
  )
}

function IconTable() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M3 10h18" />
      <path d="M9 4v16" />
    </svg>
  )
}

/* ─────────── register-existing modal ─────────── */

const KIND_OPTIONS: { value: EntityKind; label: string }[] = [
  { value: 'Component', label: 'Component (service / library / website)' },
  { value: 'API', label: 'API' },
  { value: 'Resource', label: 'Resource (database, queue, bucket…)' },
  { value: 'System', label: 'System' },
  { value: 'Domain', label: 'Domain' },
]

const LIFECYCLE_OPTIONS: { value: Lifecycle; label: string }[] = [
  { value: 'production', label: 'Production' },
  { value: 'staging', label: 'Staging' },
  { value: 'experimental', label: 'Experimental' },
  { value: 'deprecated', label: 'Deprecated' },
]

/**
 * One-screen "register an existing service" form.
 *
 * Fast paths:
 *   - paste a repo URL → we extract a slug for `name`
 *   - everything else (kind, owner, lifecycle) ships with sensible defaults
 *
 * Required: just `name`. Owner defaults to the org's most common owner if
 * one is detectable; otherwise to `team:platform`. Kind defaults to
 * `Component` since most additions are services.
 */
function RegisterExistingModal({
  open,
  onClose,
  onCreated,
  owners,
  systems,
  team,
}: {
  open: boolean
  onClose(): void
  onCreated(e: Entity): void
  owners: { value: string; label: string }[]
  systems: { value: string; label: string }[]
  /** The team being worked in: what it registers is its own unless it says otherwise. */
  team: string
}) {
  const register = useRegisterEntity()
  const [repoUrl, setRepoUrl] = useState('')
  const [name, setName] = useState('')
  const [kind, setKind] = useState<EntityKind>('Component')
  const [owner, setOwner] = useState('')
  const [description, setDescription] = useState('')
  const [system, setSystem] = useState('')
  const [lifecycle, setLifecycle] = useState<Lifecycle>('production')
  const [tags, setTags] = useState('')
  const [more, setMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const firstFieldRef = useRef<HTMLInputElement | null>(null)

  const ownerOptions = useMemo(() => owners.filter((o) => o.value !== 'all'), [owners])
  const systemOptions = useMemo(() => systems.filter((s) => s.value !== 'all'), [systems])

  // Read through a ref so the reset below runs on OPEN only. `ownerOptions`
  // is rebuilt on every background catalog refetch; as a dependency it wiped
  // the form (and stole focus) while the user was typing.
  const ownerOptionsRef = useRef(ownerOptions)
  ownerOptionsRef.current = ownerOptions
  const teamRef = useRef(team)
  teamRef.current = team

  // Reset form whenever the dialog re-opens so an aborted draft doesn't
  // resurrect later. The owner defaults to the team being worked in, else
  // to the first owner in the catalog, else to a stable fallback.
  useEffect(() => {
    if (!open) return
    const ownerOptions = ownerOptionsRef.current
    setRepoUrl('')
    setName('')
    setKind('Component')
    setOwner(teamRef.current ? `group:${teamRef.current}` : ownerOptions[0]?.value ?? 'team:platform')
    setDescription('')
    setSystem('')
    setLifecycle('production')
    setTags('')
    setMore(false)
    setError(null)
    // Focus on the URL field for the fastest path.
    const raf = requestAnimationFrame(() => firstFieldRef.current?.focus())
    return () => cancelAnimationFrame(raf)
  }, [open])

  function detectFromUrl() {
    if (!repoUrl.trim()) return
    try {
      const u = new URL(repoUrl.trim())
      const segments = u.pathname.split('/').filter(Boolean)
      const slug = (segments[segments.length - 1] || '').replace(/\.git$/, '')
      if (slug) {
        setName((current) => current || slug.toLowerCase())
        if (!description) {
          setDescription(`Imported from ${u.hostname}/${segments.slice(0, 2).join('/')}.`)
        }
      }
    } catch {
      setError(
        'That URL doesn’t look right — paste a full repo URL like https://gitea.example.com/team/svc.',
      )
    }
  }

  function submit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    const trimmed = name.trim().toLowerCase()
    if (!trimmed) {
      setError('Name is required.')
      return
    }
    if (!/^[a-z0-9][a-z0-9-]*$/.test(trimmed)) {
      setError('Name can only contain lowercase letters, numbers, and hyphens.')
      return
    }
    // `type="url"` happily accepts `javascript:…`; the value becomes a link
    // every catalog viewer can click, so only http(s) is stored.
    if (repoUrl.trim() && !isHttpUrl(repoUrl)) {
      setError('Repository URL must start with http:// or https://.')
      return
    }
    const links = repoUrl.trim()
      ? [{ url: repoUrl.trim(), title: 'Repository', icon: 'repo' as const }]
      : undefined
    const entity: Entity = {
      apiVersion: 'backstage.io/v1alpha1',
      kind,
      metadata: {
        name: trimmed,
        namespace: 'default',
        title: trimmed,
        description: description.trim() || undefined,
        tags: tags
          .split(',')
          .map((t) => t.trim().toLowerCase())
          .filter(Boolean),
        links,
      },
      spec: {
        type: kind === 'Component' ? 'service' : undefined,
        lifecycle,
        owner: owner || 'team:platform',
        system: system || undefined,
      },
    }
    register.mutate(entity, {
      onSuccess: (saved) => onCreated(saved),
      onError: (err) => setError(err instanceof Error ? err.message : 'Could not register entity.'),
    })
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      width="lg"
      branded
      title="Register existing service"
      description="Already running somewhere? Drop the basics in here — we’ll add it to the catalog so it shows up next to everything else."
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            size="sm"
            type="submit"
            form="register-existing-form"
            loading={register.isPending}
          >
            Register
          </Button>
        </>
      }
    >
      <form id="register-existing-form" onSubmit={submit} className="space-y-5">
        {/* Quick path — paste a repo URL, auto-fill the name. */}
        <div className="rounded-xl border border-edge-default bg-surface-sunken/60 p-3.5">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-content-subtle">
            Fast path
          </div>
          <div className="mt-1.5 flex flex-col gap-2 sm:flex-row">
            <Input
              ref={firstFieldRef}
              type="url"
              placeholder="https://gitea.example.com/team/service-name"
              value={repoUrl}
              onChange={(e) => setRepoUrl(e.target.value)}
              className="flex-1"
            />
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={detectFromUrl}
              disabled={!repoUrl.trim()}
            >
              Detect basics
            </Button>
          </div>
          <p className="mt-1.5 text-[11px] text-content-muted">
            Paste a Git URL — we’ll pre-fill the name from the repo slug.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <FormField label="Name" required hint="lowercase, hyphens only">
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="orders-svc"
              required
            />
          </FormField>

          <FormField label="Kind">
            <Select value={kind} onChange={(e) => setKind(e.target.value as EntityKind)}>
              {KIND_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </Select>
          </FormField>

          <FormField label="Owner">
            <Select value={owner} onChange={(e) => setOwner(e.target.value)}>
              {ownerOptions.length === 0 ? (
                <option value="team:platform">team:platform</option>
              ) : (
                ownerOptions.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))
              )}
            </Select>
          </FormField>

          <FormField label="Lifecycle">
            <Select value={lifecycle} onChange={(e) => setLifecycle(e.target.value as Lifecycle)}>
              {LIFECYCLE_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </Select>
          </FormField>
        </div>

        <FormField label="Description" hint="Optional. One sentence is plenty.">
          <Textarea
            rows={2}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="What does this service do?"
          />
        </FormField>

        <button
          type="button"
          onClick={() => setMore((v) => !v)}
          className="inline-flex items-center gap-1 text-[11px] font-medium text-content-muted hover:text-content"
        >
          <span className={cn('inline-block transition-transform', more ? 'rotate-90' : '')}>
            ▸
          </span>
          {more ? 'Hide' : 'Show'} more options
        </button>

        {more ? (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <FormField label="System">
              <Select value={system} onChange={(e) => setSystem(e.target.value)}>
                <option value="">— None —</option>
                {systemOptions.map((s) => (
                  <option key={s.value} value={s.value}>
                    {s.label}
                  </option>
                ))}
              </Select>
            </FormField>

            <FormField label="Tags" hint="Comma-separated">
              <Input
                value={tags}
                onChange={(e) => setTags(e.target.value)}
                placeholder="payments, java, hot"
              />
            </FormField>
          </div>
        ) : null}

        {error ? (
          <div className="rounded-md bg-rose-50 dark:bg-rose-500/10 px-3 py-2 text-[12px] font-medium text-rose-700 dark:text-rose-300">
            {error}
          </div>
        ) : null}
      </form>
    </Modal>
  )
}
