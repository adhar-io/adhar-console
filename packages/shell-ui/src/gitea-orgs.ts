import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { gitea } from '@adhar/api-clients'
import { useGiteaOrg } from './app-config.ts'

/**
 * The Gitea organisations the caller's repositories live in.
 *
 * `useGiteaOrg()` names ONE: the tenancy organisation. Since 2026-12-31 a
 * Project keeps its repositories in an organisation of its own (Project XR
 * `status.giteaOrganisation`), so every list that read only the tenancy
 * organisation missed them. These hooks add the projects' organisations, and
 * return repositories ADDRESSED relative to the tenancy organisation
 * (`cart` there, `shop/cart` elsewhere — see `gitea.repoAddress` in
 * api-clients), which the Gitea client resolves on every later call.
 */

const PROJECT_XRS = '/api/k8s/apis/platform.adhar.io/v1alpha1/namespaces/adhar-system/projects'

/** `/api/workspace/projects` → the Gitea organisations its projects name. Pure. */
export function giteaOrgsOfProjects(body: unknown): string[] {
  const b = (body ?? {}) as { items?: Array<{ giteaOrg?: unknown }>; owners?: Array<{ giteaOrganisation?: unknown }> }
  const out: string[] = []
  for (const o of b.owners ?? []) if (typeof o?.giteaOrganisation === 'string') out.push(o.giteaOrganisation)
  for (const p of b.items ?? []) if (typeof p?.giteaOrg === 'string') out.push(p.giteaOrg)
  return out
}

/** A Project XR list → the Gitea organisations of the projects of organisation `home`. Pure. */
export function giteaOrgsOfProjectXRs(body: unknown, home: string): string[] {
  const items = ((body ?? {}) as { items?: unknown[] }).items ?? []
  const out: string[] = []
  for (const raw of items) {
    const x = raw as { metadata?: { labels?: Record<string, string> }; spec?: { parameters?: { organisation?: unknown } }; status?: { giteaOrganisation?: unknown } }
    const p = x.spec?.parameters?.organisation
    const org = (typeof p === 'string' && p ? p : x.metadata?.labels?.['adhar.io/organisation']) || 'adhar'
    const g = x.status?.giteaOrganisation
    if (org.toLowerCase() === home.toLowerCase() && typeof g === 'string' && g) out.push(g)
  }
  return out
}

async function getJson(path: string): Promise<unknown> {
  const res = await fetch(path, { credentials: 'same-origin', headers: { accept: 'application/json' } })
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status })
  return res.json()
}

/**
 * The organisations to read, tenancy one first. Asked of the workspace's
 * project list (which the server scopes to the caller's organisation); where
 * that is unavailable (no database), of the Project XRs the caller may read.
 * Never fails: an unknown project list leaves the tenancy organisation alone.
 */
export async function fetchGiteaOrgs(home: string): Promise<string[]> {
  let others: string[] = []
  try {
    others = giteaOrgsOfProjects(await getJson('/api/workspace/projects'))
  } catch {
    try {
      others = giteaOrgsOfProjectXRs(await getJson(PROJECT_XRS), home)
    } catch {
      others = []
    }
  }
  return gitea.giteaOrgList(home, others)
}

export const giteaOrgsQueryKey = (home: string) => ['gitea', 'orgs', home] as const

export interface GiteaOrgs {
  /** The tenancy organisation — addresses are relative to it. */
  home: string
  /** Every organisation to read, `home` first. Just `[home]` until the projects are known. */
  orgs: string[]
  /** False while the projects' organisations are still being read. */
  settled: boolean
}

export function useGiteaOrgs(): GiteaOrgs {
  const home = useGiteaOrg()
  const q = useQuery({
    queryKey: giteaOrgsQueryKey(home),
    queryFn: () => fetchGiteaOrgs(home),
    staleTime: 60_000,
    retry: false,
  })
  const key = (q.data ?? [home.toLowerCase()]).join(',')
  const orgs = useMemo(() => key.split(','), [key])
  return { home, orgs, settled: !q.isLoading }
}

/** Query key of a list read across `orgs` — the same for every module, so they share one fetch. */
export const giteaReposAcrossKey = (orgs: readonly string[]) => ['gitea', 'repos-across', orgs.join(',')] as const

/**
 * Every repository the caller's organisation and its projects hold, addressed
 * relative to the tenancy organisation, with the organisations that could not
 * be listed. Waits for the projects, so the list is read once and whole.
 */
export function useGiteaReposAcross(client: Pick<gitea.GiteaClient, 'listRepos'>, opts: { enabled?: boolean; staleTime?: number } = {}) {
  const { home, orgs, settled } = useGiteaOrgs()
  return useQuery({
    queryKey: giteaReposAcrossKey(orgs),
    queryFn: () => gitea.listReposAcross((o) => client.listRepos(o), orgs, home),
    enabled: settled && (opts.enabled ?? true),
    staleTime: opts.staleTime ?? 60_000,
  })
}

/**
 * `useQuery` options for "every repository, as a plain list": spread them into
 * a module's own query so Develop, Design, Define and the catalog share one
 * cache entry (`['gitea', 'repos', home, orgs]`) whichever asks first. A
 * module-level `enabled` must be AND-ed with the one returned here.
 */
export function giteaRepoListQuery(client: Pick<gitea.GiteaClient, 'listRepos'>, o: GiteaOrgs) {
  return {
    queryKey: ['gitea', 'repos', o.home, o.orgs.join(',')] as const,
    queryFn: async (): Promise<gitea.Repo[]> => (await gitea.listReposAcross((org) => client.listRepos(org), o.orgs, o.home)).repos,
    enabled: o.settled,
  }
}
