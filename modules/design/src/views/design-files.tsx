import { useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Button,
  DrawerWidenButton,
  EmptyState,
  type Facet,
  type FacetValues,
  Field,
  FilterBar,
  Input,
  Modal,
  PageActions,
  Select,
  Textarea,
  useDrawerWidth,
  useGiteaOrg,
  useOverlayDismiss,
  useToast,
  VIEW_ICONS,
} from '@adhar/shell-ui'
import { cn, formatRelative } from '@adhar/utils'
import { KIND, type Listed, useCollection, useUpdate } from '../data/store.ts'
import type { DesignFileMeta, DesignReview, ReviewState, Wireframe } from '../data/types.ts'
import {
  flattenLibrary,
  type PenpotFile,
  type PenpotStatus,
  thumbnailUrl,
  usePenpotFile,
  usePenpotLibrary,
  usePenpotMutations,
  usePenpotStatus,
} from '../data/penpot.ts'
import { useDesignScope } from '../data/design-scope.ts'
import { useUrlParam } from '../data/builder-nav.ts'
import { designHref, useGoDesign } from '../data/nav.ts'
import { useNewFlag } from '../data/deep-link.ts'
import { useMe } from '../data/me.ts'
import { designFileDraft, mergeLinks } from '../data/plane-map.ts'
import { appRepo, scopedApps, useCatalogApps, useDesignerRepos } from '../data/designer-repos.ts'
import { ErrorBlock, LoadingBlock } from '../components/async-states.tsx'
import { Icon } from '../components/ui-bits.tsx'
import { ComponentSelect, CreateWorkItemsModal, PanelLabel, type PickableApp, PlaneLinksList, REVIEW_META, ReviewBadge } from '../components/integrations.tsx'
import { ProjectTagSelect } from '../components/ux-integrations.tsx'
import { LinkExisting } from '../components/wireframe-integrations.tsx'
import { IconX } from '../components/ux-kit.tsx'

/**
 * Design → Design Files — the organisation's Penpot work inside Adhar.
 *
 * Files, pages, boards and thumbnails are read live from Penpot (through the
 * console, scoped to the organisation's Penpot team). What Penpot does not
 * know — the Adhar project, the application a design is for, the wireframes
 * it realises, Plane work, design review and handoff — is kept next to it in
 * `design.penpot-file`, so a Penpot design takes part in the same process as
 * every other design artifact: review on the dashboard, work items in Plane,
 * implementation in the Visual Designer.
 */

type Row = PenpotFile & { projectName: string; teamName: string; meta?: Listed<DesignFileMeta> }
type View = 'grid' | 'list'
const VIEW_KEY = 'adhar.design.files.view'

export function DesignFiles() {
  const status = usePenpotStatus()
  const ready = !!status.data?.authenticated
  const lib = usePenpotLibrary(ready)
  const metas = useCollection<DesignFileMeta>(KIND.designFile)
  const wireframes = useCollection<Wireframe>(KIND.wireframe)
  const mutations = usePenpotMutations()
  const scope = useDesignScope()
  const toast = useToast()
  const [openId, setOpenId] = useUrlParam('file')
  const [newOpen, setNewOpen] = useState(false)
  const [q, setQ] = useState('')
  const [values, setValues] = useState<FacetValues>({})
  const [sort, setSort] = useState<'modified' | 'name'>('modified')
  const [view, setViewState] = useState<View>(() => {
    try {
      return localStorage.getItem(VIEW_KEY) === 'list' ? 'list' : 'grid'
    } catch {
      return 'grid'
    }
  })
  const setView = (v: View) => {
    setViewState(v)
    try {
      localStorage.setItem(VIEW_KEY, v)
    } catch { /* private mode */ }
  }

  useNewFlag(() => setNewOpen(true), ready && !lib.isLoading)
  const metaById = useMemo(() => new Map(metas.items.map((m) => [m.id, m])), [metas.items])
  const all = useMemo<Row[]>(
    () => flattenLibrary(lib.data).map((f) => ({ ...f, meta: metaById.get(f.id), project: metaById.get(f.id)?.project, team: metaById.get(f.id)?.team })),
    [lib.data, metaById],
  )
  const inScope = useMemo(() => scope.pick(all as (Row & { project?: string; team?: string })[]), [all, scope])

  const filtered = useMemo(() => {
    const n = q.trim().toLowerCase()
    const pick = (k: string) => values[k] ?? []
    const projects = pick('penpot')
    const review = pick('review')
    const more = pick('more')
    const out = inScope
      .filter((f) => !projects.length || projects.includes(f.projectId))
      .filter((f) => !review.length || review.includes(f.meta?.review?.state ?? 'draft'))
      .filter((f) =>
        more.every((m) =>
          m === 'component' ? !!f.meta?.component : m === 'wireframes' ? !!f.meta?.wireframes?.length : m === 'plane' ? !!f.meta?.planeLinks?.length : m === 'handoff' ? !!f.meta?.handoff : m === 'shared' ? !!f.isShared : true
        )
      )
      .filter((f) => !n || [f.name, f.projectName, f.teamName, f.meta?.component?.name ?? ''].join(' ').toLowerCase().includes(n))
    return out.sort((a, b) => sort === 'name' ? a.name.localeCompare(b.name) : (b.modifiedAt ?? '').localeCompare(a.modifiedAt ?? ''))
  }, [inScope, q, values, sort])

  const facets = useMemo<Facet[]>(() => {
    const count = (fn: (f: Row) => boolean) => inScope.filter(fn).length
    const projects = new Map<string, string>()
    for (const f of inScope) projects.set(f.projectId, lib.data && lib.data.teams.length > 1 ? `${f.teamName} / ${f.projectName}` : f.projectName)
    return [
      { id: 'penpot', label: 'Penpot project', kind: 'multi', options: [...projects].map(([value, label]) => ({ value, label, count: count((f) => f.projectId === value) })) },
      {
        id: 'review',
        label: 'Review',
        kind: 'multi',
        options: (['draft', 'in-review', 'changes-requested', 'approved'] as ReviewState[]).map((s) => ({ value: s, label: REVIEW_META[s].label, count: count((f) => (f.meta?.review?.state ?? 'draft') === s) })),
      },
      {
        id: 'more',
        label: 'Show only',
        kind: 'multi',
        options: [
          { value: 'handoff', label: 'Ready for development', count: count((f) => !!f.meta?.handoff) },
          { value: 'component', label: 'Linked to an application', count: count((f) => !!f.meta?.component) },
          { value: 'wireframes', label: 'Linked to wireframes', count: count((f) => !!f.meta?.wireframes?.length) },
          { value: 'plane', label: 'With work items', count: count((f) => !!f.meta?.planeLinks?.length) },
          { value: 'shared', label: 'Shared libraries', count: count((f) => !!f.isShared) },
        ],
      },
    ]
  }, [inScope, lib.data])

  if (status.isLoading || (ready && lib.isLoading)) return <LoadingBlock label="Reading design files from Penpot…" />
  if (status.error) return <ErrorBlock error={status.error as Error} onRetry={() => void status.refetch()} />
  const st = status.data!
  const openPenpot = st.publicUrl
    ? <Button variant="secondary" leading={<Icon name="external" />} onClick={() => globalThis.open(st.publicUrl!, '_blank', 'noopener')}>Open Penpot</Button>
    : null

  if (!ready) return <SetupState status={st} action={openPenpot} />
  if (lib.error) return <ErrorBlock title="Couldn’t read Penpot" error={lib.error as Error} onRetry={() => void lib.refetch()} />
  if (lib.data?.missingTeam) {
    return (
      <>
        <PageActions>{openPenpot}</PageActions>
        <EmptyState
          icon={<Icon name="pen" size={22} />}
          title="Your organisation has no Penpot team yet"
          description={`Design files are shared through a Penpot team named after your organisation${lib.data.orgName ? ` (“${lib.data.orgName}”)` : ''}. Create it here, then invite your designers to it in Penpot.`}
          action={
            <Button
              size="sm"
              variant="primary"
              loading={mutations.createTeam.isPending}
              onClick={() =>
                mutations.createTeam.mutate(undefined, {
                  onSuccess: (r) => toast.success('Penpot team created', { description: r.team.name }),
                  onError: (e) => toast.error('Could not create the team', { description: e.message }),
                })}
            >
              Create the Penpot team
            </Button>
          }
        />
      </>
    )
  }

  const notJoined = (lib.data?.teams ?? []).filter((t) => t.joined === false)
  const projectsList = lib.data?.teams.flatMap((t) => t.projects.map((p) => ({ ...p, teamName: t.name }))) ?? []
  const open = openId ? all.find((f) => f.id === openId) : undefined
  const inReview = inScope.filter((f) => f.meta?.review?.state === 'in-review').length
  const groups = groupByProject(filtered)

  return (
    <div className="space-y-4">
      <PageActions>
        {openPenpot}
        <Button variant="secondary" leading={<Icon name="refresh" />} onClick={() => void mutations.refresh().then(() => toast.success('Design files refreshed'))}>Refresh</Button>
        <Button variant="primary" leading={<Icon name="plus" />} onClick={() => setNewOpen(true)} disabled={!projectsList.length}>New design file</Button>
      </PageActions>

      {notJoined.map((t) => (
        <div key={t.id} className="flex flex-wrap items-center gap-3 rounded-xl border border-edge-default bg-surface-raised px-4 py-3">
          <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-brand-50 text-brand-700 dark:bg-brand-500/15 dark:text-brand-200"><Icon name="pen" /></span>
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium text-content">You’re not in the “{t.name}” team in Penpot yet</div>
            <div className="text-[12px] text-content-muted">Join it to open and edit these designs in Penpot. You’ll sign in to Penpot with your usual account.</div>
          </div>
          <Button
            size="sm"
            variant="primary"
            loading={mutations.join.isPending && mutations.join.variables === t.id}
            onClick={() =>
              mutations.join.mutate(t.id, {
                onSuccess: (r) => {
                  if (r.joined) return toast.success(`You’re in “${r.team}”`, { description: 'Its designs now open in Penpot.' })
                  if (r.url) globalThis.open(r.url, '_blank', 'noopener')
                  toast.success(r.url ? 'Invitation opened in Penpot' : 'Invitation created', { description: r.url ? `Sign in to Penpot and accept it to join “${r.team}”.` : `Sign in to Penpot to accept the invitation to “${r.team}”.` })
                },
                onError: (e) => toast.error('Could not join the team', { description: e.message }),
              })}
          >
            Join in Penpot
          </Button>
        </div>
      ))}

      {all.length === 0 ? (
        <EmptyState
          icon={<Icon name="pen" size={22} />}
          title="No design files yet"
          description="Create a Penpot file for a screen, a flow or a component library. It opens in Penpot, and shows here with its pages, boards, review and the work it leads to."
          action={<Button size="sm" variant="primary" leading={<Icon name="plus" />} onClick={() => setNewOpen(true)} disabled={!projectsList.length}>New design file</Button>}
        />
      ) : (
        <>
          <FilterBar
            search={{ value: q, onChange: setQ, placeholder: 'Search design files, projects and applications…' }}
            facets={facets}
            values={values}
            onValuesChange={setValues}
            view={{ value: view, onChange: (v) => setView(v as View), options: [{ value: 'grid', label: 'Cards', icon: VIEW_ICONS.grid }, { value: 'list', label: 'List', icon: VIEW_ICONS.list }] }}
            sort={{ value: sort, onChange: (v) => setSort(v as typeof sort), options: [{ value: 'modified', label: 'Recently edited' }, { value: 'name', label: 'Name' }] }}
            summary={<span>{filtered.length} file{filtered.length === 1 ? '' : 's'}{inReview ? ` · ${inReview} in review` : ''}</span>}
          />
          {filtered.length === 0 ? (
            <EmptyState
              compact
              icon={<Icon name="search" size={20} />}
              title="No design files match"
              description={inScope.length ? 'Try a different search, or clear the filters.' : `No design file is tagged with ${scope.label}. Open a file and set its project.`}
              action={inScope.length ? <Button size="sm" onClick={() => (setQ(''), setValues({}))}>Clear filters</Button> : undefined}
            />
          ) : view === 'list' ? (
            <FileTable rows={filtered} onOpen={(id) => setOpenId(id)} />
          ) : (
            <div className="space-y-6">
              {groups.map((g) => (
                <section key={g.id} className="space-y-3">
                  <div className="flex items-center gap-2.5">
                    <span className="grid size-7 place-items-center rounded-lg bg-sky-50 text-sky-700 dark:bg-sky-500/10 dark:text-sky-300" aria-hidden>
                      <Icon name="folder" size={14} />
                    </span>
                    <h3 className="text-[14px] font-semibold text-content">{g.name}</h3>
                    {lib.data && lib.data.teams.length > 1 ? <span className="text-xs text-content-subtle">{g.team}</span> : null}
                    <span className="rounded-full bg-surface-sunken px-1.5 font-mono text-[10px] text-content-subtle">{g.rows.length}</span>
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
                    {g.rows.map((f) => <FileCard key={f.id} f={f} onOpen={() => setOpenId(f.id)} />)}
                  </div>
                </section>
              ))}
            </div>
          )}
        </>
      )}

      {open ? (
        <FileDrawer
          key={open.id}
          row={open}
          wireframes={wireframes.items}
          onClose={() => setOpenId(undefined, { replace: true })}
        />
      ) : null}
      <NewFileModal
        open={newOpen}
        onClose={() => setNewOpen(false)}
        projects={projectsList}
        wireframes={wireframes.items}
        defaultProject={scope.project || undefined}
      />
    </div>
  )
}

function groupByProject(rows: Row[]) {
  const m = new Map<string, { id: string; name: string; team: string; rows: Row[] }>()
  for (const r of rows) {
    const g = m.get(r.projectId) ?? { id: r.projectId, name: r.projectName, team: r.teamName, rows: [] }
    g.rows.push(r)
    m.set(r.projectId, g)
  }
  return [...m.values()]
}

/* ───────────────────────────── setup states ───────────────────────────── */

function SetupState({ status, action }: { status: PenpotStatus; action: React.ReactNode }) {
  const host = status.publicUrl ? status.publicUrl.replace(/^https?:\/\//, '') : ''
  const copy: Record<string, { title: string; description: string }> = {
    not_installed: {
      title: 'Penpot isn’t installed on this platform',
      description: 'Design Files brings your Penpot designs — pages, boards, reviews and handoff — into the Design phase. A platform admin enables the Penpot package in Platform → Marketplace; it then appears here.',
    },
    no_token: {
      title: 'Connect Penpot to the console',
      description: `Penpot is running${host ? ` at ${host}` : ''}, but the console has no access token for it yet. The Penpot package creates one: its penpot-console-token job signs in as the “Adhar Console” robot account, mints a token and stores it in the penpot-api-token Secret, and the console connects as soon as it appears. If this stays, a platform admin checks that job’s log in Platform → Kubernetes — it says what needs fixing — then syncs the Penpot application to run it again.`,
    },
    token_rejected: {
      title: 'Penpot refused the console’s token',
      description: `Penpot rejected the console’s access token${status.detail ? ` (${status.detail})` : ''}. It was revoked, Penpot’s secret key changed, or access tokens are turned off (the enable-access-tokens flag). Syncing the Penpot application runs its penpot-console-token job, which replaces a refused token.`,
    },
    login_failed: {
      title: 'The console couldn’t sign in to Penpot',
      description: `The console is set to sign in with an account (PENPOT_EMAIL and PENPOT_PASSWORD) and Penpot refused it${status.detail ? ` (${status.detail})` : ''}. Another account may already use that email with a different password. Set the matching password, or remove the two settings so the console uses the Penpot package’s access token.`,
    },
    registration_disabled: {
      title: 'Penpot doesn’t allow the console’s account to be created',
      description: 'The console is set to sign in with an account (PENPOT_EMAIL and PENPOT_PASSWORD) and creates it on first use, but registration is turned off in this Penpot. Create the account once in Penpot, or remove the two settings so the console uses the Penpot package’s access token.',
    },
    unreachable: {
      title: 'Penpot isn’t answering',
      description: `The console could not reach Penpot${status.detail ? `: ${status.detail}` : ''}. Check that its pods are running in Platform → Kubernetes.`,
    },
  }
  const c = copy[status.reason ?? 'unreachable'] ?? copy.unreachable
  return (
    <>
      <PageActions>{action}</PageActions>
      <EmptyState icon={<Icon name="pen" size={22} />} title={c.title} description={c.description} />
    </>
  )
}

/* ───────────────────────────── cards & rows ───────────────────────────── */

function Thumb({ f, className }: { f: PenpotFile; className?: string }) {
  const [failed, setFailed] = useState(false)
  const src = thumbnailUrl(f)
  return (
    <div className={cn('relative grid place-items-center overflow-hidden bg-surface-sunken', className)}>
      {src && !failed ? (
        <img src={src} alt="" loading="lazy" onError={() => setFailed(true)} className="h-full w-full object-cover" />
      ) : (
        <span className="grid size-10 place-items-center rounded-xl bg-surface-raised text-content-subtle shadow-xs" aria-hidden>
          <Icon name="pen" size={18} />
        </span>
      )}
    </div>
  )
}

function MetaChips({ f }: { f: Row }) {
  return (
    <>
      {f.meta?.handoff ? <span className="rounded-full bg-sky-50 px-2 py-0.5 text-[10.5px] font-medium text-sky-700 dark:bg-sky-500/10 dark:text-sky-300">Ready for dev</span> : null}
      {f.isShared ? <span className="rounded-full bg-violet-50 px-2 py-0.5 text-[10.5px] font-medium text-violet-700 dark:bg-violet-500/10 dark:text-violet-300">Library</span> : null}
      {f.meta?.component ? <span className="truncate rounded-full bg-surface-sunken px-2 py-0.5 text-[10.5px] text-content-muted">{f.meta.component.name}</span> : null}
    </>
  )
}

function FileCard({ f, onOpen }: { f: Row; onOpen(): void }) {
  return (
    <div className="card-hover group relative flex flex-col overflow-hidden rounded-xl border border-edge-default bg-surface-raised shadow-xs">
      <button type="button" onClick={onOpen} className="flex flex-1 flex-col text-left focus-visible:outline-none">
        <Thumb f={f} className="aspect-[16/10] w-full border-b border-edge-subtle" />
        <div className="flex flex-1 flex-col gap-1.5 p-3.5">
          <div className="flex items-start gap-2">
            <span className="min-w-0 flex-1 truncate text-[13.5px] font-semibold text-content">{f.name}</span>
            {f.meta?.review && f.meta.review.state !== 'draft' ? <ReviewBadge review={f.meta.review} /> : null}
          </div>
          <div className="text-[11.5px] text-content-subtle">{f.modifiedAt ? `Edited ${formatRelative(f.modifiedAt)}` : 'Not edited yet'}</div>
          <div className="mt-auto flex min-w-0 flex-wrap items-center gap-1 pt-1"><MetaChips f={f} /></div>
        </div>
      </button>
      {f.links.workspace ? (
        <a
          href={f.links.workspace}
          target="_blank"
          rel="noopener noreferrer"
          title="Open in Penpot"
          aria-label={`Open ${f.name} in Penpot`}
          className="absolute right-2 top-2 grid size-8 place-items-center rounded-lg border border-edge-default bg-surface-raised text-content-muted opacity-0 shadow-xs transition group-hover:opacity-100 focus-visible:opacity-100 hover:text-content"
        >
          <Icon name="external" />
        </a>
      ) : null}
    </div>
  )
}

function FileTable({ rows, onOpen }: { rows: Row[]; onOpen(id: string): void }) {
  const cols = 'grid-cols-[minmax(0,1fr)_12rem_8rem_8rem]'
  return (
    <div className="overflow-hidden rounded-xl border border-edge-default bg-surface-raised shadow-xs">
      <div className={cn('grid items-center gap-3 border-b border-edge-subtle bg-surface-sunken/60 px-4 py-2 text-[10.5px] font-semibold uppercase tracking-wider text-content-subtle max-md:hidden', cols)}>
        <span>Design file</span>
        <span>Penpot project</span>
        <span>Review</span>
        <span className="text-right">Edited</span>
      </div>
      <ul className="divide-y divide-edge-subtle">
        {rows.map((f) => (
          <li key={f.id}>
            <button type="button" onClick={() => onOpen(f.id)} className={cn('grid w-full items-center gap-3 px-4 py-2.5 text-left transition hover:bg-surface-sunken/60 max-md:grid-cols-[minmax(0,1fr)_auto]', cols)}>
              <span className="flex min-w-0 items-center gap-3">
                <Thumb f={f} className="h-9 w-14 shrink-0 rounded-md border border-edge-subtle" />
                <span className="min-w-0">
                  <span className="block truncate text-[13px] font-semibold text-content">{f.name}</span>
                  <span className="flex min-w-0 items-center gap-1"><MetaChips f={f} /></span>
                </span>
              </span>
              <span className="truncate text-[12px] text-content-muted max-md:hidden">{f.projectName}</span>
              <span className="max-md:hidden"><ReviewBadge review={f.meta?.review} /></span>
              <span className="text-right text-[11.5px] text-content-subtle">{f.modifiedAt ? formatRelative(f.modifiedAt) : '—'}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}

/* ───────────────────────────── details drawer ───────────────────────────── */

function FileDrawer({ row, wireframes, onClose }: { row: Row; wireframes: Listed<Wireframe>[]; onClose(): void }) {
  useOverlayDismiss(true, onClose)
  const width = useDrawerWidth('design.file', { base: 'max-w-2xl' })
  const toast = useToast()
  const me = useMe()
  const go = useGoDesign()
  const org = useGiteaOrg()
  const scope = useDesignScope()
  const detail = usePenpotFile(row.id)
  const { share } = usePenpotMutations()
  const put = useUpdate<DesignFileMeta>(KIND.designFile)
  const catalog = useCatalogApps()
  const repos = useDesignerRepos()
  const apps = useMemo<PickableApp[]>(
    () => scopedApps(catalog.data ?? [], scope.inScope, scope.projects).map((a) => ({ name: a.name, repo: appRepo(a, org), project: a.project })),
    [catalog.data, scope.inScope, scope.projects, org],
  )
  const [note, setNote] = useState(row.meta?.review?.note ?? '')
  const [busy, setBusy] = useState<string | null>(null)
  const [planeOpen, setPlaneOpen] = useState(false)
  const [wfPick, setWfPick] = useState('')

  const meta: DesignFileMeta = row.meta
    ? (({ _createdAt: _a, _updatedAt: _b, _updatedBy: _c, ...plain }) => plain as DesignFileMeta)(row.meta)
    : { id: row.id, name: row.name }
  const save = async (patch: Partial<DesignFileMeta>, label?: string) => {
    try {
      await put.mutateAsync({ ...meta, name: row.name, ...patch })
      if (label) toast.success(label)
    } catch (e) {
      toast.error('Could not save', { description: (e as Error).message })
    }
  }
  const setReview = async (state: ReviewState) => {
    setBusy(state)
    const who = me.data?.name || me.data?.email || null
    const now = new Date().toISOString()
    const review: DesignReview = state === 'in-review'
      ? { state, requestedBy: who, requestedAt: now, note: note.trim() || undefined }
      : state === 'draft'
      ? { state }
      : { ...(meta.review ?? { state }), state, decidedBy: who, decidedAt: now, note: note.trim() || undefined }
    await save({ review }, state === 'in-review' ? 'Review requested — it shows on the Design dashboard' : state === 'approved' ? 'Design approved' : state === 'changes-requested' ? 'Changes requested' : 'Moved back to draft')
    setBusy(null)
  }
  const present = () =>
    share.mutate(row.id, {
      onSuccess: (r) => {
        if (r.url) globalThis.open(r.url, '_blank', 'noopener')
        toast.success('View-only link created', { description: 'Anyone on the team can open it in Penpot’s viewer.' })
      },
      onError: (e) => toast.error('Could not create a view link', { description: e.message }),
    })

  const link = typeof location !== 'undefined' ? `${location.origin}${designHref('files', { file: row.id })}` : undefined
  const drafts = (meta.planeLinks ?? []).some((l) => l.source === `design-file:${row.id}`) ? [] : [designFileDraft({ id: row.id, name: row.name, component: meta.component }, link, row.links.workspace)]
  const project = scope.projects.find((p) => p.slug === meta.project)
  const linkedWf = wireframes.filter((w) => meta.wireframes?.includes(w.id))
  const repo = meta.component?.repo
  const giteaRepo = repo ? (repos.data ?? []).find((r) => r.full_name.toLowerCase() === repo.toLowerCase() || r.name.toLowerCase() === repo.split('/').pop()?.toLowerCase()) : undefined
  const state = meta.review?.state ?? 'draft'
  const pages = detail.data?.pages ?? []
  const boards = pages.reduce((n, p) => n + p.boards.length, 0)

  if (typeof document === 'undefined') return null
  return createPortal(
    <div className="fixed inset-0 z-[60] flex justify-end" role="dialog" aria-modal="true" aria-label={row.name}>
      <button type="button" aria-label="Close" className="absolute inset-0 bg-scrim/40 backdrop-blur-[2px]" onClick={onClose} />
      <aside className={cn('relative flex h-full w-full flex-col overflow-hidden border-l border-edge-default bg-surface-app shadow-xl', width.className)}>
        <header className="flex items-start gap-3 border-b border-edge-default bg-surface-raised px-5 py-4">
          <Thumb f={row} className="h-12 w-[4.75rem] shrink-0 rounded-lg border border-edge-subtle" />
          <div className="min-w-0 flex-1">
            <div className="text-[11px] text-content-subtle">{row.teamName} / {row.projectName}</div>
            <div className="flex items-center gap-2">
              <h2 className="truncate text-lg font-semibold text-content">{row.name}</h2>
              <ReviewBadge review={meta.review} />
            </div>
            <div className="text-[11px] text-content-subtle">
              {row.modifiedAt ? `Edited in Penpot ${formatRelative(row.modifiedAt)}` : 'Not edited yet'}
              {detail.data ? ` · ${pages.length} page${pages.length === 1 ? '' : 's'} · ${boards} board${boards === 1 ? '' : 's'}` : ''}
              {detail.data?.comments?.open ? ` · ${detail.data.comments.open} open comment${detail.data.comments.open === 1 ? '' : 's'}` : ''}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <DrawerWidenButton wide={width.wide} onToggle={width.toggle} />
            <button type="button" onClick={onClose} aria-label="Close" className="flex h-8 w-8 items-center justify-center rounded-md text-content-subtle hover:bg-surface-sunken hover:text-content">
              <IconX size={14} />
            </button>
          </div>
        </header>
        <div className="flex flex-wrap items-center gap-2 border-b border-edge-default bg-surface-raised px-5 py-2.5">
          <Button size="sm" variant="primary" leading={<Icon name="pen" />} disabled={!row.links.workspace} onClick={() => globalThis.open(row.links.workspace, '_blank', 'noopener')}>Open in Penpot</Button>
          <Button size="sm" leading={<Icon name="play" />} loading={share.isPending} onClick={present}>Present</Button>
          <Button
            size="sm"
            variant="ghost"
            leading={<Icon name="link" />}
            onClick={() => link && navigator.clipboard?.writeText(link).then(() => toast.success('Link copied'), () => toast.error('Clipboard unavailable'))}
          >
            Copy link
          </Button>
        </div>

        <div className="flex-1 space-y-6 overflow-y-auto px-5 py-5">
          <section className="space-y-2">
            <PanelLabel>Pages and boards</PanelLabel>
            {detail.isLoading ? (
              <p className="text-xs text-content-subtle">Reading the file…</p>
            ) : detail.error ? (
              <p className="text-xs text-rose-600 dark:text-rose-400">{(detail.error as Error).message}</p>
            ) : pages.length === 0 ? (
              <p className="text-xs text-content-muted">Penpot did not return this file’s pages. Open it in Penpot to see them.</p>
            ) : (
              <ul className="divide-y divide-edge-subtle overflow-hidden rounded-xl border border-edge-default bg-surface-raised">
                {pages.map((p) => (
                  <li key={p.id} className="px-3.5 py-2.5">
                    <div className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-content">{p.name}</span>
                      <span className="text-[11px] text-content-subtle">{p.boards.length} board{p.boards.length === 1 ? '' : 's'}</span>
                      {p.links.workspace ? (
                        <a href={p.links.workspace} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11.5px] font-medium text-brand-700 hover:bg-brand-50 dark:text-brand-300 dark:hover:bg-brand-500/10">
                          Open <Icon name="external" size={11} />
                        </a>
                      ) : null}
                    </div>
                    {p.boards.length ? (
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {p.boards.slice(0, 24).map((b) => (
                          <span key={b.id} className="inline-flex items-center gap-1 rounded-md bg-surface-sunken px-1.5 py-0.5 text-[11px] text-content-muted">
                            {b.name}
                            {b.width && b.height ? <span className="font-mono text-[10px] text-content-subtle">{Math.round(b.width)}×{Math.round(b.height)}</span> : null}
                          </span>
                        ))}
                        {p.boards.length > 24 ? <span className="text-[11px] text-content-subtle">+{p.boards.length - 24} more</span> : null}
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="space-y-2">
            <PanelLabel>Design review</PanelLabel>
            <Textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note for the reviewer, or the review outcome…" />
            <div className="flex flex-wrap gap-2">
              {state !== 'in-review' ? (
                <Button size="sm" variant="primary" loading={busy === 'in-review'} onClick={() => setReview('in-review')}>Request review</Button>
              ) : (
                <>
                  <Button size="sm" loading={busy === 'approved'} onClick={() => setReview('approved')}>Approve</Button>
                  <Button size="sm" loading={busy === 'changes-requested'} onClick={() => setReview('changes-requested')}>Request changes</Button>
                </>
              )}
              {state !== 'draft' ? <Button size="sm" variant="ghost" loading={busy === 'draft'} onClick={() => setReview('draft')}>Back to draft</Button> : null}
            </div>
            {meta.review && meta.review.state !== 'draft' ? (
              <p className="text-[11px] text-content-subtle">
                {REVIEW_META[meta.review.state].label}
                {meta.review.requestedAt ? ` · requested ${formatRelative(meta.review.requestedAt)}${meta.review.requestedBy ? ` by ${meta.review.requestedBy}` : ''}` : ''}
                {meta.review.decidedAt ? ` · decided ${formatRelative(meta.review.decidedAt)}${meta.review.decidedBy ? ` by ${meta.review.decidedBy}` : ''}` : ''}
              </p>
            ) : null}
          </section>

          <section className="space-y-2">
            <PanelLabel>Handoff to development</PanelLabel>
            {meta.handoff ? (
              <div className="flex flex-wrap items-center gap-2 rounded-xl border border-edge-default bg-surface-raised px-3.5 py-2.5 text-xs">
                <span className="rounded-full bg-sky-50 px-2 py-0.5 font-medium text-sky-700 dark:bg-sky-500/10 dark:text-sky-300">Ready for development</span>
                <span className="text-content-subtle">{formatRelative(meta.handoff.at)}{meta.handoff.by ? ` by ${meta.handoff.by}` : ''}</span>
                <Button size="xs" variant="ghost" className="ml-auto" onClick={() => void save({ handoff: undefined }, 'Handoff withdrawn')}>Withdraw</Button>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  disabled={state !== 'approved'}
                  title={state !== 'approved' ? 'Approve the design first' : undefined}
                  onClick={() => void save({ handoff: { at: new Date().toISOString(), by: me.data?.name || me.data?.email || null } }, 'Marked ready for development')}
                >
                  Mark ready for development
                </Button>
                <span className="text-[11px] text-content-subtle">{state === 'approved' ? 'Developers inspect boards, CSS and assets in Penpot’s Inspect tab.' : 'Available once the design is approved.'}</span>
              </div>
            )}
          </section>

          <section className="space-y-2">
            <PanelLabel>Application</PanelLabel>
            <ComponentSelect apps={apps} value={meta.component} onChange={(component) => void save({ component }, component ? `Linked to ${component.name}` : 'Application unlinked')} />
            <div className="flex flex-wrap items-center gap-2 text-xs">
              {repo ? <span className="font-mono text-content-muted">{repo}</span> : <span className="text-content-subtle">{meta.component ? 'This application declares no repository.' : 'Link the application this design is for.'}</span>}
              <Button
                size="sm"
                className="ml-auto"
                disabled={!giteaRepo}
                title={!repo ? 'Link an application with a repository first' : undefined}
                onClick={() => giteaRepo && go('builder', { repo: giteaRepo.full_name, branch: giteaRepo.default_branch })}
              >
                Build in Visual Designer
              </Button>
            </div>
          </section>

          <section className="space-y-2">
            <PanelLabel>Wireframes</PanelLabel>
            {linkedWf.length ? (
              <ul className="space-y-1">
                {linkedWf.map((w) => (
                  <li key={w.id} className="flex items-center gap-2 rounded-lg border border-edge-default bg-surface-raised px-3 py-1.5 text-xs">
                    <Icon name="frame" size={12} />
                    <button type="button" className="min-w-0 flex-1 truncate text-left font-medium text-content hover:underline" onClick={() => go('wireframes', { wireframe: w.id })}>
                      {w.flow} / {w.name}
                    </button>
                    <ReviewBadge review={w.review} />
                    <button type="button" aria-label={`Unlink ${w.name}`} className="rounded p-0.5 text-content-subtle hover:bg-surface-sunken hover:text-content" onClick={() => void save({ wireframes: meta.wireframes?.filter((x) => x !== w.id) }, 'Wireframe unlinked')}>
                      <IconX size={11} />
                    </button>
                  </li>
                ))}
              </ul>
            ) : <p className="text-xs text-content-muted">Link the wireframes this design realises; they show it, and it shows them.</p>}
            {wireframes.length ? (
              <Select
                aria-label="Link a wireframe"
                value={wfPick}
                onChange={(e) => {
                  const id = e.target.value
                  setWfPick('')
                  if (id) void save({ wireframes: [...new Set([...(meta.wireframes ?? []), id])] }, 'Wireframe linked')
                }}
                className="h-8 text-xs"
                options={[
                  { value: '', label: 'Link a wireframe…' },
                  ...wireframes.filter((w) => !meta.wireframes?.includes(w.id)).map((w) => ({ value: w.id, label: `${w.flow} / ${w.name}` })),
                ]}
              />
            ) : null}
          </section>

          <section className="space-y-2">
            <PanelLabel
              action={
                <Button leading={<Icon name="plus" size={12} />} size="xs" variant="ghost" disabled={!drafts.length} onClick={() => setPlaneOpen(true)} title={drafts.length ? undefined : 'Already tracked'}>
                  Create work item
                </Button>
              }
            >
              Plane
            </PanelLabel>
            {meta.planeLinks?.length ? (
              <PlaneLinksList compact links={meta.planeLinks} onUnlink={(l) => void save({ planeLinks: (meta.planeLinks ?? []).filter((x) => x.issueId !== l.issueId) }, 'Work item unlinked')} />
            ) : null}
            <LinkExisting
              scope={project ? { slug: project.slug, name: project.name } : undefined}
              onPick={(hit) =>
                void save({
                  planeLinks: mergeLinks(meta.planeLinks, [{
                    projectId: hit.project_id,
                    issueId: hit.id,
                    key: `${hit.project__identifier}-${hit.sequence_id}`,
                    name: hit.name,
                    source: `linked:${hit.id}`,
                    createdAt: new Date().toISOString(),
                  }]),
                }, `Linked ${hit.project__identifier}-${hit.sequence_id}`)}
            />
          </section>

          <section className="space-y-2">
            <PanelLabel>Project</PanelLabel>
            <ProjectTagSelect scope={scope} value={meta.project} onChange={(p) => void save({ project: p }, p ? `Moved to ${p}` : 'Now workspace-wide')} />
          </section>
        </div>
      </aside>
      <CreateWorkItemsModal
        open={planeOpen}
        onClose={() => setPlaneOpen(false)}
        title={`Work item for “${row.name}”`}
        drafts={drafts}
        scope={project ? { slug: project.slug, name: project.name } : undefined}
        backLink={link}
        onCreated={(added) => save({ planeLinks: mergeLinks(meta.planeLinks, added) })}
      />
    </div>,
    document.body,
  )
}

/* ───────────────────────────── create ───────────────────────────── */

function NewFileModal({ open, onClose, projects, wireframes, defaultProject }: {
  open: boolean
  onClose(): void
  projects: { id: string; name: string; teamId: string; teamName: string }[]
  wireframes: Listed<Wireframe>[]
  defaultProject?: string
}) {
  const toast = useToast()
  const scope = useDesignScope()
  const { createFile, createProject } = usePenpotMutations()
  const put = useUpdate<DesignFileMeta>(KIND.designFile)
  const [name, setName] = useState('')
  const [projectId, setProjectId] = useState('')
  const [newProject, setNewProject] = useState('')
  const [adharProject, setAdharProject] = useState<string | undefined>(defaultProject)
  const [wf, setWf] = useState('')
  const multiTeam = new Set(projects.map((p) => p.teamId)).size > 1
  const target = projectId || projects[0]?.id || ''
  const busy = createFile.isPending || createProject.isPending

  const submit = async () => {
    try {
      let pid = target
      if (target === '__new') {
        const team = projects[0]?.teamId
        if (!team || !newProject.trim()) return
        pid = (await createProject.mutateAsync({ teamId: team, name: newProject.trim() })).project.id
      }
      const { file } = await createFile.mutateAsync({ projectId: pid, name: name.trim() || 'Untitled design' })
      await put.mutateAsync({ id: file.id, name: file.name, project: adharProject, ...(scope.tag().team ? { team: scope.tag().team } : {}), wireframes: wf ? [wf] : undefined }).catch(() => undefined)
      toast.success('Design file created', {
        description: file.name,
        action: file.links.workspace ? { label: 'Open in Penpot', onClick: () => globalThis.open(file.links.workspace, '_blank', 'noopener') } : undefined,
      })
      setName('')
      setWf('')
      setNewProject('')
      onClose()
    } catch (e) {
      toast.error('Could not create the design file', { description: (e as Error).message })
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="New design file"
      description="Creates the file in Penpot, ready to design in. It shows here with its review and links."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={busy} disabled={target === '__new' && !newProject.trim()} onClick={() => void submit()}>Create in Penpot</Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="Name">
          <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Checkout — high fidelity" onKeyDown={(e) => e.key === 'Enter' && void submit()} />
        </Field>
        <Field label="Penpot project">
          <Select
            value={target}
            onChange={(e) => setProjectId(e.target.value)}
            options={[
              ...projects.map((p) => ({ value: p.id, label: multiTeam ? `${p.teamName} / ${p.name}` : p.name })),
              { value: '__new', label: 'New Penpot project…' },
            ]}
          />
        </Field>
        {target === '__new' ? (
          <Field label="Project name">
            <Input value={newProject} onChange={(e) => setNewProject(e.target.value)} placeholder="Payments" />
          </Field>
        ) : null}
        <Field label="Adhar project">
          <Select
            value={adharProject ?? ''}
            onChange={(e) => setAdharProject(e.target.value || undefined)}
            options={[{ value: '', label: 'Workspace (all projects)' }, ...scope.projects.map((p) => ({ value: p.slug, label: p.name || p.slug }))]}
          />
        </Field>
        {wireframes.length ? (
          <Field label="Wireframe" hint="Optional — the low-fidelity screen this design builds on.">
            <Select value={wf} onChange={(e) => setWf(e.target.value)} options={[{ value: '', label: 'None' }, ...wireframes.map((w) => ({ value: w.id, label: `${w.flow} / ${w.name}` }))]} />
          </Field>
        ) : null}
      </div>
    </Modal>
  )
}

export default DesignFiles
