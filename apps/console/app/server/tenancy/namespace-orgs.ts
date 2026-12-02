import { apiServerFetch } from '../k8s/gateway.ts'
import { getK8sServiceToken } from '../tool-registry.ts'
import { orgOfLabels } from '../graph/model.ts'

/**
 * Namespace → organisation slug, from the namespaces' own labels
 * (`adhar.io/organisation`, or the console provisioner's `adhar.io/org`), read
 * with the console's ServiceAccount and cached for a few minutes. A namespace
 * with neither label is the platform's and is absent from the map.
 *
 * A failed read keeps the previous map (an empty one at first): an unknown
 * namespace routes to the platform tenant at worst, never to someone else's.
 */
const TTL_MS = 5 * 60_000
let map = new Map<string, string>()
let names: string[] = []
let loadedAt = 0
let inflight: Promise<void> | null = null

async function load(token: string): Promise<void> {
  try {
    const res = await apiServerFetch(token, '/api/v1/namespaces', {
      search: '?limit=2000',
      signal: AbortSignal.timeout(8_000),
    })
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      return
    }
    const body = (await res.json()) as {
      items?: Array<{ metadata?: { name?: string; labels?: Record<string, string> } }>
    }
    const next = new Map<string, string>()
    const all: string[] = []
    for (const ns of body.items ?? []) {
      const org = orgOfLabels(ns.metadata?.labels)
      if (ns.metadata?.name) all.push(ns.metadata.name)
      if (org && ns.metadata?.name) next.set(ns.metadata.name, org)
    }
    map = next
    names = all
    loadedAt = Date.now()
  } catch {
    // keep the previous map
  }
}

async function fresh(token: string | undefined): Promise<void> {
  if (token && Date.now() - loadedAt > TTL_MS) {
    inflight ??= load(token).finally(() => {
      inflight = null
    })
    await inflight
  }
}

/** The current map, refreshed when stale. */
export async function namespaceOrgs(
  token: string | undefined = getK8sServiceToken(),
): Promise<ReadonlyMap<string, string>> {
  await fresh(token)
  return map
}

/** Every namespace's name (the candidates a per-user visibility check asks about). */
export async function allNamespaceNames(
  token: string | undefined = getK8sServiceToken(),
): Promise<readonly string[]> {
  await fresh(token)
  return names
}
