import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTeamScope } from '@adhar/shell-ui'
import { type CatalogScope, catalogScope, type ProjectOwnership } from './catalog-ownership.ts'

/** Under `['catalog']`, so everything that refreshes the catalog refreshes whose services are whose. */
const OWNERS_KEY = ['catalog', 'project-owners'] as const

async function fetchOwners(): Promise<ProjectOwnership[]> {
  const res = await fetch('/api/workspace/projects', { credentials: 'same-origin', headers: { accept: 'application/json' } })
  const body = (await res.json().catch(() => null)) as { owners?: ProjectOwnership[]; detail?: string; error?: string } | null
  if (!res.ok) throw new Error(body?.detail ?? body?.error ?? `HTTP ${res.status}`)
  if (!Array.isArray(body?.owners)) throw new Error('The server did not say which team owns which project.')
  return body.owners
}

/**
 * The organisation (the session's) and team (the switcher's) the catalog is
 * narrowed to. Switching the organisation reloads the page; switching the team
 * re-renders from the same answer.
 */
export function useCatalogScope(): CatalogScope {
  const { team } = useTeamScope()
  const q = useQuery({ queryKey: OWNERS_KEY, queryFn: fetchOwners, staleTime: 30_000, refetchInterval: 60_000, retry: 1 })
  return useMemo(
    () => catalogScope(team, { data: q.data, isPending: q.isPending, error: q.error }),
    [team, q.data, q.isPending, q.error],
  )
}
