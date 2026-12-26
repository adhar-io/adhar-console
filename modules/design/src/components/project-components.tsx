import { useMemo, useState } from 'react'
import { Button, EmptyState, type Facet, type FacetValues, FilterBar, PageActions, Skeleton } from '@adhar/shell-ui'
import { cn } from '@adhar/utils'
import type { DesignScope } from '../data/design-scope.ts'
import { useRepoComponentScans, type RepoScan } from '../data/repo-components-scan.ts'
import { useGiteaFileUrl } from '../data/gitea.ts'
import { useGoDesign } from '../data/nav.ts'
import { useScopeRepos } from './token-integrations.tsx'
import { IconArrowRight } from './ux-kit.tsx'
import { Icon } from './ui-bits.tsx'
import { CATALOG } from './catalog-registry.tsx'

/** Each shell-ui export → the catalog page that documents it (its first, primary entry). */
const CATALOG_BY_IMPORT = new Map<string, string>()
for (const c of CATALOG) for (const i of c.imports) if (!CATALOG_BY_IMPORT.has(i)) CATALOG_BY_IMPORT.set(i, c.id)

/**
 * The project's own UI components, discovered from the repositories its
 * catalog applications deploy (best effort, cached 15 minutes per repo):
 * exported PascalCase names from `components/**.tsx`, with a link to the
 * source and the Visual Designer.
 */
export function ProjectComponents({ scope, shellNames }: { scope: DesignScope; shellNames: string[] }) {
  const { repos, loading, error } = useScopeRepos(scope)
  const targets = useMemo(() => repos.filter((r) => r.inScope).map((r) => ({ fullName: r.fullName, branch: r.defaultBranch })), [repos])
  const scans = useRepoComponentScans(targets, shellNames)
  const fileUrl = useGiteaFileUrl()
  const go = useGoDesign()
  const [q, setQ] = useState('')
  const [values, setValues] = useState<FacetValues>({})

  const facets = useMemo<Facet[]>(() => [
    {
      id: 'repo',
      label: 'Repository',
      kind: 'multi',
      options: targets.map((t, i) => ({ value: t.fullName, label: t.fullName.split('/').pop() ?? t.fullName, count: scans[i]?.data?.components.length ?? 0 })),
    },
  ], [targets, scans])

  if (error) return <EmptyState compact title="Could not list repositories" description={error.message} />
  if (loading) return <div className="space-y-2">{[0, 1, 2].map((i) => <Skeleton key={i} height={56} className="block w-full" rounded="lg" />)}</div>
  if (!targets.length) {
    return (
      <EmptyState
        icon={<Icon name="component" size={22} />}
        title={scope.label === 'all projects' ? 'No application repositories yet' : `No application repositories in ${scope.label}`}
        description="Components are discovered from the Gitea repositories of the platform Applications in this scope. Deploy an application from the Service Catalog, or pick another project."
      />
    )
  }

  const needle = q.trim().toLowerCase()
  const picked = values.repo ?? []
  const total = scans.reduce((n, s) => n + (s.data?.components.length ?? 0), 0)
  const shown = targets.map((t, i) => ({ t, scan: scans[i] })).filter(({ t }) => !picked.length || picked.includes(t.fullName))
  return (
    <div className="space-y-4">
      <PageActions>
        <Button variant="secondary" leading={<Icon name="refresh" />} onClick={() => scans.forEach((s) => void s.refetch())}>Rescan</Button>
      </PageActions>
      <FilterBar
        search={{ value: q, onChange: setQ, placeholder: 'Find a component by name or path…' }}
        facets={targets.length > 1 ? facets : []}
        values={values}
        onValuesChange={setValues}
        summary={<span>{total} component{total === 1 ? '' : 's'} in {targets.length} repositor{targets.length === 1 ? 'y' : 'ies'}</span>}
      />
      {shown.map(({ t, scan }) => (
        <RepoBlock
          key={t.fullName}
          repo={t.fullName}
          branch={t.branch}
          scan={scan?.data}
          loading={!!scan?.isLoading}
          error={(scan?.error as Error | null) ?? null}
          needle={needle}
          fileUrl={fileUrl}
          onDesign={() => go('builder', { repo: t.fullName, branch: t.branch })}
          onShell={(name) => go('catalog', { component: name })}
        />
      ))}
    </div>
  )
}

function RepoBlock({
  repo,
  branch,
  scan,
  loading,
  error,
  needle,
  fileUrl,
  onDesign,
  onShell,
}: {
  repo: string
  branch: string
  scan?: RepoScan
  loading: boolean
  error: Error | null
  needle: string
  fileUrl: (repo: string, branch: string, path: string) => string | undefined
  onDesign(): void
  onShell(id: string): void
}) {
  const name = repo.split('/').pop() ?? repo
  const list = (scan?.components ?? []).filter((c) => !needle || `${c.name} ${c.path}`.toLowerCase().includes(needle))
  const shell = Object.entries(scan?.shellUsage ?? {}).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1])
  return (
    <section className="overflow-hidden rounded-xl border border-edge-default bg-surface-raised shadow-xs">
      <header className="flex flex-wrap items-center gap-3 border-b border-edge-subtle px-4 py-3">
        <span className="grid size-8 place-items-center rounded-lg bg-indigo-50 text-indigo-700 dark:bg-indigo-500/10 dark:text-indigo-300" aria-hidden>
          <Icon name="git" size={15} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate font-mono text-[13px] font-semibold text-content">{repo}</span>
            <span className="rounded bg-surface-sunken px-1.5 font-mono text-[10.5px] text-content-subtle">{branch}</span>
          </div>
          {scan ? (
            <div className="text-[11.5px] text-content-subtle">
              {scan.components.length} component{scan.components.length === 1 ? '' : 's'} from {scan.filesScanned} file{scan.filesScanned === 1 ? '' : 's'}
              {scan.truncated ? ` (first ${scan.filesScanned} of ${scan.filesFound} scanned)` : ''}
            </div>
          ) : null}
        </div>
        <Button size="sm" variant="secondary" onClick={onDesign} trailing={<IconArrowRight size={11} />}>Open in Visual Designer</Button>
      </header>
      {shell.length ? (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-edge-subtle bg-surface-sunken/40 px-4 py-2 text-[11.5px]">
          <span className="text-content-subtle">Uses Adhar UI:</span>
          {shell.slice(0, 12).map(([n, c]) => {
            const id = CATALOG_BY_IMPORT.get(n)
            return id ? (
              <button key={n} type="button" onClick={() => onShell(id)} className="rounded-md bg-surface-raised px-1.5 py-0.5 font-mono text-[11px] text-content-muted ring-1 ring-edge-default transition hover:text-content">
                {n} <span className="text-content-subtle">{c}</span>
              </button>
            ) : (
              <span key={n} className="rounded-md bg-surface-raised px-1.5 py-0.5 font-mono text-[11px] text-content-muted ring-1 ring-edge-default">{n} <span className="text-content-subtle">{c}</span></span>
            )
          })}
        </div>
      ) : null}
      {loading ? (
        <div className="px-4 py-3 text-xs text-content-muted">Scanning {name}…</div>
      ) : error ? (
        <div className="px-4 py-3 text-xs text-rose-600 dark:text-rose-400">Could not scan: {error.message}</div>
      ) : !scan?.components.length ? (
        <div className="px-4 py-3 text-xs text-content-muted">
          {scan?.filesFound ? 'No exported PascalCase components found.' : 'No files under a components/ folder.'}
        </div>
      ) : list.length === 0 ? (
        <div className="px-4 py-3 text-xs text-content-subtle">Nothing matches.</div>
      ) : (
        <ul className="grid grid-cols-1 gap-2 p-3 sm:grid-cols-2 xl:grid-cols-3">
          {list.map((c) => {
            const href = fileUrl(name, branch, c.path)
            return (
              <li key={`${c.path}:${c.name}`} className={cn('flex min-w-0 items-center gap-2.5 rounded-lg border border-edge-subtle px-3 py-2')}>
                <span className="grid size-7 shrink-0 place-items-center rounded-md bg-surface-sunken text-content-subtle" aria-hidden><Icon name="component" size={13} /></span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-mono text-[12px] font-semibold text-content">{c.name}</span>
                  <span className="block truncate font-mono text-[10.5px] text-content-subtle" title={c.path}>{c.path}</span>
                </span>
                {href ? (
                  <a href={href} target="_blank" rel="noreferrer" className="shrink-0 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-brand-700 hover:bg-brand-50 dark:text-brand-300 dark:hover:bg-brand-500/10">Source</a>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

/** shell-ui usage counted across project scans already in cache (no extra requests). */
export function useShellUsage(scope: DesignScope, shellNames: string[]): Map<string, number> | null {
  const { repos } = useScopeRepos(scope)
  const targets = useMemo(() => repos.filter((r) => r.inScope).map((r) => ({ fullName: r.fullName, branch: r.defaultBranch })), [repos])
  const scans = useRepoComponentScans(targets, shellNames, false)
  return useMemo(() => {
    const done = scans.filter((s) => s.data)
    if (!done.length) return null
    const out = new Map<string, number>()
    for (const s of done) for (const [k, v] of Object.entries(s.data!.shellUsage)) out.set(k, (out.get(k) ?? 0) + v)
    return out
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scans.map((s) => s.dataUpdatedAt).join(',')])
}
