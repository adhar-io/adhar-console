/**
 * Store hooks for the collaboration layer (see collab.ts for the model).
 *
 * A change is always applied to a copy read from the store just before the
 * write, never to the one on screen — two people commenting at once would
 * otherwise drop each other's comment. The store has no compare-and-set, so a
 * write inside the same few milliseconds can still win; the panel re-reads on a
 * timer so that shows up rather than staying hidden.
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { docStore } from '@adhar/shell-ui'
import { addVersion, COLLAB_KIND, type CollabDoc, type CollabSummary, type CollabType, collabId, EMPTY_COLLAB, parseCollabId, summarise, VERSION_KIND, versionId, type Who } from './collab.ts'

/** Document ids allow letters, digits, `.`, `_` and `-`, up to 128. */
const safe = (id: string) => id.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 127)

const key = (type: CollabType, id: string) => ['design', COLLAB_KIND, safe(collabId(type, id))] as const
const INDEX_KEY = ['design', COLLAB_KIND] as const

async function read(type: CollabType, id: string): Promise<CollabDoc> {
  const doc = await docStore.get<Partial<CollabDoc>>(COLLAB_KIND, safe(collabId(type, id)))
  return { ...EMPTY_COLLAB, ...(doc?.data ?? {}) }
}

/** One artefact's comments, versions and review. Re-read every 20s while `live`. */
export function useCollab(type: CollabType, id: string | undefined, live = false) {
  return useQuery<CollabDoc, Error>({
    queryKey: key(type, id ?? ''),
    queryFn: () => read(type, id!),
    enabled: !!id,
    staleTime: 15_000,
    refetchInterval: live ? 20_000 : false,
  })
}

type Change = (doc: CollabDoc) => CollabDoc | { error: string }

/** Apply a change to the freshly-read document and write it back. */
export function useCollabChange(type: CollabType, id: string) {
  const qc = useQueryClient()
  return useMutation<CollabDoc, Error, Change>({
    mutationFn: async (change) => {
      const next = change(await read(type, id))
      if ('error' in next) throw new Error(next.error)
      await docStore.put<CollabDoc>(COLLAB_KIND, safe(collabId(type, id)), next)
      return next
    },
    onSuccess: (next) => {
      qc.setQueryData(key(type, id), next)
      void qc.invalidateQueries({ queryKey: INDEX_KEY, exact: true })
    },
  })
}

/** Save the artefact's content as a new version. */
export function useSaveVersion(type: CollabType, id: string) {
  const qc = useQueryClient()
  return useMutation<number, Error, { who: Who; content: string; label?: string }>({
    mutationFn: async ({ who, content, label }) => {
      const r = addVersion(await read(type, id), who, content, Date.now(), label)
      // The body first: a listed version must always have its content.
      await docStore.put(VERSION_KIND, safe(versionId(type, id, r.v)), { content })
      await docStore.put<CollabDoc>(COLLAB_KIND, safe(collabId(type, id)), r.doc)
      for (const v of r.dropped) await docStore.remove(VERSION_KIND, safe(versionId(type, id, v))).catch(() => false)
      qc.setQueryData(key(type, id), r.doc)
      void qc.invalidateQueries({ queryKey: INDEX_KEY, exact: true })
      return r.v
    },
  })
}

/** The saved content of one version (null if it has been removed). */
export function useVersionContent(type: CollabType, id: string, v: number | null) {
  return useQuery<string | null, Error>({
    queryKey: ['design', VERSION_KIND, safe(versionId(type, id, v ?? 0))],
    queryFn: async () => (await docStore.get<{ content?: string }>(VERSION_KIND, safe(versionId(type, id, v!))))?.data.content ?? null,
    enabled: v != null,
    staleTime: Infinity,
  })
}

/** Remove everything kept beside an artefact — call when the artefact is deleted for good. */
export async function removeCollab(type: CollabType, id: string): Promise<void> {
  const doc = await read(type, id).catch(() => null)
  if (!doc) return
  for (const v of doc.versions) await docStore.remove(VERSION_KIND, safe(versionId(type, id, v.v))).catch(() => false)
  await docStore.remove(COLLAB_KIND, safe(collabId(type, id))).catch(() => false)
}

export interface CollabIndexEntry extends CollabSummary {
  type: CollabType
  id: string
  requestedBy?: string | null
  requestedAt?: string
  updatedAt?: string
}

/** Every artefact's summary in one read — for list badges and the dashboard. */
export function useCollabIndex() {
  const q = useQuery<CollabIndexEntry[], Error>({
    queryKey: INDEX_KEY,
    queryFn: async () => {
      const docs = await docStore.list<Partial<CollabDoc>>(COLLAB_KIND)
      const out: CollabIndexEntry[] = []
      for (const d of docs) {
        const p = parseCollabId(d.id)
        if (!p) continue
        out.push({ ...summarise(d.data), ...p, requestedBy: d.data.review?.requestedBy, requestedAt: d.data.review?.requestedAt, updatedAt: d.updatedAt })
      }
      return out
    },
    staleTime: 30_000,
  })
  const of = (type: CollabType, id: string): CollabIndexEntry | undefined => {
    const want = safe(collabId(type, id))
    return q.data?.find((e) => safe(collabId(e.type, e.id)) === want)
  }
  return { items: q.data ?? [], of, isLoading: q.isLoading, error: q.error ?? null }
}
