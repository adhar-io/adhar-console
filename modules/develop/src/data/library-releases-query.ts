import { useQuery } from '@tanstack/react-query'
import { nexus } from '@adhar/api-clients'
import { type LibraryRelease, type LibrarySpec, libraryReleases } from './library-releases.ts'

const nexusClient = nexus.NexusClient.auto({ tool: 'nexus' })

/** Nexus answers 50 components a page; adhar-kit alone publishes ~40 modules per version. */
const MAX_PAGES = 10

/**
 * The versions a platform library has published to Nexus (library-releases.ts),
 * read through the console's Nexus proxy. Disabled for every other repository.
 */
export function useLibraryReleases(spec: LibrarySpec | undefined) {
  return useQuery<LibraryRelease[]>({
    queryKey: ['nexus', 'library-releases', spec?.repository ?? '', spec?.group ?? ''],
    enabled: Boolean(spec),
    queryFn: async () => {
      const s = spec!
      const items = []
      let token: string | undefined
      for (let page = 0; page < MAX_PAGES; page++) {
        const res = await nexusClient.search({ repository: s.repository, group: s.group, continuationToken: token })
        items.push(...res.items)
        token = res.continuationToken
        if (!token) break
      }
      return libraryReleases(s, items)
    },
    staleTime: 60_000,
    retry: 1,
  })
}
