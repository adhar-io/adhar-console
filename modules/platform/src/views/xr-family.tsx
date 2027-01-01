import { useMemo } from 'react'
import { EmptyState, Spinner, XR_FAMILIES, type TabDef, type XrSection } from '@adhar/shell-ui'
import { CategoryPage } from '../components/category-page.tsx'
import { useXrds } from '../data/xrds.ts'
import { sectionForXrd, sectionsOfFamily } from '../data/xr-registry.ts'
import { XrListForKind } from './xr-kinds.tsx'
import { categoryTabIcon } from './category-tab-icons.tsx'

/**
 * One Adhar Resources category — Data, Messaging, Security… — with its kinds
 * as tabs: the curated ones from the xr-sections.ts registry the sidebar is
 * built from, then any kind the cluster defines that the registry does not
 * (`xrd-<plural>`), so a new XRD is never invisible.
 */
export function XrFamilyPage({ section, namespace }: { section: XrSection; namespace?: string }) {
  const family = XR_FAMILIES.find((f) => f.id === section.family)
  // Already fetched once for the page below (one cached XRD list) — used here
  // to add the kinds the registry does not name and to mute the tabs of kinds
  // this cluster does not have.
  const xrds = useXrds()
  const pages = useMemo(() => sectionsOfFamily(section.family, xrds.data ?? []), [section.family, xrds.data])
  const installed = useMemo(() => new Set((xrds.data ?? []).map((x) => x.plural)), [xrds.data])

  const tabs: TabDef[] = pages.map((p) => {
    const missing = Boolean(xrds.data) && !installed.has(p.plural)
    return {
      id: p.id,
      icon: categoryTabIcon(p.id, p.label),
      label: missing ? (
        <span className="opacity-60" title="Not installed on this cluster">
          {p.label}
        </span>
      ) : (
        p.label
      ),
    }
  })

  return (
    <CategoryPage title={family?.label ?? section.label} tabs={tabs} active={section.id}>
      <XrListForKind key={section.id} label={section.label} resource={section.plural} namespace={namespace} />
    </CategoryPage>
  )
}

/**
 * `?section=xrd-<plural>` — a kind the registry does not name. Its category is
 * known only once the XRD is read (its `names.categories`), so this resolves
 * the section first and then renders the category page around it.
 */
export function XrDynamicPage({ plural, namespace }: { plural: string; namespace?: string }) {
  const xrds = useXrds()
  if (xrds.isLoading) {
    return (
      <div className="flex items-center gap-2 py-10 text-sm text-content-muted">
        <Spinner size={16} /> Discovering Adhar Resources…
      </div>
    )
  }
  const info = xrds.data?.find((x) => x.plural === plural)
  if (!info) {
    return (
      <EmptyState
        title={`${plural} isn’t installed on this cluster`}
        description="No CompositeResourceDefinition with this plural is registered here."
      />
    )
  }
  return <XrFamilyPage section={sectionForXrd(info)} namespace={namespace} />
}
