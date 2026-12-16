/** Export every Design artefact as one file, and import such a file. */

import { useCallback, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { docStore } from '@adhar/shell-ui'
import { BUNDLE_KINDS, type BundleKind, type BundleParts, fillDefaults, makeBundle, relinkJourneys } from './interchange.ts'
import { KIND } from './store.ts'

export const BUNDLE_STORE_KIND: Record<BundleKind, string> = {
  adr: KIND.adr,
  diagram: KIND.diagram,
  board: KIND.board,
  persona: KIND.persona,
  journey: KIND.journey,
  wireframe: KIND.wireframe,
  'api-spec': KIND.apiSpec,
  doc: KIND.doc,
}

type Item = Record<string, unknown> & { id?: string }

/** Read the chosen types from the store and build the bundle text. */
export async function exportBundle(kinds: readonly BundleKind[] = BUNDLE_KINDS): Promise<{ text: string; total: number }> {
  const parts: BundleParts = {}
  let total = 0
  for (const k of kinds) {
    const docs = await docStore.list<Item>(BUNDLE_STORE_KIND[k])
    parts[k] = docs.map((d) => ({ ...d.data, id: d.id }))
    total += docs.length
  }
  return { text: makeBundle(parts, new Date().toISOString()), total }
}

export interface ImportResult {
  created: number
  failed: number
  error?: string
}

/**
 * Create every item of a parsed bundle as a NEW document (nothing existing is
 * overwritten). `scope` tags the new items with the project/team in view.
 */
export function useImportBundle() {
  const qc = useQueryClient()
  const [busy, setBusy] = useState(false)
  const run = useCallback(async (parts: BundleParts, scope: { project?: string; team?: string } = {}): Promise<ImportResult> => {
    setBusy(true)
    const now = new Date().toISOString()
    const out: ImportResult = { created: 0, failed: 0 }
    const personaIds = new Map<string, string>()
    try {
      // ADR numbers continue after the ones already here.
      let adrNo = 0
      if (parts.adr?.length) {
        const existing = await docStore.list<{ number?: number }>(KIND.adr)
        adrNo = existing.reduce((m, d) => Math.max(m, Number(d.data.number) || 0), 0)
      }
      // Personas first: journeys point at them.
      const order: BundleKind[] = ['persona', ...BUNDLE_KINDS.filter((k) => k !== 'persona')]
      for (const k of order) {
        let items = parts[k] ?? []
        if (k === 'journey') items = relinkJourneys(items, personaIds)
        for (const raw of items) {
          const { id: oldId, ...rest } = fillDefaults(k, raw, now)
          const data: Item = { ...rest, ...(scope.project ? { project: scope.project } : {}), ...(scope.team ? { team: scope.team } : {}) }
          if (k === 'adr') data.number = ++adrNo
          try {
            const doc = await docStore.create<Item>(BUNDLE_STORE_KIND[k], data)
            if (k === 'persona' && typeof oldId === 'string') personaIds.set(oldId, doc.id)
            out.created++
          } catch (e) {
            out.failed++
            out.error ??= (e as Error).message
          }
        }
        if (items.length) void qc.invalidateQueries({ queryKey: ['design', BUNDLE_STORE_KIND[k]] })
      }
    } catch (e) {
      out.error ??= (e as Error).message
    } finally {
      setBusy(false)
    }
    return out
  }, [qc])
  return { run, busy }
}
