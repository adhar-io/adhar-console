import { useMemo, useState, type ReactNode } from 'react'
import { Button, EmptyState, PageActions } from '@adhar/shell-ui'
import { cn, formatRelative } from '@adhar/utils'
import { KIND, type Listed, useCollection } from '../data/store.ts'
import { ErrorBlock, LoadingBlock } from '../components/async-states.tsx'
import type { Adr, ApiSpec, DesignFileMeta, Diagram, Journey, Persona, PlaneLink, ScopeTag, TokenPublishDoc, TokenSet, WhiteboardBoard, Wireframe } from '../data/types.ts'
import { type DesignParams, type DesignSection, useGoDesign } from '../data/nav.ts'
import { countTokens } from '../data/tokens-lib.ts'
import { TYPE_LABEL } from '../data/diagram-templates.ts'
import { useDesignScope } from '../data/design-scope.ts'
import { useEffectiveTokens } from '../data/token-scope.ts'
import { overrideCount } from '../data/token-publish.ts'
import { scopedApps, useCatalogApps } from '../data/designer-repos.ts'
import { activityByUser, appCoverage, type AppCoverage, coverageSummary } from '../data/coverage.ts'
import { usePlaneIssueIndex, usePlaneItemUrl } from '../data/plane.ts'
import { type IssueStatus, statusCounts } from '../data/plane-map.ts'
import { IssueStateChip, PrBadge, ReviewBadge } from '../components/integrations.tsx'
import { coverageHints, shortPersonaName } from '../data/ux-lib.ts'
import { IconArrowRight, IconInfo, IconPlus, IconWarning } from '../components/ux-kit.tsx'
import { Icon, type IconName, Menu } from '../components/ui-bits.tsx'
import { EmptyNote, Panel, PanelList } from '../components/panel.tsx'
import { TransferMenu } from '../components/import-dialogs.tsx'
import { useCollabIndex } from '../data/collab-store.ts'
import type { CollabType } from '../data/collab.ts'
import { BUNDLE_KINDS } from '../data/interchange.ts'
import type { SpecDocument } from '../data/spec-docs.ts'
import { flattenLibrary, usePenpotLibrary, usePenpotStatus } from '../data/penpot.ts'

type Kind = 'adr' | 'diagram' | 'board' | 'persona' | 'journey' | 'wireframe' | 'spec'

/** Where a Collaborate review lives: its dashboard row kind, section and URL parameter. */
const REVIEW_PLACE: Record<CollabType, { kind?: Kind; label: string; section: DesignSection; param?: keyof DesignParams }> = {
  adr: { kind: 'adr', label: 'ADR', section: 'adrs', param: 'adr' },
  diagram: { kind: 'diagram', label: 'Diagram', section: 'diagrams', param: 'diagram' },
  board: { kind: 'board', label: 'Whiteboard', section: 'whiteboard', param: 'board' },
  persona: { kind: 'persona', label: 'Persona', section: 'personas', param: 'persona' },
  journey: { kind: 'journey', label: 'Journey map', section: 'journeys', param: 'journey' },
  wireframe: { kind: 'wireframe', label: 'Wireframe', section: 'wireframes', param: 'wireframe' },
  'api-spec': { kind: 'spec', label: 'API spec', section: 'api-schemas', param: 'spec' },
  tokens: { label: 'Design tokens', section: 'tokens' },
  doc: { label: 'Spec document', section: 'specs', param: 'page' },
}

const KIND_META: Record<Kind, { label: string; section: DesignSection; param: keyof DesignParams; tone: string; dot: string }> = {
  adr: { label: 'ADR', section: 'adrs', param: 'adr', tone: 'bg-brand-500/10 text-brand-700 dark:bg-brand-500/15 dark:text-brand-200', dot: 'bg-brand-500' },
  diagram: { label: 'Diagram', section: 'diagrams', param: 'diagram', tone: 'bg-amber-50 text-amber-800 dark:bg-amber-500/15 dark:text-amber-200', dot: 'bg-amber-500' },
  board: { label: 'Whiteboard', section: 'whiteboard', param: 'board', tone: 'bg-sky-50 text-sky-700 dark:bg-sky-500/15 dark:text-sky-200', dot: 'bg-sky-500' },
  persona: { label: 'Persona', section: 'personas', param: 'persona', tone: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-200', dot: 'bg-emerald-500' },
  journey: { label: 'Journey', section: 'journeys', param: 'journey', tone: 'bg-violet-50 text-violet-700 dark:bg-violet-500/15 dark:text-violet-200', dot: 'bg-violet-500' },
  wireframe: { label: 'Wireframe', section: 'wireframes', param: 'wireframe', tone: 'bg-rose-50 text-rose-700 dark:bg-rose-500/15 dark:text-rose-200', dot: 'bg-rose-500' },
  spec: { label: 'API spec', section: 'api-schemas', param: 'spec', tone: 'bg-teal-50 text-teal-700 dark:bg-teal-500/15 dark:text-teal-200', dot: 'bg-teal-500' },
}

interface Row {
  key: string
  kind: Kind
  id: string
  title: string
  subtitle: string
  ts?: string
  by?: string | null
  hay: string
}

const ADR_STATUS: Array<{ status: Adr['status']; label: string; color: string }> = [
  { status: 'accepted', label: 'Accepted', color: 'var(--color-emerald-500)' },
  { status: 'proposed', label: 'Proposed', color: 'var(--color-brand-500)' },
  { status: 'superseded', label: 'Superseded', color: 'var(--color-slate-400)' },
  { status: 'deprecated', label: 'Deprecated', color: 'var(--color-amber-500)' },
  { status: 'rejected', label: 'Rejected', color: 'var(--color-rose-500)' },
]

/**
 * Design dashboard — the active project's (or team's) design work at a
 * glance: per-kind counts, design coverage of every catalog application in
 * scope, wireframes waiting for review, Plane work items created from design
 * artifacts with their live state, pull requests opened from design, who has
 * been editing, ADRs awaiting a decision, and coverage gaps worth closing.
 * Everything is read from the document store, the catalog, Plane and Gitea —
 * no invented metrics: an empty scope shows zeros and guidance, a failing
 * source says so.
 */
export function Dashboard() {
  const scope = useDesignScope()
  // Every collection narrowed to the active Org → Team → Project scope.
  const scoped = <T extends ScopeTag>(q: { items: Listed<T>[] }) => scope.pick(q.items)
  const adrsQ = useCollection<Adr & ScopeTag>(KIND.adr)
  const diagramsQ = useCollection<Diagram & ScopeTag>(KIND.diagram)
  const boardsQ = useCollection<WhiteboardBoard & ScopeTag>(KIND.board)
  const personasQ = useCollection<Persona>(KIND.persona)
  const journeysQ = useCollection<Journey>(KIND.journey)
  const wireframesQ = useCollection<Wireframe>(KIND.wireframe)
  const specsQ = useCollection<ApiSpec & ScopeTag>(KIND.apiSpec)
  const tokenDocs = useCollection<TokenSet & { id: string }>(KIND.tokenSet)
  const publishDocs = useCollection<TokenPublishDoc & { id: string }>(KIND.tokenPublish)
  const eff = useEffectiveTokens(scope.project || undefined)
  const catalog = useCatalogApps()
  const go = useGoDesign()
  const collab = useCollabIndex()
  const docsQ = useCollection<SpecDocument>(KIND.doc)
  const filesQ = useCollection<DesignFileMeta>(KIND.designFile)

  const [kindFilter, setKindFilter] = useState<Kind | null>(null)

  const all = [adrsQ, diagramsQ, boardsQ, personasQ, journeysQ, wireframesQ, specsQ]
  const anyError = all.find((x) => x.error)?.error ?? null
  const anyLoading = all.some((x) => x.isLoading)

  const adrs = scoped(adrsQ)
  const diagrams = scoped(diagramsQ)
  const boards = scoped(boardsQ)
  const personas = scoped(personasQ)
  const journeys = scoped(journeysQ)
  const wireframes = scoped(wireframesQ)
  const specs = scoped(specsQ)
  const designFiles = scoped(filesQ)
  // Penpot files are org-scoped, not project-tagged: count the whole library
  // when no project is picked, otherwise only files tagged to that project.
  const penpotStatus = usePenpotStatus()
  const penpotLib = usePenpotLibrary(!!penpotStatus.data?.authenticated && !scope.project)
  const fileCount = scope.project ? designFiles.length : Math.max(designFiles.length, flattenLibrary(penpotLib.data).length)
  const docs = scope.pick(docsQ.items as Listed<SpecDocument & ScopeTag>[])

  const rows = useMemo<Row[]>(() => {
    const out: Row[] = []
    const push = (kind: Kind, id: string, title: string, subtitle: string, ts: string | undefined, by: string | null | undefined, extra = '') =>
      out.push({ key: `${kind}:${id}`, kind, id, title: title || 'Untitled', subtitle, ts, by, hay: `${title} ${subtitle} ${extra}`.toLowerCase() })
    for (const a of adrs) push('adr', a.id, a.title, `ADR-${String(a.number).padStart(4, '0')} · ${a.status}`, a._updatedAt ?? a.updated_at, a._updatedBy, [...(a.tags ?? []), ...(a.authors ?? [])].join(' '))
    for (const d of diagrams) push('diagram', d.id, d.title, TYPE_LABEL[d.type] ?? d.type, d._updatedAt ?? d.updated_at, d._updatedBy, (d.tags ?? []).join(' '))
    for (const b of boards) push('board', b.id, b.name, `${b.notes?.length ?? 0} notes`, b._updatedAt ?? b.updated_at, b._updatedBy)
    for (const p of personas) push('persona', p.id, p.name, p.role, p._updatedAt, p._updatedBy, (p.tags ?? []).join(' '))
    for (const j of journeys) {
      const p = personas.find((x) => x.id === j.persona)
      push('journey', j.id, j.name, `${j.stages.length} stages${p ? ` · ${shortPersonaName(p.name)}` : ''}`, j._updatedAt, j._updatedBy, j.summary)
    }
    for (const w of wireframes) push('wireframe', w.id, w.name, w.flow, w._updatedAt, w._updatedBy, w.notes ?? '')
    for (const s of specs) push('spec', s.id, s.name, `v${s.version}`, s._updatedAt ?? s.updated_at, s._updatedBy, s.description)
    return out.sort((a, b) => (b.ts ?? '').localeCompare(a.ts ?? ''))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adrsQ.items, diagramsQ.items, boardsQ.items, personasQ.items, journeysQ.items, wireframesQ.items, specsQ.items, scope])

  const hints = useMemo(
    () => coverageHints({ personas, journeys, adrs, tokens: eff.workspaceStored || eff.overrideCount ? eff.effective : null }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [personasQ.items, journeysQ.items, adrsQ.items, eff.effective, scope],
  )

  // Platform links: catalog applications in scope and their design coverage.
  const apps = useMemo(() => scopedApps(catalog.data ?? [], scope.inScope, scope.projects), [catalog.data, scope.inScope, scope.projects])
  const tokenProjects = useMemo(
    () => new Set(tokenDocs.items.filter((d) => d.id.startsWith('project:') && overrideCount(d) > 0).map((d) => d.id.slice('project:'.length))),
    [tokenDocs.items],
  )
  const publishes = useMemo(() => publishDocs.items.flatMap((d) => (d.history ?? []).map((h) => ({ ...h, scopeId: d.id }))), [publishDocs.items])
  const coverage = useMemo(
    () => appCoverage({ apps, personas, journeys, wireframes, tokenProjects, publishes }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [apps, personasQ.items, journeysQ.items, wireframesQ.items, tokenProjects, publishes, scope],
  )
  const planeLinks = useMemo(
    () => [...personas, ...journeys, ...wireframes].flatMap((a) => (a.planeLinks ?? []).map((l) => ({ ...l, from: a }))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [personasQ.items, journeysQ.items, wireframesQ.items, scope],
  )
  const activity = useMemo(() => activityByUser(rows, new Date(Date.now() - 14 * 86_400_000)), [rows])

  if (anyError) return <ErrorBlock error={anyError} onRetry={() => all.forEach((x) => x.refetch())} />
  // Keep hook order stable: everything below is plain derivation.
  if (anyLoading) return <LoadingBlock label="Loading design workspace…" />

  const listed = rows.filter((r) => !kindFilter || r.kind === kindFilter).slice(0, kindFilter ? 50 : 12)

  const proposed = adrs
    .filter((a) => a.status === 'proposed')
    .sort((a, b) => (a._updatedAt ?? a.updated_at).localeCompare(b._updatedAt ?? b.updated_at))
  const notes = boards.reduce((n, b) => n + (b.notes?.length ?? 0), 0)
  const flows = new Set(wireframes.map((w) => w.flow)).size
  const stages = journeys.reduce((n, j) => n + j.stages.length, 0)
  // No stored set (workspace or project) means no tokens — the starter set is a template, not a count.
  const tokensSet = eff.workspaceStored || eff.overrideCount > 0
  const tokenCount = tokensSet ? countTokens(eff.effective) : 0
  const total = rows.length
  const inReview = wireframes.filter((w) => w.review?.state === 'in-review')
  const designPrs = [
    ...wireframes.flatMap((w) => (w.prs ?? []).map((pr) => ({ pr, label: w.name, open: () => go('wireframes', { wireframe: w.id }) }))),
    ...publishes
      .filter((p) => p.number && (scope.project ? p.scopeId === scope.project : true))
      .map((p) => ({ pr: { repo: p.repo, number: p.number!, url: p.url, createdAt: p.at, branch: p.branch }, label: `Tokens ${p.versionLabel ?? ''}`.trim(), open: () => go('tokens', { tab: 'code' }) })),
  ].sort((a, b) => b.pr.createdAt.localeCompare(a.pr.createdAt))

  const open = (r: Row) => go(KIND_META[r.kind].section, { [KIND_META[r.kind].param]: r.id })

  // Reviews requested from the Collaborate drawer, on any artefact type.
  const collabReviews = collab.items
    .filter((e) => e.state === 'in-review')
    .map((e) => {
      const place = REVIEW_PLACE[e.type]
      const title = e.type === 'doc'
        ? docsQ.items.find((d) => d.id === e.id)?.title
        : e.type === 'tokens' ? 'Design tokens' : rows.find((r) => r.kind === place.kind && r.id === e.id)?.title
      return { ...e, title, label: place.label, onOpen: () => go(place.section, place.param ? { [place.param]: e.id } : {}) }
    })
    // Its artefact was deleted, or is outside the scope in view.
    .filter((e): e is typeof e & { title: string } => !!e.title)
    .sort((a, b) => (b.requestedAt ?? '').localeCompare(a.requestedAt ?? ''))
  const filesInReview = designFiles.filter((f) => f.review?.state === 'in-review')
  const reviewCount = inReview.length + collabReviews.length + filesInReview.length

  const kindCount = (k: Kind) => rows.reduce((n, r) => n + (r.kind === k ? 1 : 0), 0)

  return (
    <div className="space-y-6">
      <PageActions>
        <TransferMenu kinds={[...BUNDLE_KINDS]} fileName="design-workspace" scope={scope.tag()} />
        <Menu
          size="md"
          variant="primary"
          label="New"
          icon={<IconPlus size={14} />}
          items={[
            { label: 'Architecture decision', icon: <Icon name="decision" />, onSelect: () => go('adrs', { new: '1' }) },
            { label: 'Diagram', icon: <Icon name="diagram" />, onSelect: () => go('diagrams', { new: '1' }) },
            { label: 'Whiteboard', icon: <Icon name="board" />, onSelect: () => go('whiteboard', { new: '1' }) },
            { label: 'API spec', icon: <Icon name="api" />, onSelect: () => go('api-schemas', { new: '1' }) },
            'separator',
            { label: 'Persona', icon: <Icon name="persona" />, onSelect: () => go('personas', { new: '1' }) },
            { label: 'Journey map', icon: <Icon name="journey" />, onSelect: () => go('journeys', { new: '1' }) },
            { label: 'Spec document', icon: <Icon name="layers" />, onSelect: () => go('specs', { new: '1' }) },
            'separator',
            { label: 'Wireframe', icon: <Icon name="frame" />, onSelect: () => go('wireframes', { new: '1' }) },
            { label: 'Design file (Penpot)', icon: <Icon name="pen" />, onSelect: () => go('files', { new: '1' }) },
          ]}
        />
      </PageActions>
      <DesignProcess
        go={go}
        stages={[
          { id: 'research', label: 'Research', section: 'personas', count: personas.length + journeys.length, detail: personas.length || journeys.length ? `${personas.length} persona${personas.length === 1 ? '' : 's'} · ${journeys.length} journey${journeys.length === 1 ? '' : 's'}` : 'Who you build for, and their journey', next: 'Add a persona' },
          { id: 'define', label: 'Define', section: 'specs', count: docs.length + adrs.length + specs.length, detail: docs.length + adrs.length + specs.length ? `${docs.length} spec${docs.length === 1 ? '' : 's'} · ${adrs.length} ADR${adrs.length === 1 ? '' : 's'} · ${specs.length} API${specs.length === 1 ? '' : 's'}` : 'Requirements, decisions and contracts', next: 'Write a spec' },
          { id: 'explore', label: 'Explore', section: 'wireframes', count: boards.length + diagrams.length + wireframes.length, detail: boards.length + diagrams.length + wireframes.length ? `${boards.length} board${boards.length === 1 ? '' : 's'} · ${diagrams.length} diagram${diagrams.length === 1 ? '' : 's'} · ${wireframes.length} wireframe${wireframes.length === 1 ? '' : 's'}` : 'Ideas, system diagrams and wireframes', next: 'Sketch a wireframe' },
          { id: 'design', label: 'Design', section: 'files', count: fileCount + (tokensSet ? 1 : 0), detail: fileCount || tokensSet ? `${fileCount} design file${fileCount === 1 ? '' : 's'} · ${tokensSet ? `${tokenCount} tokens` : 'no tokens'}` : 'High-fidelity screens and tokens', next: 'Create a design file' },
          {
            id: 'build',
            label: 'Build',
            section: 'builder',
            count: designPrs.length + designFiles.filter((f) => f.handoff).length,
            detail: (() => {
              const ready = designFiles.filter((f) => f.handoff).length + wireframes.filter((w) => w.review?.state === 'approved' && !w.prs?.length).length
              return ready || designPrs.length ? `${ready} ready to build · ${designPrs.length} pull request${designPrs.length === 1 ? '' : 's'}` : 'Approved designs become pull requests'
            })(),
            next: 'Open the Visual Designer',
          },
        ]}
      />
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        <Tile label="ADRs" icon="decision" value={adrs.length} hint={adrs.length ? `${adrs.filter((a) => a.status === 'accepted').length} accepted · ${proposed.length} proposed` : 'Record decisions'} tone={KIND_META.adr.tone} onClick={() => go('adrs')} />
        <Tile label="Diagrams" icon="diagram" value={diagrams.length} hint={diagrams.length ? `${new Set(diagrams.map((d) => d.type)).size} diagram type${new Set(diagrams.map((d) => d.type)).size === 1 ? '' : 's'}` : 'Draw the system'} tone={KIND_META.diagram.tone} onClick={() => go('diagrams')} />
        <Tile label="Whiteboards" icon="board" value={boards.length} hint={boards.length ? `${notes} sticky note${notes === 1 ? '' : 's'}` : 'Think out loud'} tone={KIND_META.board.tone} onClick={() => go('whiteboard')} />
        <Tile label="API specs" icon="api" value={specs.length} hint={specs.length ? 'OpenAPI documents' : 'Design an API'} tone={KIND_META.spec.tone} onClick={() => go('api-schemas')} />
        <Tile label="Personas" icon="persona" value={personas.length} hint={personas.length ? `${personas.filter((p) => journeys.some((j) => j.persona === p.id)).length} with a journey` : 'Who you build for'} tone={KIND_META.persona.tone} onClick={() => go('personas')} />
        <Tile label="Journey maps" icon="journey" value={journeys.length} hint={journeys.length ? `${stages} stage${stages === 1 ? '' : 's'} mapped` : 'Map the experience'} tone={KIND_META.journey.tone} onClick={() => go('journeys')} />
        <Tile label="Wireframes" icon="frame" value={wireframes.length} hint={wireframes.length ? `${flows} flow${flows === 1 ? '' : 's'}${inReview.length ? ` · ${inReview.length} in review` : ''}` : 'Sketch the screens'} tone={KIND_META.wireframe.tone} onClick={() => go('wireframes')} />
        <Tile label="Design files" icon="pen" value={fileCount} hint={fileCount ? `${designFiles.filter((f) => f.handoff).length} ready for dev${filesInReview.length ? ` · ${filesInReview.length} in review` : ''}` : 'Penpot designs'} tone="bg-sky-50 text-sky-700 dark:bg-sky-500/15 dark:text-sky-200" onClick={() => go('files')} />
        <Tile label="Specs" icon="layers" value={docs.length} hint={docs.length ? 'Requirements & designs' : 'Write the requirements'} tone="bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-200" onClick={() => go('specs')} />
        <Tile label="Design tokens" icon="palette" value={tokenCount} hint={!tokensSet ? 'Not set up yet' : scope.project ? (eff.overrideCount ? `${eff.overrideCount} project overrides` : 'Workspace set') : 'Workspace token set'} tone="bg-slate-100 text-slate-700 dark:bg-slate-500/15 dark:text-slate-200" onClick={() => go('tokens')} />
      </div>

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,1fr)_360px]">
        <div className="min-w-0 space-y-6">
          <AppCoverageTable rows={coverage} loading={catalog.isLoading} scopeLabel={scope.label} personas={personas} go={go} />
          <Panel
            title="Recently edited"
            count={kindFilter ? listed.length : total}
            icon={<Icon name="history" />}
            action={total ? (
              <>
                <FilterChip on={!kindFilter} onClick={() => setKindFilter(null)}>All</FilterChip>
                {(Object.keys(KIND_META) as Kind[]).filter((k) => kindCount(k)).map((k) => (
                  <FilterChip key={k} on={kindFilter === k} onClick={() => setKindFilter(kindFilter === k ? null : k)}>
                    <span className={cn('h-1.5 w-1.5 rounded-full', KIND_META[k].dot)} />
                    {KIND_META[k].label}
                    <span className="tabular-nums opacity-60">{kindCount(k)}</span>
                  </FilterChip>
                ))}
              </>
            ) : undefined}
          >
            {total === 0 ? (
              <EmptyState
                bare
                className="border-t border-edge-subtle"
                icon={<Icon name="layers" size={22} />}
                title="Your design workspace is empty"
                description="Start with who you're building for, then map their journey — or record the first architecture decision."
                action={
                  <div className="flex flex-wrap justify-center gap-2">
                    <Button size="sm" variant="primary" onClick={() => go('personas', { new: '1' })} leading={<IconPlus size={12} />}>New persona</Button>
                    <Button size="sm" onClick={() => go('adrs', { new: '1' })} leading={<Icon name="decision" />}>New ADR</Button>
                  </div>
                }
              />
            ) : listed.length === 0 ? (
              <EmptyNote icon={<Icon name="search" />} title="Nothing of this type yet" />
            ) : (
              <PanelList>
                {listed.map((r) => (
                  <li key={r.key}>
                    <button type="button" onClick={() => open(r)} className="group flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-surface-sunken">
                      <span className={cn('flex h-8 w-8 shrink-0 items-center justify-center rounded-lg', KIND_META[r.kind].tone)} title={KIND_META[r.kind].label}>
                        <Icon name={KIND_ICON[r.kind]} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium text-content">{r.title}</span>
                        <span className="block truncate text-[11px] text-content-subtle">{KIND_META[r.kind].label} · {r.subtitle}</span>
                      </span>
                      {r.by ? <Avatar name={r.by} /> : null}
                      <span className="w-20 shrink-0 text-right text-[11px] text-content-subtle" title={r.ts ? new Date(r.ts).toLocaleString() : undefined}>
                        {r.ts ? formatRelative(r.ts) : '—'}
                      </span>
                      <IconArrowRight size={12} className="shrink-0 text-content-subtle opacity-0 transition-opacity group-hover:opacity-100" />
                    </button>
                  </li>
                ))}
              </PanelList>
            )}
          </Panel>
        </div>

        <div className="space-y-4">
          <Panel title="Design reviews" count={reviewCount} icon={<Icon name="eye" />} action={wireframes.length ? { label: 'Wireframes', onClick: () => go('wireframes') } : undefined}>
            {reviewCount === 0 ? (
              <EmptyNote icon={<Icon name="eye" />} title={total ? 'Nothing waiting for review' : 'No reviews yet'}>
                Anything sent for review from its Collaborate panel shows up here.
              </EmptyNote>
            ) : (
              <PanelList>
                {inReview.slice(0, 6).map((w) => (
                  <li key={w.id}>
                    <button type="button" onClick={() => go('wireframes', { wireframe: w.id })} className="flex w-full items-center gap-3 px-4 py-2.5 text-left hover:bg-surface-sunken">
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm text-content">{w.name}</span>
                        <span className="block truncate text-[11px] text-content-subtle">
                          {w.review?.requestedBy ? `${w.review.requestedBy} · ` : ''}{w.review?.requestedAt ? formatRelative(w.review.requestedAt) : w.flow}
                        </span>
                      </span>
                      <ReviewBadge review={w.review} />
                    </button>
                  </li>
                ))}
                {filesInReview.slice(0, 6).map((f) => (
                  <li key={`pf.${f.id}`}>
                    <button type="button" onClick={() => go('files', { file: f.id })} className="flex w-full items-center gap-3 px-4 py-2.5 text-left hover:bg-surface-sunken">
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm text-content">{f.name}</span>
                        <span className="block truncate text-[11px] text-content-subtle">
                          Penpot design{f.review?.requestedBy ? ` · ${f.review.requestedBy}` : ''}{f.review?.requestedAt ? ` · ${formatRelative(f.review.requestedAt)}` : ''}
                        </span>
                      </span>
                      <ReviewBadge review={f.review} />
                    </button>
                  </li>
                ))}
                {collabReviews.slice(0, 8).map((e) => (
                  <li key={`${e.type}.${e.id}`}>
                    <button type="button" onClick={e.onOpen} className="flex w-full items-center gap-3 px-4 py-2.5 text-left hover:bg-surface-sunken">
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm text-content">{e.title}</span>
                        <span className="block truncate text-[11px] text-content-subtle">
                          {e.label}{e.requestedBy ? ` · ${e.requestedBy}` : ''}{e.requestedAt ? ` · ${formatRelative(e.requestedAt)}` : ''}{e.open ? ` · ${e.open} open comment${e.open === 1 ? '' : 's'}` : ''}
                        </span>
                      </span>
                      <ReviewBadge review={{ state: 'in-review' }} />
                    </button>
                  </li>
                ))}
              </PanelList>
            )}
          </Panel>

          <Panel title="Awaiting decision" count={proposed.length} icon={<Icon name="decision" />} action={adrs.length ? { label: 'All ADRs', onClick: () => go('adrs') } : undefined}>
            {proposed.length === 0 ? (
              <EmptyNote
                icon={<Icon name="decision" />}
                title={adrs.length ? 'Every decision is settled' : 'No decisions recorded'}
                action={adrs.length ? undefined : <Button size="sm" leading={<IconPlus size={12} />} onClick={() => go('adrs', { new: '1' })}>New ADR</Button>}
              >
                {adrs.length ? 'No proposed ADRs are waiting.' : 'Proposed ADRs show here while they wait for a decision.'}
              </EmptyNote>
            ) : (
              <PanelList>
                {proposed.slice(0, 6).map((a) => (
                  <li key={a.id}>
                    <button type="button" onClick={() => go('adrs', { adr: a.id })} className="flex w-full items-center gap-3 px-4 py-2.5 text-left hover:bg-surface-sunken">
                      <span className="font-mono text-[11px] text-content-subtle">ADR-{String(a.number).padStart(4, '0')}</span>
                      <span className="min-w-0 flex-1 truncate text-sm text-content">{a.title}</span>
                      <span className="shrink-0 text-[11px] text-content-subtle">{formatRelative(a._updatedAt ?? a.updated_at)}</span>
                    </button>
                  </li>
                ))}
              </PanelList>
            )}
            {adrs.length ? <DecisionBar adrs={adrs} /> : null}
          </Panel>

          <WorkItemsPanel links={planeLinks} go={go} />

          <Panel title="Pull requests from design" count={designPrs.length} icon={<Icon name="git" />}>
            {designPrs.length === 0 ? (
              <EmptyNote icon={<Icon name="git" />} title="No pull requests yet">
                PRs opened from wireframes (Implement in repo) and token publishes show here with their live state.
              </EmptyNote>
            ) : (
              <PanelList>
                {designPrs.slice(0, 6).map((d) => (
                  <li key={`${d.pr.repo}#${d.pr.number}`} className="flex items-center gap-2 px-4 py-2.5 text-xs">
                    <button type="button" onClick={d.open} className="min-w-0 flex-1 truncate text-left text-content hover:underline">{d.label}</button>
                    <PrBadge pr={d.pr} />
                  </li>
                ))}
              </PanelList>
            )}
          </Panel>

          <Panel title="Recent activity" count={activity.length} icon={<Icon name="history" />}>
            {activity.length === 0 ? (
              <EmptyNote icon={<Icon name="history" />} title="Quiet fortnight">
                No edits in the last 14 days{scope.inScope ? ` in ${scope.label}` : ''}.
              </EmptyNote>
            ) : (
              <PanelList>
                {activity.slice(0, 6).map((a) => (
                  <li key={a.user} className="flex items-center gap-2.5 px-4 py-2.5 text-xs" title="Last editor of each artifact, last 14 days">
                    <Avatar name={a.user} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium text-content">{a.user}</span>
                      <span className="block truncate text-[11px] text-content-subtle">{a.count} artifact{a.count === 1 ? '' : 's'} · last “{a.lastTitle}” {formatRelative(a.last)}</span>
                    </span>
                  </li>
                ))}
              </PanelList>
            )}
          </Panel>

          <Panel title="Gaps worth closing" count={hints.length} icon={<IconWarning size={14} />}>
            {hints.length === 0 ? (
              <EmptyNote icon={<IconInfo size={14} />} title={personas.length || journeys.length ? 'No gaps found' : 'Nothing to check yet'}>
                {personas.length || journeys.length
                  ? 'Every journey has a persona, every persona a journey, and body text passes WCAG AA.'
                  : 'Coverage checks appear once you add personas and journey maps.'}
              </EmptyNote>
            ) : (
              <PanelList>
                {hints.slice(0, 8).map((h) => (
                  <li key={h.id}>
                    <button type="button" onClick={() => go(h.section, h.params)} className="flex w-full items-start gap-2.5 px-4 py-2.5 text-left hover:bg-surface-sunken">
                      <span className={cn('mt-0.5 shrink-0', h.tone === 'warning' ? 'text-amber-600 dark:text-amber-400' : 'text-sky-600 dark:text-sky-400')}>
                        {h.tone === 'warning' ? <IconWarning size={13} /> : <IconInfo size={13} />}
                      </span>
                      <span className="min-w-0">
                        <span className="block text-xs font-medium text-content">{h.title}</span>
                        <span className="block truncate text-[11px] text-content-muted">{h.detail}</span>
                      </span>
                    </button>
                  </li>
                ))}
                {hints.length > 8 ? <li className="px-4 py-2 text-[11px] text-content-subtle">+{hints.length - 8} more</li> : null}
              </PanelList>
            )}
          </Panel>
        </div>
      </div>
    </div>
  )
}

const KIND_ICON: Record<Kind, IconName> = {
  adr: 'decision',
  diagram: 'diagram',
  board: 'board',
  persona: 'persona',
  journey: 'journey',
  wireframe: 'frame',
  spec: 'api',
}

interface Stage {
  id: string
  label: string
  section: DesignSection
  count: number
  detail: string
  next: string
}

/**
 * The design process as one strip: Research → Define → Explore → Design →
 * Build, each with what exists in this scope. The first empty stage is where
 * to go next — so the phase reads as a path, not a pile of tools.
 */
function DesignProcess({ stages, go }: { stages: Stage[]; go(section: DesignSection, params?: DesignParams): void }) {
  const nextIdx = stages.findIndex((s) => s.count === 0)
  return (
    <ol className="grid grid-cols-1 overflow-hidden rounded-xl border border-edge-default bg-surface-raised shadow-xs sm:grid-cols-5" aria-label="Design process">
      {stages.map((s, i) => {
        const done = s.count > 0
        const isNext = i === nextIdx
        return (
          <li key={s.id} className={cn('relative min-w-0 border-edge-subtle max-sm:border-b sm:border-r last:border-0')}>
            <button type="button" onClick={() => go(s.section)} className="group flex h-full w-full items-start gap-3 px-4 py-3.5 text-left transition-colors hover:bg-surface-sunken/50">
              <span
                className={cn(
                  'grid size-7 shrink-0 place-items-center rounded-full text-[12px] font-semibold',
                  done ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300' : isNext ? 'bg-brand-600 text-white' : 'bg-surface-sunken text-content-subtle',
                )}
                aria-hidden
              >
                {done ? '✓' : i + 1}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5 text-[13px] font-semibold text-content">
                  {s.label}
                  {isNext ? <span className="rounded-full bg-brand-500/10 px-1.5 py-px text-[10px] font-medium text-brand-700 dark:bg-brand-500/15 dark:text-brand-200">Next</span> : null}
                </span>
                <span className="mt-0.5 block text-[11.5px] leading-snug text-content-muted">{s.detail}</span>
                {isNext ? <span className="mt-1 inline-flex items-center gap-1 text-[11.5px] font-medium text-brand-700 dark:text-brand-300">{s.next} <IconArrowRight size={10} /></span> : null}
              </span>
            </button>
          </li>
        )
      })}
    </ol>
  )
}

function Avatar({ name }: { name: string }) {
  return (
    <span title={name} className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-surface-sunken text-[10px] font-semibold uppercase text-content-muted">
      {name.slice(0, 2)}
    </span>
  )
}

function Tile({ label, icon, value, hint, tone, onClick }: { label: string; icon: IconName; value: number; hint: string; tone: string; onClick(): void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="card-hover group flex items-start gap-3 rounded-xl border border-edge-default bg-surface-raised p-4 text-left shadow-xs"
    >
      <span className={cn('flex h-9 w-9 shrink-0 items-center justify-center rounded-lg', tone)}>
        <Icon name={icon} size={16} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2 text-xs font-medium text-content-muted">
          {label}
          <IconArrowRight size={11} className="ml-auto text-content-subtle opacity-0 transition-opacity group-hover:opacity-100" />
        </span>
        <span className="mt-0.5 block text-2xl font-semibold tabular-nums tracking-tight text-content">{value}</span>
        <span className="mt-0.5 block truncate text-[11px] text-content-subtle">{hint}</span>
      </span>
    </button>
  )
}

function FilterChip({ on, onClick, children }: { on: boolean; onClick(): void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={on}
      className={cn(
        'inline-flex h-6 items-center gap-1 rounded-full px-2 text-[11px] font-medium transition-colors',
        on ? 'bg-brand-500/10 text-brand-700 dark:bg-brand-500/15 dark:text-brand-200' : 'text-content-muted hover:bg-surface-sunken hover:text-content',
      )}
    >
      {children}
    </button>
  )
}

function DecisionBar({ adrs }: { adrs: Listed<Adr>[] }) {
  const [hover, setHover] = useState<string | null>(null)
  const total = adrs.length
  const buckets = ADR_STATUS.map((b) => ({ ...b, n: adrs.filter((a) => a.status === b.status).length }))
  return (
    <div className="border-t border-edge-subtle px-4 py-3.5">
      <div className="mb-2 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-content-subtle">Decision status</div>
      <div className="flex h-2 w-full gap-0.5 overflow-hidden rounded-full bg-surface-sunken" role="img" aria-label="ADRs by status">
        {buckets.map((b) =>
          b.n ? (
            <div
              key={b.status}
              title={`${b.label}: ${b.n}`}
              onMouseEnter={() => setHover(b.status)}
              onMouseLeave={() => setHover(null)}
              className={cn('h-full transition-opacity first:rounded-l-full last:rounded-r-full', hover && hover !== b.status && 'opacity-40')}
              style={{ width: `${(b.n / total) * 100}%`, background: b.color }}
            />
          ) : null
        )}
      </div>
      <ul className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1">
        {buckets.map((b) => (
          <li
            key={b.status}
            onMouseEnter={() => setHover(b.status)}
            onMouseLeave={() => setHover(null)}
            className={cn('flex items-center gap-1.5 text-[11px] text-content-muted', hover === b.status && 'text-content', !b.n && 'opacity-60')}
          >
            <span className="h-1.5 w-1.5 rounded-full" style={{ background: b.color }} />
            {b.label}
            <span className="ml-auto tabular-nums text-content">{b.n}</span>
            <span className="w-8 text-right tabular-nums text-content-subtle">{Math.round((b.n / total) * 100)}%</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

/* ───────────────────────────── coverage by application ───────────────────────────── */

const COVER_COLS: Array<{ key: 'personas' | 'journeys' | 'wireframes' | 'designs' | 'tokens'; label: string; hint: string }> = [
  { key: 'personas', label: 'Personas', hint: 'Personas whose journeys this application serves' },
  { key: 'journeys', label: 'Journeys', hint: 'Journey maps with a stage served by this application' },
  { key: 'wireframes', label: 'Wireframes', hint: 'Wireframes linked to this application' },
  { key: 'designs', label: 'Designs', hint: 'Visual Designer pull requests on its repository' },
  { key: 'tokens', label: 'Tokens', hint: 'Token set: published to its repo, a project set, or the workspace set' },
]

function AppCoverageTable({
  rows,
  loading,
  scopeLabel,
  personas,
  go,
}: {
  rows: AppCoverage[]
  loading: boolean
  scopeLabel: string
  personas: Persona[]
  go: ReturnType<typeof useGoDesign>
}) {
  const sum = coverageSummary(rows)
  const cell = (r: AppCoverage, key: (typeof COVER_COLS)[number]['key']) => {
    switch (key) {
      case 'personas': {
        const names = r.personas.map((id) => personas.find((p) => p.id === id)?.name ?? id)
        return r.personas.length
          ? <button type="button" title={names.join(', ')} onClick={() => go('personas', { persona: r.personas[0] })} className="tabular-nums text-content hover:underline">{r.personas.length}</button>
          : <Gap />
      }
      case 'journeys':
        return r.journeys.length ? <button type="button" onClick={() => go('journeys', { journey: r.journeys[0] })} className="tabular-nums text-content hover:underline">{r.journeys.length}</button> : <Gap />
      case 'wireframes':
        return r.wireframes.length ? <button type="button" onClick={() => go('wireframes', { wireframe: r.wireframes[0] })} className="tabular-nums text-content hover:underline">{r.wireframes.length}</button> : <Gap />
      case 'designs':
        return r.designPrs ? <span className="tabular-nums text-content">{r.designPrs}</span> : <Gap />
      case 'tokens':
        return r.tokens === 'published'
          ? <span className="text-emerald-700 dark:text-emerald-300">Published</span>
          : r.tokens === 'project'
          ? <span className="text-content">Project</span>
          : <span className="text-content-subtle">Workspace</span>
    }
  }
  return (
    <Panel title="Design coverage by application" count={rows.length} icon={<Icon name="layers" />}>
      {loading ? (
        <div className="space-y-2 border-t border-edge-subtle p-4">
          {[0, 1, 2].map((i) => <div key={i} className="h-6 animate-pulse rounded bg-surface-sunken" />)}
        </div>
      ) : rows.length === 0 ? (
        <EmptyNote icon={<Icon name="component" />} title={scopeLabel === 'all projects' ? 'No catalog applications yet' : `No catalog applications in ${scopeLabel}`}>
          Applications deployed from the Service Catalog appear here with the personas, journeys, wireframes, designs and tokens linked to them.
        </EmptyNote>
      ) : (
        <div className="overflow-x-auto border-t border-edge-subtle">
          <table className="w-full min-w-[560px] text-sm">
            <thead>
              <tr className="border-b border-edge-subtle bg-surface-sunken/50 text-left text-[11px] font-semibold uppercase tracking-wide text-content-subtle">
                <th className="px-4 py-2">Application</th>
                {COVER_COLS.map((c) => (
                  <th key={c.key} className="px-3 py-2 text-right" title={c.hint}>{c.label}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-edge-subtle">
              {rows.slice(0, 12).map((r) => (
                <tr key={`${r.app.project ?? ''}:${r.app.name}`} className="hover:bg-surface-sunken/50">
                  <td className="px-4 py-2">
                    <div className="flex items-center gap-2">
                      <CoverageDots score={r.score} />
                      <span className="truncate font-medium text-content">{r.app.name}</span>
                    </div>
                    <div className="truncate pl-[3.25rem] font-mono text-[10px] text-content-subtle">{r.app.project ?? '—'}{r.repo ? ` · ${r.repo}` : ''}</div>
                  </td>
                  {COVER_COLS.map((c) => <td key={c.key} className="px-3 py-2 text-right text-xs">{cell(r, c.key)}</td>)}
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t border-edge-default text-[11px] text-content-muted">
                <td className="px-4 py-2">Covered</td>
                {[sum.withPersonas, sum.withJourneys, sum.withWireframes, sum.withDesigns, sum.withTokens].map((n, i) => (
                  <td key={i} className="px-3 py-2 text-right tabular-nums">{n}/{sum.apps}</td>
                ))}
              </tr>
            </tfoot>
          </table>
          {rows.length > 12 ? <div className="border-t border-edge-subtle px-4 py-1.5 text-[11px] text-content-subtle">Least covered first · {rows.length - 12} more</div> : null}
        </div>
      )}
    </Panel>
  )
}

function Gap() {
  return <span className="text-content-subtle" aria-label="none">—</span>
}

/** Five small dots — dimensions covered, out of five. */
function CoverageDots({ score }: { score: number }) {
  return (
    <span className="flex shrink-0 gap-0.5" title={`${score} of 5 covered`} aria-label={`${score} of 5 covered`}>
      {[0, 1, 2, 3, 4].map((i) => <span key={i} className={cn('h-1.5 w-1.5 rounded-full', i < score ? 'bg-brand-500' : 'bg-surface-sunken ring-1 ring-inset ring-edge-default')} />)}
    </span>
  )
}

/* ───────────────────────────── Plane work items ───────────────────────────── */

const STATUS_BAR: Array<{ key: IssueStatus; label: string; color: string }> = [
  { key: 'done', label: 'Done', color: 'var(--color-emerald-500)' },
  { key: 'in-progress', label: 'In progress', color: 'var(--color-amber-500)' },
  { key: 'todo', label: 'To do', color: 'var(--color-sky-500)' },
  { key: 'backlog', label: 'Backlog', color: 'var(--color-slate-400)' },
  { key: 'cancelled', label: 'Cancelled', color: 'var(--color-rose-400)' },
]

function WorkItemsPanel({
  links,
  go,
}: {
  links: Array<PlaneLink & { from: { id: string; name: string } & Partial<Persona & Journey & Wireframe> }>
  go: ReturnType<typeof useGoDesign>
}) {
  const items = useMemo(() => links.filter((l) => !l.parent), [links])
  const { index, loading, error } = usePlaneIssueIndex(items)
  const url = usePlaneItemUrl()
  const [hover, setHover] = useState<IssueStatus | null>(null)
  const known = items.map((l) => index.get(l.issueId)).filter(Boolean)
  const counts = statusCounts(known.map((i) => i!.status))
  const total = known.length
  const openFrom = (f: { id: string } & Partial<Persona & Journey & Wireframe>) => {
    if ('stages' in f && f.stages) go('journeys', { journey: f.id })
    else if ('flow' in f && f.flow) go('wireframes', { wireframe: f.id })
    else go('personas', { persona: f.id })
  }
  const recent = [...items].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 6)
  return (
    <Panel title="Work items from design" count={items.length} icon={<Icon name="check" />}>
      {items.length === 0 ? (
        <EmptyNote icon={<Icon name="check" />} title="No work items from design">
          Create Plane work items from journey pain points, persona jobs or wireframes — they show here with their live state.
        </EmptyNote>
      ) : (
        <>
          <div className="space-y-2 border-t border-edge-subtle px-4 py-3">
            {error ? (
              <p className="text-[11px] text-amber-700 dark:text-amber-300">Plane state unavailable: {error.message}</p>
            ) : loading ? (
              <div className="h-2 w-full animate-pulse rounded-full bg-surface-sunken" role="status" aria-busy="true" aria-label="Reading state from Plane" />
            ) : total ? (
              <>
                <div className="flex h-2 w-full gap-0.5 overflow-hidden rounded-full bg-surface-sunken" role="img" aria-label="Work items by state">
                  {STATUS_BAR.map((b) => counts[b.key] ? (
                    <div
                      key={b.key}
                      title={`${b.label}: ${counts[b.key]}`}
                      onMouseEnter={() => setHover(b.key)}
                      onMouseLeave={() => setHover(null)}
                      className={cn('h-full transition-opacity', hover && hover !== b.key && 'opacity-40')}
                      style={{ width: `${(counts[b.key] / total) * 100}%`, background: b.color }}
                    />
                  ) : null)}
                </div>
                <ul className="grid grid-cols-2 gap-x-4 gap-y-0.5">
                  {STATUS_BAR.filter((b) => counts[b.key]).map((b) => (
                    <li key={b.key} onMouseEnter={() => setHover(b.key)} onMouseLeave={() => setHover(null)} className={cn('flex items-center gap-1.5 text-[11px] text-content-muted', hover === b.key && 'text-content')}>
                      <span className="h-1.5 w-1.5 rounded-full" style={{ background: b.color }} />
                      {b.label}
                      <span className="ml-auto tabular-nums text-content">{counts[b.key]}</span>
                    </li>
                  ))}
                </ul>
                {items.length > total ? <p className="text-[11px] text-content-subtle">{items.length - total} not found in Plane.</p> : null}
              </>
            ) : null}
          </div>
          <PanelList>
            {recent.map((l) => {
              const info = index.get(l.issueId)
              const href = url(l)
              return (
                <li key={`${l.projectId}:${l.issueId}`} className="flex items-center gap-2 px-4 py-2 text-xs">
                  <span className="w-14 shrink-0 font-mono text-[10px] text-content-subtle">{info?.key ?? l.key ?? '—'}</span>
                  <span className="min-w-0 flex-1">
                    {href ? <a href={href} target="_blank" rel="noreferrer" className="block truncate text-content hover:underline">{info?.name ?? l.name}</a> : <span className="block truncate text-content">{info?.name ?? l.name}</span>}
                    <button type="button" onClick={() => openFrom(l.from)} className="block truncate text-[10px] text-content-subtle hover:underline">from {l.from.name}</button>
                  </span>
                  <IssueStateChip info={info} missing={!loading && !error && !info} />
                </li>
              )
            })}
          </PanelList>
        </>
      )}
    </Panel>
  )
}
