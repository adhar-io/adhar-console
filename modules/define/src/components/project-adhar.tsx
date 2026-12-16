import { useQuery } from '@tanstack/react-query'
import { argocd, gitea } from '@adhar/api-clients'
import { Button, StatusBadge } from '@adhar/shell-ui'
import { formatRelative } from '@adhar/utils'
import { useProjectMeta } from '../data/planning-store.ts'
import { appRows, appsSummary, healthTone, repoRows } from '../data/project-adhar.ts'
import { AppLink } from './app-link.tsx'

/**
 * The Adhar side of a Plane project: what its linked Adhar project deploys
 * (Argo CD applications) and owns (Gitea repositories). Read-only; each row
 * links to the page that manages it. Without a link it says how to make one.
 */

const giteaClient = gitea.GiteaClient.auto({ tool: 'gitea' })
const argoClient = argocd.ArgoCDClient.auto({ tool: 'argocd' })

interface WsProject {
  slug: string
  name: string
  teams?: string[]
  argoProject?: string
  giteaOrg?: string
}

const H = 'mb-2 text-[11px] font-semibold uppercase tracking-[0.08em] text-content-subtle'

export function ProjectAdharPanel({ projectId, onLink }: { projectId: string; onLink(): void }) {
  const meta = useProjectMeta(projectId)
  const slug = meta.data?.adharProject ?? undefined
  const ws = useQuery({
    queryKey: ['workspace', 'projects', 'all'],
    queryFn: async () => {
      const res = await fetch('/api/workspace/projects', { credentials: 'same-origin', headers: { accept: 'application/json' } })
      if (!res.ok) throw new Error(String(res.status))
      return ((await res.json()) as { items?: WsProject[] }).items ?? []
    },
    enabled: !!slug,
    staleTime: 60_000,
    retry: false,
  })
  const linked = ws.data?.find((p) => p.slug === slug)
  const argoProject = linked?.argoProject
  const org = linked?.giteaOrg
  const apps = useQuery({ queryKey: ['define', 'adhar', 'apps', argoProject], queryFn: () => argoClient.listApplications(argoProject), enabled: !!argoProject, staleTime: 60_000, retry: false })
  const repos = useQuery({ queryKey: ['define', 'adhar', 'repos', org], queryFn: () => giteaClient.listRepos(org!), enabled: !!org, staleTime: 120_000, retry: false })

  if (meta.isLoading) return null
  if (!slug) {
    return (
      <section>
        <h3 className={H}>On the platform</h3>
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-edge-strong px-4 py-3">
          <p className="min-w-0 flex-1 text-[12px] text-content-muted">Link this project to an Adhar project to see what it deploys and the repositories it owns, next to its plan.</p>
          <Button size="sm" onClick={onLink}>Link an Adhar project</Button>
        </div>
      </section>
    )
  }
  const rows = argoProject && apps.data ? appRows(apps.data, argoProject) : []
  const repo = repos.data ? repoRows(repos.data) : { rows: [], more: 0 }
  return (
    <section className="space-y-4">
      <div>
        <h3 className={H}>On the platform · {linked?.name ?? slug}{linked?.teams?.length ? ` · ${linked.teams.join(', ')}` : ''}</h3>
        {ws.isError
          ? <p className="text-[12px] text-content-muted">The Adhar project list could not be read, so its applications and repositories are not shown.</p>
          : ws.data && !linked
          ? <p className="text-[12px] text-content-muted">The linked Adhar project “{slug}” no longer exists. <button type="button" className="underline hover:text-content" onClick={onLink}>Choose another</button>.</p>
          : null}
      </div>
      {linked
        ? (
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            <div>
              <div className="mb-2 flex items-baseline justify-between gap-2">
                <span className="text-[13px] font-semibold text-content">Applications</span>
                <span className="text-[11px] text-content-subtle">{apps.data ? appsSummary(rows) : ''}</span>
              </div>
              {!argoProject
                ? <p className="text-[12px] text-content-subtle">This Adhar project has no Argo CD project yet.</p>
                : apps.isLoading
                ? <p className="text-[12px] text-content-subtle">Loading applications…</p>
                : apps.isError
                ? <p className="text-[12px] text-content-muted">Argo CD could not be reached.</p>
                : rows.length
                ? (
                  <ul className="divide-y divide-edge-subtle rounded-xl border border-edge-default bg-surface-raised">
                    {rows.slice(0, 8).map((a) => (
                      <li key={a.name} className="flex items-center gap-2 px-3 py-2 text-[12px]">
                        <AppLink href={`/deliver?section=apps&app=${encodeURIComponent(a.name)}`} className="min-w-0 flex-1 truncate font-medium text-content hover:underline">{a.name}</AppLink>
                        {a.namespace ? <span className="shrink-0 font-mono text-[10.5px] text-content-subtle">{a.namespace}</span> : null}
                        {a.sync === 'OutOfSync' ? <StatusBadge kind="paused">out of sync</StatusBadge> : null}
                        <StatusBadge kind={healthTone(a.health)}>{a.health.toLowerCase()}</StatusBadge>
                      </li>
                    ))}
                    {rows.length > 8 ? <li className="px-3 py-2 text-[11px] text-content-subtle"><AppLink href="/deliver?section=apps" className="hover:underline">{rows.length - 8} more in Deliver</AppLink></li> : null}
                  </ul>
                )
                : <p className="text-[12px] text-content-subtle">Nothing is deployed from this project yet. <AppLink href="/deliver?section=apps" className="underline hover:text-content">Open Deliver</AppLink></p>}
            </div>
            <div>
              <div className="mb-2 flex items-baseline justify-between gap-2">
                <span className="text-[13px] font-semibold text-content">Repositories</span>
                <span className="text-[11px] text-content-subtle">{repos.data ? `${repo.rows.length + repo.more} in ${org}` : ''}</span>
              </div>
              {!org
                ? <p className="text-[12px] text-content-subtle">This Adhar project has no Git organisation yet.</p>
                : repos.isLoading
                ? <p className="text-[12px] text-content-subtle">Loading repositories…</p>
                : repos.isError
                ? <p className="text-[12px] text-content-muted">Gitea could not be reached.</p>
                : repo.rows.length
                ? (
                  <ul className="divide-y divide-edge-subtle rounded-xl border border-edge-default bg-surface-raised">
                    {repo.rows.map((r) => (
                      <li key={r.name} className="flex items-center gap-2 px-3 py-2 text-[12px]">
                        <AppLink href={`/develop?section=repos&repo=${encodeURIComponent(r.name)}`} className="min-w-0 flex-1 truncate font-medium text-content hover:underline">{r.name}</AppLink>
                        {r.language ? <span className="shrink-0 text-[10.5px] text-content-subtle">{r.language}</span> : null}
                        {r.openPrs ? <StatusBadge kind="info">{r.openPrs} open PR{r.openPrs === 1 ? '' : 's'}</StatusBadge> : null}
                        <span className="shrink-0 text-[10.5px] text-content-subtle">{formatRelative(r.updated)}</span>
                      </li>
                    ))}
                    {repo.more ? <li className="px-3 py-2 text-[11px] text-content-subtle"><AppLink href="/develop?section=repos" className="hover:underline">{repo.more} more in Develop</AppLink></li> : null}
                  </ul>
                )
                : <p className="text-[12px] text-content-subtle">No repositories yet. <AppLink href="/develop?section=repos" className="underline hover:text-content">Open Develop</AppLink></p>}
            </div>
          </div>
        )
        : null}
    </section>
  )
}
