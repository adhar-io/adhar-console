import { useQuery } from '@tanstack/react-query'
import type { AdharProjects } from './project-adhar.ts'

/**
 * The organisation's platform projects, with who owns each (`owners`). Kept
 * apart from `plane.ts` because the Plane project list is narrowed by it.
 */
export function useAdharProjects(enabled = true) {
  return useQuery({
    queryKey: ['workspace', 'projects', 'owned'],
    queryFn: async (): Promise<AdharProjects> => {
      const res = await fetch('/api/workspace/projects', { credentials: 'same-origin', headers: { accept: 'application/json' } })
      if (!res.ok) throw new Error(`Workspace projects unavailable (${res.status})`)
      const body = (await res.json()) as Partial<AdharProjects>
      return { items: body.items ?? [], owners: body.owners ?? [] }
    },
    enabled,
    staleTime: 60_000,
    retry: false,
  })
}
