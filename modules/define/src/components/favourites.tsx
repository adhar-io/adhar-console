import { useOptionalUser, useToast } from '@adhar/shell-ui'
import { cn } from '@adhar/utils'
import { type FavKind, type FavouriteDoc, favouriteId, toggleFavourite } from '../data/item-extras.ts'
import { KINDS, storeError, useDocById, usePutDoc } from '../data/work-store.ts'
import { IconStar } from './work-ui.tsx'

/**
 * Personal favourites for sprints, epics and pages. Plane's public API has no
 * favourites, so each person's list is one console document.
 */
export function useFavourites(kind: FavKind) {
  const user = useOptionalUser()
  const toast = useToast()
  const id = user?.email ? favouriteId(user.email) : undefined
  const { doc } = useDocById<FavouriteDoc>(KINDS.favourite, id)
  const put = usePutDoc<FavouriteDoc>(KINDS.favourite)
  const ids = doc?.data[kind] ?? []
  return {
    ids,
    enabled: !!id,
    has: (x: string) => ids.includes(x),
    toggle: (x: string) => {
      if (id) put.mutate({ id, update: (prev) => toggleFavourite(prev, kind, x) }, { onError: (e) => toast.error(storeError(e)) })
    },
  }
}

export function FavStar({ on, onToggle, label, className }: { on: boolean; onToggle(): void; label: string; className?: string }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      aria-label={on ? `Remove ${label} from favourites` : `Add ${label} to favourites`}
      title={on ? 'Favourite. Click to remove' : 'Add to favourites'}
      onClick={(e) => {
        e.stopPropagation()
        onToggle()
      }}
      className={cn('flex h-7 w-7 shrink-0 items-center justify-center rounded-md hover:bg-surface-sunken', on ? 'text-amber-500' : 'text-content-subtle hover:text-content', className)}
    >
      <IconStar filled={on} />
    </button>
  )
}
