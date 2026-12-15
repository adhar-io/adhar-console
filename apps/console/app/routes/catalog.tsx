import { createFileRoute } from '@tanstack/react-router'
import { z } from 'zod'
import { AppShell } from '@adhar/shell-ui'
import { getLayoutData } from '~/server/session.ts'
import { PENDING_USER, useOptionalSession } from '@adhar/auth'
import { CatalogBrowse } from './_catalog-browse.tsx'
import { CatalogTemplates } from './_catalog-templates.tsx'

const SearchSchema = z.object({
  section: z.enum(['browse', 'create']).optional(),
  /** Create New: open pre-filtered to one template family (`function` from Develop → Functions). */
  family: z.string().optional(),
  kind: z.string().optional(),
  q: z.string().optional(),
  // Shareable / back-button-friendly browse state.
  view: z.enum(['grid', 'table', 'compact']).optional(),
  sort: z.enum(['name', 'recent', 'lifecycle', 'score']).optional(),
  /** Section the grid by a shared attribute. */
  group: z.enum(['system', 'owner', 'kind', 'lifecycle']).optional(),
  /** The entity whose drawer is open (its ref), so a drawer is linkable and Back closes it. */
  entity: z.string().optional(),
  /** Which drawer tab a link opens on (`deploy`, `scorecard`, …); unknown values fall back to Overview. */
  tab: z.string().optional(),
  owner: z.string().optional(),
  system: z.string().optional(),
  /** Comma-separated lifecycle values. */
  lifecycle: z.string().optional(),
  /** Comma-separated tag values. */
  tags: z.string().optional(),
  quick: z.enum(['all', 'starred', 'production', 'recent', 'attention', 'mine']).optional(),
  /** Tri-state signal filters serialised as 'yes' | 'no'. */
  ho: z.enum(['yes', 'no']).optional(),
  hd: z.enum(['yes', 'no']).optional(),
  hr: z.enum(['yes', 'no']).optional(),
})

export type CatalogSearch = z.infer<typeof SearchSchema>

export const Route = createFileRoute('/catalog')({
  validateSearch: SearchSchema.parse,
  loader: () => getLayoutData(),
  // `head` gets the match, not the search — `({ search })` was undefined and
  // threw on every Catalog load.
  head: ({ match }) => ({
    meta: [
      {
        title:
          match?.search?.section === 'create'
            ? 'Create New · Adhar Console'
            : 'Service Catalog · Adhar Console',
      },
    ],
  }),
  component: CatalogPage,
})

function CatalogPage() {
  const { tenants, activeTenant } = Route.useLoaderData()
  const user = useOptionalSession()?.user ?? PENDING_USER
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const isCreate = search.section === 'create'

  return (
    <AppShell
      user={user}
      tenants={tenants}
      activeTenantId={activeTenant.id}
      onTenantChange={() => {}}
      crumbs={
        [
          { label: 'Home', to: '/' },
          isCreate ? { label: 'Service Catalog', to: '/catalog' } : null,
          { label: isCreate ? 'Create New' : 'Service Catalog' },
        ].filter(Boolean) as Array<{ label: string; to?: string }>
      }
      contentWidth="full"
    >
      {isCreate ? (
        <CatalogTemplates
          initialFamily={search.family}
          initialQuery={search.q}
          onCreated={() =>
            void navigate({
              to: '/catalog',
              search: (prev) => ({ ...prev, section: undefined, family: undefined, q: undefined }),
            })
          }
        />
      ) : (
        <CatalogBrowse search={search} />
      )}
    </AppShell>
  )
}
