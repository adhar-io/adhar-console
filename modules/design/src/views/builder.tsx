import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, EmptyState, type Facet, type FacetValues, FilterBar, PageHeader, Select, Skeleton, Spinner, useGiteaOrg, useToast, VIEW_ICONS } from '@adhar/shell-ui'
import { cn, formatRelative } from '@adhar/utils'
import { gitea } from '@adhar/api-clients'
import { BuilderApp, defaultProjectFor, normalizeProject, type BuilderController, type BuilderSaveEvent, type ThemePreset } from '@adhar/builder'
import type { BuilderProject } from '@adhar/builder/project'
import { familyOf, isEditable, loadCanvasCss, loadParser, openRepo, plainCanvasCss, previewFile, SUPPORTED_FRAMEWORKS, type ParseFn } from '@adhar/builder/code'
import { KIND, useCollection, useUpdate } from '../data/store.ts'
import type { DesignFileMeta, Wireframe } from '../data/types.ts'
import { addWireframePage, projectToBlocks, wireframeToProject } from '../data/wireframe-builder.ts'
import { useEffectiveTokens } from '../data/token-scope.ts'
import { useDesignScope } from '../data/design-scope.ts'
import { appProjectSlug } from '../data/designer-catalog.ts'
import { themeFromTokenSet, WORKSPACE_THEME_ID } from '../data/builder-theme.ts'
import { useUrlParams } from '../data/builder-nav.ts'
import { matchApps, repoApi, useCatalogApps, useDesignerRepos, useLastCommit, useRepoBranches, useRepoFramework, useRepoFrameworks } from '../data/designer-repos.ts'
import { isUiRepo, judgeRepos, notEditableReason, type CatalogApp } from '../data/designer-catalog.ts'
import { ErrorBlock } from '../components/async-states.tsx'
import { Icon } from '../components/ui-bits.tsx'
import { Panel, PanelList } from '../components/panel.tsx'
import { ReviewChanges } from '../components/review-changes.tsx'

/**
 * Design → Visual Designer — repository first.
 *
 *   • Library: the organisation's repositories (Gitea), labelled with the
 *     platform Applications that deploy them (team / project), with the
 *     detected framework and the last commit.
 *   • Editor:  open an app on a branch; its pages are read from the code and
 *     edited visually (`@adhar/builder`). Code the designer doesn't understand
 *     is preserved exactly. "Review & commit" shows the diff and writes a new
 *     branch + pull request (default) or commits to the branch.
 *   • URL:     `?section=builder&repo=<owner/name>&branch=<b>&page=<path>`.
 */
const PARAMS = ['repo', 'branch', 'page', 'new', 'from'] as const

export function Builder() {
  const [params, setParams] = useUrlParams(PARAMS)
  const apps = useCatalogApps()
  const scope = useDesignScope()
  // The open repository's project (via the catalog application that deploys
  // it) decides which token set the canvas theme follows.
  const repoName = params.repo?.split('/').pop()
  const repoOwner = params.repo?.includes('/') ? params.repo.split('/')[0] : undefined
  const app = repoName ? matchApps(apps.data ?? [], { name: repoName, owner: repoOwner })[0] : undefined
  const project = app ? appProjectSlug(app, scope.projects) : undefined
  const workspaceTheme = useWorkspaceTheme(project)

  // The Design dashboard's old "New → Visual designer" link: there's nothing
  // to create here any more — apps come from repositories. Drop the flag.
  useEffect(() => {
    if (params.new) setParams({ new: undefined }, { replace: true })
  }, [params.new, setParams])

  if (params.repo) {
    return (
      <RepoEditor
        key={`${params.repo}@${params.branch ?? ''}@${params.from ?? ''}`}
        fullName={params.repo}
        branch={params.branch}
        page={params.page}
        fromWireframe={params.from}
        onWireframeDone={() => setParams({ from: undefined }, { replace: true })}
        workspaceTheme={workspaceTheme}
        onBranch={(b) => setParams({ branch: b, page: undefined })}
        onPage={(p) => setParams({ page: p }, { replace: true })}
        onBack={() => setParams({ repo: undefined, branch: undefined, page: undefined, from: undefined })}
      />
    )
  }
  return <RepoLibrary onOpen={(repo, branch, from) => setParams({ repo, branch, page: undefined, from })} />
}

/**
 * The design-token set as a builder theme — the project's set (workspace +
 * project overrides) when the app belongs to a project, else the workspace
 * set; null until/unless it has colours. Edits on Design Tokens re-theme the
 * canvas on the next read.
 */
function useWorkspaceTheme(project?: string): ThemePreset | null {
  const { effective, workspaceStored, overrideCount } = useEffectiveTokens(project)
  return useMemo(() => {
    if (!workspaceStored && !overrideCount) return null
    const t = themeFromTokenSet(effective)
    return t && project && overrideCount ? { ...t, name: `Project · ${project}` } : t
  }, [effective, workspaceStored, overrideCount, project])
}

/* ───────────────────────────── library ───────────────────────────── */

type InboxRepo = { repo: { name: string; full_name: string; default_branch: string }; apps: CatalogApp[] }
type LibView = 'list' | 'grid'
const LIB_VIEW_KEY = 'adhar.design.builder.view'

function RepoLibrary({ onOpen }: { onOpen(fullName: string, branch?: string, from?: string): void }) {
  const repos = useDesignerRepos()
  const apps = useCatalogApps()
  const [query, setQuery] = useState('')
  const [values, setValues] = useState<FacetValues>({})
  const [view, setViewState] = useState<LibView>(() => {
    try {
      return localStorage.getItem(LIB_VIEW_KEY) === 'grid' ? 'grid' : 'list'
    } catch {
      return 'list'
    }
  })
  const setView = (v: LibView) => {
    setViewState(v)
    try {
      localStorage.setItem(LIB_VIEW_KEY, v)
    } catch { /* private mode */ }
  }
  // Opening reads the repo tree and parses pages — give the click instant feedback.
  const [opening, setOpening] = useState<string | null>(null)
  const start = (fullName: string, branch?: string, from?: string) => {
    if (opening) return
    setOpening(fullName)
    // Paint the pending state before the editor takes over.
    requestAnimationFrame(() => onOpen(fullName, branch, from))
  }

  // Mirrors, archived / empty repos and the platform's own repositories are
  // never listed, not even with "Include every repository": a change made there
  // is refused or overwritten (designer-catalog.ts `notEditableReason`).
  const judged = useMemo(() => judgeRepos(repos.data ?? [], apps.data ?? []), [repos.data, apps.data])
  const frameworks = useRepoFrameworks(judged.filter((x) => x.verdict === 'check').map((x) => x.repo))
  type Judged = (typeof judged)[number]
  const isUi = (x: Judged) => isUiRepo(x.verdict, frameworks.get(x.repo.name))
  const hiddenCount = judged.filter((x) => !isUi(x)).length
  const anyApps = (apps.data ?? []).length > 0

  const more = values.more ?? []
  const teams = values.team ?? []
  const projects = values.project ?? []
  const base = judged.filter((x) => more.includes('all') || isUi(x))
  const rows = useMemo(() => {
    const q = query.trim().toLowerCase()
    return base
      .filter((x) => !more.includes('apps') || x.apps.length > 0)
      .filter((x) => !teams.length || x.apps.some((a) => a.team && teams.includes(a.team)))
      .filter((x) => !projects.length || x.apps.some((a) => a.project && projects.includes(a.project)))
      .filter((x) => !q || [x.repo.name, x.repo.description ?? '', ...x.apps.flatMap((a) => [a.name, a.team ?? '', a.project ?? ''])].join(' ').toLowerCase().includes(q))
      .sort((a, b) => (b.apps.length - a.apps.length) || b.repo.updated_at.localeCompare(a.repo.updated_at))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base, query, values])

  const facets = useMemo<Facet[]>(() => {
    const count = (fn: (x: Judged) => boolean) => base.filter(fn).length
    const teamSet = [...new Set(base.flatMap((x) => x.apps.map((a) => a.team).filter(Boolean) as string[]))].sort()
    const projectSet = [...new Set(base.flatMap((x) => x.apps.map((a) => a.project).filter(Boolean) as string[]))].sort()
    const out: Facet[] = []
    if (projectSet.length) out.push({ id: 'project', label: 'Project', kind: 'multi', options: projectSet.map((p) => ({ value: p, label: p, count: count((x) => x.apps.some((a) => a.project === p)) })) })
    if (teamSet.length) out.push({ id: 'team', label: 'Team', kind: 'multi', options: teamSet.map((t) => ({ value: t, label: t, count: count((x) => x.apps.some((a) => a.team === t)) })) })
    out.push({
      id: 'more',
      label: 'Show',
      kind: 'multi',
      options: [
        ...(anyApps ? [{ value: 'apps', label: 'Platform apps only', count: count((x) => x.apps.length > 0) }] : []),
        ...(hiddenCount ? [{ value: 'all', label: `Include every repository (${hiddenCount} more)`, count: hiddenCount }] : []),
      ],
    })
    return out.filter((f) => f.options.length)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base, anyApps, hiddenCount])

  return (
    <div className='space-y-5'>
      <PageHeader
        title='Visual Designer'
        actions={<Button variant='secondary' leading={<Icon name='refresh' />} onClick={() => void repos.refetch()} loading={repos.isFetching && !repos.isLoading}>Refresh</Button>}
      />
      {repos.error ? (
        <ErrorBlock title='Couldn’t list repositories' error={repos.error as Error} onRetry={() => void repos.refetch()} />
      ) : repos.isLoading ? (
        <div className='space-y-2'>{Array.from({ length: 5 }, (_, i) => <Skeleton key={i} height={64} className='block w-full' rounded='lg' />)}</div>
      ) : (repos.data ?? []).length === 0 ? (
        <EmptyState icon={<Icon name='git' size={22} />} title='No repositories yet' description={`The Visual Designer edits the web apps in your Gitea repositories — ${SUPPORTED_FRAMEWORKS}. Create or import a repository in Develop → Repositories, then open it here.`} />
      ) : (
        <>
          <DesignInbox judged={judged} onStart={start} opening={opening} />
          <FilterBar
            search={{ value: query, onChange: setQuery, placeholder: 'Search apps, repositories, teams and projects…' }}
            facets={facets}
            values={values}
            onValuesChange={setValues}
            view={{ value: view, onChange: (v) => setView(v as LibView), options: [{ value: 'list', label: 'List', icon: VIEW_ICONS.list }, { value: 'grid', label: 'Cards', icon: VIEW_ICONS.grid }] }}
            summary={<span>{rows.length} {more.includes('all') ? 'repositor' + (rows.length === 1 ? 'y' : 'ies') : rows.length === 1 ? 'UI app' : 'UI apps'}</span>}
          />
          {rows.length === 0 ? (
            <EmptyState
              compact
              icon={<Icon name='search' size={20} />}
              title={query || teams.length || projects.length || more.includes('apps') ? 'Nothing matches' : 'No UI applications yet'}
              description={query || teams.length || projects.length || more.includes('apps')
                ? 'Try another name, team or project.'
                : `The Visual Designer edits ${SUPPORTED_FRAMEWORKS} apps. Create one from a golden path in Service Catalog → Create New${hiddenCount > 0 ? ', or include every repository' : ''}.`}
              action={query || teams.length || projects.length || more.length ? <Button size='sm' onClick={() => (setQuery(''), setValues({}))}>Clear filters</Button> : undefined}
            />
          ) : view === 'grid' ? (
            <div className='grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3'>
              {rows.map(({ repo, apps }) => (
                <RepoCard key={repo.full_name} repo={repo} apps={apps} opening={opening === repo.full_name} onOpen={() => start(repo.full_name, repo.default_branch)} />
              ))}
            </div>
          ) : (
            <ul className='divide-y divide-edge-subtle overflow-hidden rounded-xl border border-edge-default bg-surface-raised shadow-xs'>
              {rows.map(({ repo, apps }) => (
                <RepoRow key={repo.full_name} repo={repo} apps={apps} opening={opening === repo.full_name} onOpen={() => start(repo.full_name, repo.default_branch)} />
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  )
}

/* ───────────────────────────── design inbox ───────────────────────────── */

interface Draft {
  repo: string
  branch: string
  wireframe?: string
  at: number
  pages: number
}

/** Unsaved Visual Designer sessions kept in this browser (builder-app.tsx drafts). */
function readDrafts(): Draft[] {
  const out: Draft[] = []
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i) ?? ''
      if (!key.startsWith('adhar.builder.draft:repo.')) continue
      const v = JSON.parse(localStorage.getItem(key) ?? 'null') as { at?: number; project?: { source?: { repo?: string; branch?: string }; files?: unknown[]; pages?: unknown[] } } | null
      const src = v?.project?.source
      if (!src?.repo || !src.branch) continue
      const wf = /\.wf-([A-Za-z0-9_-]+)$/.exec(key)?.[1]
      out.push({ repo: src.repo, branch: src.branch, wireframe: wf, at: v?.at ?? 0, pages: (v?.project?.pages ?? v?.project?.files ?? []).length })
    }
  } catch { /* storage blocked */ }
  return out.sort((a, b) => b.at - a.at).slice(0, 6)
}

/** Forget every unsaved Visual Designer session kept in this browser. */
function discardDrafts() {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i) ?? ''
      if (k.startsWith('adhar.builder.draft:repo.')) localStorage.removeItem(k)
    }
  } catch { /* storage blocked */ }
}

/**
 * What the design phase has handed to this one: approved wireframes and Penpot
 * designs marked ready for development, on an application with a repository
 * — and the sessions left unsaved here. Implementation starts from design.
 */
function DesignInbox({ judged, onStart, opening }: { judged: InboxRepo[]; onStart(repo: string, branch?: string, from?: string): void; opening: string | null }) {
  const wireframes = useCollection<Wireframe>(KIND.wireframe)
  const files = useCollection<DesignFileMeta>(KIND.designFile)
  const [drafts, setDrafts] = useState<Draft[]>(() => readDrafts())
  const byRepo = (repo?: string) => {
    if (!repo) return undefined
    const name = repo.split('/').pop()?.toLowerCase()
    return judged.find((x) => x.repo.full_name.toLowerCase() === repo.toLowerCase() || gitea.repoShortName(x.repo.name).toLowerCase() === name)?.repo
  }
  const ready = [
    ...wireframes.items
      .filter((w) => w.review?.state === 'approved' && w.component?.repo && !(w.prs?.length))
      .map((w) => ({ key: `wf:${w.id}`, kind: 'Wireframe' as const, name: `${w.flow} / ${w.name}`, at: w.review?.decidedAt ?? w._updatedAt, repo: byRepo(w.component?.repo), app: w.component!.name, from: w.id })),
    ...files.items
      .filter((f) => f.handoff && f.component?.repo)
      .map((f) => ({ key: `pf:${f.id}`, kind: 'Penpot design' as const, name: f.name, at: f.handoff!.at, repo: byRepo(f.component?.repo), app: f.component!.name, from: undefined, file: f.id })),
  ].filter((x) => x.repo).sort((a, b) => (b.at ?? '').localeCompare(a.at ?? '')).slice(0, 6)

  if (!ready.length && !drafts.length) return null
  return (
    <div className={cn('grid gap-4', ready.length && drafts.length ? 'lg:grid-cols-2' : '')}>
      {ready.length ? (
        <Panel title='Ready to build' count={ready.length} icon={<Icon name='check' />}>
          <PanelList>
            {ready.map((r) => (
              <li key={r.key} className='flex items-center gap-3 px-4 py-2.5'>
                <span className={cn('grid size-8 shrink-0 place-items-center rounded-lg', r.kind === 'Wireframe' ? 'bg-rose-50 text-rose-700 dark:bg-rose-500/10 dark:text-rose-300' : 'bg-sky-50 text-sky-700 dark:bg-sky-500/10 dark:text-sky-300')} aria-hidden>
                  <Icon name={r.kind === 'Wireframe' ? 'frame' : 'pen'} size={14} />
                </span>
                <div className='min-w-0 flex-1'>
                  <div className='truncate text-[13px] font-medium text-content'>{r.name}</div>
                  <div className='truncate text-[11.5px] text-content-subtle'>{r.kind} · {r.app} · {r.at ? formatRelative(r.at) : ''}</div>
                </div>
                <Button
                  size='sm'
                  variant='primary'
                  loading={opening === r.repo!.full_name}
                  onClick={() => onStart(r.repo!.full_name, r.repo!.default_branch, r.from)}
                  title={r.from ? 'Open the repository with this wireframe added as a new page' : 'Open the repository to build this design'}
                >
                  {r.from ? 'Implement' : 'Build'}
                </Button>
              </li>
            ))}
          </PanelList>
        </Panel>
      ) : null}
      {drafts.length ? (
        <Panel
          title='Continue editing'
          count={drafts.length}
          icon={<Icon name='history' />}
          action={{ label: 'Discard all', onClick: () => (discardDrafts(), setDrafts([])) }}
        >
          <PanelList>
            {drafts.map((d) => (
              <li key={`${d.repo}@${d.branch}@${d.wireframe ?? ''}`} className='flex items-center gap-3 px-4 py-2.5'>
                <span className='grid size-8 shrink-0 place-items-center rounded-lg bg-amber-50 text-amber-700 dark:bg-amber-500/10 dark:text-amber-300' aria-hidden>
                  <Icon name='edit' size={14} />
                </span>
                <div className='min-w-0 flex-1'>
                  <div className='truncate text-[13px] font-medium text-content'>{d.repo.split('/').pop()}</div>
                  <div className='truncate text-[11.5px] text-content-subtle'>
                    Unsaved changes on <span className='font-mono'>{d.branch}</span>{d.wireframe ? ' · from a wireframe' : ''} · {d.at ? formatRelative(new Date(d.at).toISOString()) : ''}
                  </div>
                </div>
                <Button size='sm' loading={opening === d.repo} onClick={() => onStart(d.repo, d.branch, d.wireframe)}>Continue</Button>
              </li>
            ))}
          </PanelList>
        </Panel>
      ) : null}
    </div>
  )
}

function RepoCard({ repo, apps, onOpen, opening = false }: {
  repo: { name: string; full_name: string; description?: string; default_branch: string; updated_at: string }
  apps: CatalogApp[]
  onOpen(): void
  opening?: boolean
}) {
  const fw = useRepoFramework(repo.name, repo.default_branch)
  const editable = fw.data ? isEditable(fw.data) : null
  return (
    <button type='button' onClick={onOpen} disabled={opening} className='card-hover group flex flex-col rounded-xl border border-edge-default bg-surface-raised p-4 text-left shadow-xs'>
      <div className='flex items-start gap-3'>
        <span className='grid size-9 shrink-0 place-items-center rounded-lg bg-indigo-50 text-indigo-700 dark:bg-indigo-500/10 dark:text-indigo-300' aria-hidden>
          <Icon name='component' size={16} />
        </span>
        <div className='min-w-0 flex-1'>
          <div className='truncate text-[14px] font-semibold text-content'>{apps[0]?.name ?? repo.name}</div>
          <div className='truncate font-mono text-[11px] text-content-subtle'>{repo.full_name}</div>
        </div>
        {opening ? <Spinner size={14} /> : null}
      </div>
      <p className='mt-3 line-clamp-2 min-h-[2.6em] text-[12.5px] leading-relaxed text-content-muted'>{repo.description || apps[0]?.description || 'No description.'}</p>
      <span className='flex-1' aria-hidden />
      <div className='mt-3 flex flex-wrap items-center gap-1.5 border-t border-edge-subtle pt-3'>
        {fw.isLoading ? <Skeleton width={84} height={20} rounded='full' /> : fw.data ? (
          <Chip tone={editable ? 'brand' : 'slate'}>{fw.data.label}{fw.data.tailwind ? ' · Tailwind' : ''}</Chip>
        ) : <Chip tone='slate'>No web app found</Chip>}
        {apps[0] && (apps[0].team || apps[0].project) ? <Chip tone='slate'>{[apps[0].team, apps[0].project].filter(Boolean).join(' · ')}</Chip> : null}
        <span className='ml-auto text-[11px] text-content-subtle'>{formatRelative(repo.updated_at)}</span>
      </div>
    </button>
  )
}

function RepoRow({ repo, apps, onOpen, opening = false }: {
  repo: { name: string; full_name: string; description?: string; default_branch: string; updated_at: string }
  apps: CatalogApp[]
  onOpen(): void
  opening?: boolean
}) {
  // Details are read lazily, per visible row.
  const ref = useRef<HTMLLIElement>(null)
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const el = ref.current
    if (!el || typeof IntersectionObserver === 'undefined') { setVisible(true); return }
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) { setVisible(true); io.disconnect() } })
    io.observe(el)
    return () => io.disconnect()
  }, [])
  const fw = useRepoFramework(repo.name, visible ? repo.default_branch : undefined)
  const last = useLastCommit(repo.name, visible ? repo.default_branch : undefined)
  const editable = fw.data ? isEditable(fw.data) : null

  return (
    <li ref={ref} className='flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 transition-colors hover:bg-surface-sunken/50'>
      <span className='grid size-9 shrink-0 place-items-center rounded-lg bg-indigo-50 text-indigo-700 dark:bg-indigo-500/10 dark:text-indigo-300' aria-hidden>
        <Icon name='component' size={16} />
      </span>
      <button type='button' onClick={onOpen} className='min-w-0 flex-1 text-left focus-visible:outline-none'>
        <div className='flex flex-wrap items-center gap-2'>
          <span className='truncate text-[13.5px] font-semibold text-content'>{apps[0]?.name ?? repo.name}</span>
          {apps[0] && apps[0].name !== repo.name && <span className='font-mono text-xs text-content-muted'>{repo.name}</span>}
          {apps.slice(0, 1).map((a) => (
            <span key={a.name} className='text-xs text-content-muted'>{[a.team, a.project].filter(Boolean).join(' · ')}</span>
          ))}
        </div>
        <div className='mt-0.5 truncate text-xs text-content-muted'>
          {last.data ? <>{last.data.message.split('\n')[0]} · {formatRelative(last.data.created)}</> : repo.description || `Updated ${formatRelative(repo.updated_at)}`}
        </div>
      </button>
      <div className='flex shrink-0 items-center gap-2'>
        {fw.isLoading || !visible ? <Skeleton width={84} height={20} rounded='full' /> : fw.data ? (
          <Chip tone={editable ? 'brand' : 'slate'}>{fw.data.label}{fw.data.tailwind ? ' · Tailwind' : ''}</Chip>
        ) : <Chip tone='slate'>No web app found</Chip>}
        <span className='hidden rounded bg-surface-sunken px-1.5 font-mono text-[11px] text-content-muted sm:inline'>{repo.default_branch}</span>
        <Button size='sm' variant='primary' onClick={onOpen} loading={opening} disabled={opening}>{opening ? 'Opening…' : 'Open'}</Button>
      </div>
    </li>
  )
}

/** The editor while a repository opens: what is happening, not a blank box. */
function OpeningState({ name, step }: { name: string; step: string }) {
  return (
    <div className='relative overflow-hidden rounded-xl border border-edge-default bg-surface-raised' style={{ height: 'calc(100vh - 210px)', minHeight: 420 }} role='status' aria-live='polite'>
      <div className='absolute inset-x-0 top-0 h-0.5 overflow-hidden bg-brand-500/10'>
        <div className='h-full w-1/3 animate-[opening_1.2s_ease-in-out_infinite] bg-brand-500' />
      </div>
      <style>{'@keyframes opening{0%{transform:translateX(-100%)}100%{transform:translateX(300%)}}'}</style>
      <div className='flex h-full flex-col items-center justify-center gap-3 px-6 text-center'>
        <Spinner size={20} />
        <div className='text-sm font-semibold text-content'>Opening {name}…</div>
        <div className='text-xs text-content-muted'>{step}</div>
      </div>
    </div>
  )
}

function Chip({ tone, children }: { tone: 'brand' | 'slate'; children: ReactNode }) {
  return (
    <span className={cn('inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium',
      tone === 'brand' ? 'bg-brand-500/10 text-brand-700 dark:text-brand-300' : 'bg-surface-sunken text-content-muted')}>
      {children}
    </span>
  )
}

/* ───────────────────────────── editor ───────────────────────────── */

function RepoEditor({ fullName, branch: branchParam, page, fromWireframe, onWireframeDone, workspaceTheme, onBranch, onPage, onBack }: {
  fullName: string
  branch?: string
  page?: string
  /** Wireframe id to add as a new page ("Implement in repo"). */
  fromWireframe?: string
  onWireframeDone(): void
  workspaceTheme: ThemePreset | null
  onBranch(branch: string): void
  onPage(path: string | undefined): void
  onBack(): void
}) {
  const org = useGiteaOrg()
  const toast = useToast()
  const qc = useQueryClient()
  const [owner, name] = fullName.includes('/') ? fullName.split('/', 2) : [org, fullName]
  const repos = useDesignerRepos()
  // The exact owner first: another organisation's repository can share the bare name.
  const repo = repos.data?.find((r) => r.full_name === `${owner}/${name}`) ?? repos.data?.find((r) => r.name === name)
  // A link can still name a repository the library never offers (a mirror, the
  // platform's own repos): it is not opened — a change there would not stick.
  const locked = repo ? notEditableReason(repo) : null
  // Branches of THIS owner's repository: a bare name would ask the tenancy organisation.
  // The address (`cart` at home, `shop/cart` elsewhere) is also what the branch and commit caches are keyed by.
  const addr = gitea.repoAddress(owner, name, org)
  const branches = useRepoBranches(addr)
  const branch = branchParam ?? repo?.default_branch
  const head = branches.data?.find((b) => b.name === branch)?.commit.id
  const api = useMemo(() => repoApi(owner, name, head), [owner, name, head])
  const wireframes = useCollection<Wireframe>(KIND.wireframe)
  const updateWf = useUpdate<Wireframe>(KIND.wireframe)
  const wf = fromWireframe ? wireframes.items.find((w) => w.id === fromWireframe) ?? null : null
  const waitingForWf = !!fromWireframe && wireframes.isLoading

  const opened = useQuery({
    queryKey: ['designer', 'session', owner, name, branch, head, wf?.id ?? ''],
    queryFn: async () => {
      const parse = await loadParser()
      const { session, project } = await openRepo(api, parse, name, branch!)
      project.source = { repo: `${owner}/${name}`, branch: branch!, commit: head }
      if (!session.meta.theme && workspaceTheme && !session.framework.tailwind) project.settings = { ...project.settings, theme: WORKSPACE_THEME_ID }
      // Tailwind repos: their Tailwind compiled in the browser (+ component styles). Other non-React
      // repos (Angular / Vue / Svelte / Solid / static HTML): their plain CSS, scoped to the canvas.
      const otherCss = familyOf(session.framework) === 'react' ? '' : (session.componentCss ?? '')
      const canvasCss = session.framework.tailwind
        ? await loadCanvasCss(session.appCss?.content ?? null, otherCss).catch(() => null)
        : familyOf(session.framework) !== 'react' && (session.appCss || otherCss)
        ? plainCanvasCss(`${session.appCss?.content ?? ''}\n${otherCss}`)
        : null
      // "Implement in repo": the wireframe starts a NEW page; existing pages are untouched.
      if (wf && session.editable) {
        const added = addWireframePage(project, wf)
        return { session, project: added.project, parse, canvasCss, newPage: added.pageId }
      }
      return { session, project, parse, canvasCss, newPage: undefined as string | undefined }
    },
    enabled: !!branch && !!branches.data && !waitingForWf && !locked,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  })

  useEffect(() => {
    for (const w of opened.data?.session.warnings ?? []) toast.warning(w)
    // Once per load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened.data?.session])

  const [review, setReview] = useState<BuilderController | null>(null)
  const themes = useMemo(() => (workspaceTheme ? [workspaceTheme] : []), [workspaceTheme])
  // A wireframe-started session keeps its own draft so it never mixes with a plain one.
  const docId = `repo.${owner}.${name}.${branch ?? ''}${wf ? `.wf-${wf.id}` : ''}`.replace(/[^A-Za-z0-9._-]/g, '-')
  useEffect(() => {
    if (opened.data?.newPage && wf) toast.info(`Added “${wf.name}” as a new page`, { description: 'Review & commit opens a pull request that creates it.' })
    // Once per load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened.data?.newPage])

  const reload = useCallback(() => {
    try { localStorage.removeItem(`adhar.builder.draft:${docId}`) } catch { /* ignore */ }
    setReview(null)
    void qc.invalidateQueries({ queryKey: ['gitea', 'branches', org, addr] })
    void qc.invalidateQueries({ queryKey: ['designer', 'session', owner, name] })
  }, [docId, org, name, owner, addr, qc])

  const branchPicker = (
    <span className='flex items-center gap-2 text-sm font-normal'>
      <Select
        aria-label='Branch'
        value={branch ?? ''}
        onChange={(e: ChangeEvent<HTMLSelectElement>) => onBranch(e.target.value)}
        options={(branches.data ?? []).map((b) => ({ value: b.name, label: b.name }))}
        className='h-8 py-0 font-mono text-xs'
        wrapperClassName='w-44'
      />
      {opened.data && <span className='hidden text-xs text-content-muted md:inline'>{opened.data.session.framework.label}{opened.data.session.framework.tailwind ? ' · Tailwind' : ''}</span>}
    </span>
  )

  if (locked) {
    return (
      <div className='space-y-6'>
        <PageHeader title={<span className='flex items-center gap-2'><BackButton onClick={onBack} />{name}</span>} />
        <EmptyState title={`${name} can’t be edited here`} description={locked}
          action={<Button variant='primary' onClick={onBack}>Back to apps</Button>} />
      </div>
    )
  }
  if (repos.isLoading || branches.isLoading || waitingForWf || (opened.isLoading && !!branch)) {
    return (
      <div className='space-y-4'>
        <PageHeader compact title={<span className='flex items-center gap-2'><BackButton onClick={onBack} />{name}</span>} />
        <OpeningState
          name={name}
          step={repos.isLoading ? 'Finding the repository' : branches.isLoading ? 'Reading branches' : waitingForWf ? 'Loading the wireframe' : `Reading pages and components on ${branch}`}
        />
      </div>
    )
  }
  const failure = repos.error ?? branches.error ?? opened.error
  if (failure || !repo || !branch) {
    return (
      <div className='space-y-6'>
        <PageHeader title={<span className='flex items-center gap-2'><BackButton onClick={onBack} />{name}</span>} />
        <EmptyState title={!repo ? 'Repository not found' : 'Could not open this repository'}
          description={failure instanceof Error ? failure.message : !repo ? `${fullName} isn't in this organisation, or you can't see it.` : 'Try another branch.'}
          action={<Button variant='primary' onClick={onBack}>Back to apps</Button>} />
      </div>
    )
  }
  const data = opened.data
  // A fetch that is paused (offline) is neither loading nor failed: keep the
  // opening state rather than dereferencing data that never arrived.
  if (!data) {
    return (
      <div className='space-y-4'>
        <PageHeader compact title={<span className='flex items-center gap-2'><BackButton onClick={onBack} />{name}</span>} />
        <OpeningState name={name} step={`Reading pages and components on ${branch}`} />
      </div>
    )
  }
  if (!data.session.editable || !data.session.pages.length) {
    return (
      <div className='space-y-6'>
        <PageHeader title={<span className='flex items-center gap-2'><BackButton onClick={onBack} />{name}{branchPicker}</span>} />
        <EmptyState title={data.session.editable ? 'No pages found' : `${data.session.framework.label} isn't supported yet`}
          description={data.session.warnings[0] ?? `The designer edits ${SUPPORTED_FRAMEWORKS} apps.`}
          action={<Button onClick={onBack}>Back to apps</Button>} />
      </div>
    )
  }

  return (
    <>
      <BuilderApp
        key={`${docId}@${head ?? ''}`}
        mode='visual'
        docId={docId}
        docName={name}
        initialProject={data.project}
        isDraftUsable={(d) => d.source?.commit === head && d.source?.branch === branch}
        onBack={onBack}
        titleExtra={branchPicker}
        saveLabel='Review & commit'
        onSaveRequest={(ctl) => setReview(ctl)}
        initialFileId={data.newPage ?? (page ? `pg:${page}` : undefined)}
        onActiveFileChange={(id) => onPage(id?.startsWith('pg:') ? id.slice(3).replace(/#.*$/, '') : undefined)}
        previewCode={(fileId, project: BuilderProject) => previewFile(data.session, project, fileId, data.parse as ParseFn)}
        canvasCss={data.canvasCss}
        themes={themes}
      />
      {review && review.project && (
        <ReviewChanges
          owner={owner}
          repo={repo}
          branch={branch}
          session={data.session}
          project={review.project}
          parse={data.parse}
          api={api}
          onClose={() => setReview(null)}
          onReload={reload}
          onCommitted={(res) => {
            review.markSaved()
            setReview(null)
            // Surface the PR on the wireframe it came from (Wireframes + dashboard).
            if (wf && res.pr) {
              const pr = { repo: `${owner}/${name}`, number: res.pr, branch: res.branch, base: branch, createdAt: new Date().toISOString() }
              updateWf.mutate({ ...wf, prs: [pr, ...(wf.prs ?? [])] }, {
                onError: (e) => toast.error('Could not link the pull request to the wireframe', { description: e.message }),
              })
              onWireframeDone()
            }
            void qc.invalidateQueries({ queryKey: ['gitea', 'branches', org, addr] })
            void qc.invalidateQueries({ queryKey: ['gitea', 'commits', org, addr] })
            if (res.branch !== branch) onBranch(res.branch)
            else reload()
          }}
        />
      )}
    </>
  )
}

function BackButton({ onClick }: { onClick(): void }) {
  return (
    <button type='button' onClick={onClick} aria-label='Back to apps'
      className='inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-content-muted transition-colors hover:bg-surface-hover hover:text-content'>
      <svg width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' strokeWidth='2' strokeLinecap='round' strokeLinejoin='round' aria-hidden>
        <path d='m12 19-7-7 7-7' /><path d='M19 12H5' />
      </svg>
    </button>
  )
}

/* ───────────────────────────── wireframes ───────────────────────────── */

export interface BuilderEmbedProps {
  doc: Wireframe
  /** Persist the edited wireframe. Errors surface as a toast in the builder. */
  onSave(next: Wireframe): Promise<unknown>
  onBack?(): void
  title?: string
}

/** Edit one wireframe in the Visual Designer; Save writes the project back onto it. */
export function BuilderEmbed({ doc, onSave, onBack, title }: BuilderEmbedProps) {
  // A project's wireframe is themed with the project's token set.
  const workspaceTheme = useWorkspaceTheme(doc.project)
  const themes = useMemo(() => (workspaceTheme ? [workspaceTheme] : []), [workspaceTheme])
  const initialProject = useMemo(() => {
    const stored = normalizeProject(doc.builder, doc.name)
    if (stored) return stored
    const base = defaultProjectFor('visual', doc.name)
    if (workspaceTheme) base.settings = { ...base.settings, theme: WORKSPACE_THEME_ID }
    return wireframeToProject(doc, base)
  }, [doc, workspaceTheme])

  const save = useCallback(
    async ({ project }: BuilderSaveEvent) => {
      await onSave({ ...doc, builder: project, blocks: projectToBlocks(project) })
    },
    [doc, onSave],
  )

  return (
    <BuilderApp
      mode='visual'
      docId={`design.wireframe.${doc.id}`}
      docName={doc.name}
      title={title ?? doc.name}
      initialProject={initialProject}
      onSave={save}
      onBack={onBack}
      themes={themes}
      variant='embedded'
      height='calc(100vh - 250px)'
    />
  )
}

export default Builder
