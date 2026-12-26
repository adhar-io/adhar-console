/**
 * Resolves which release a floating image tag (`:latest`) actually runs.
 *
 * A pod's `imageID` pins the digest it pulled; the registry knows which tags
 * point at that digest. We list the repository's release tags (plain semver,
 * newest first) and HEAD their manifests until one carries the same digest.
 * Anonymous pulls only (ghcr.io, Docker Hub and most public registries hand out
 * a token through the standard `WWW-Authenticate: Bearer` challenge), so a
 * private or air-gapped registry simply yields nothing and the caller keeps
 * showing the digest.
 *
 * Hits are cached for an hour (the digest → tag answer is stable, but a newer
 * release may appear); misses are retried after ten minutes.
 */

export interface ImageRef {
  registry: string
  repository: string
}

export interface DigestRelease {
  /** The release tag whose manifest is the running digest, e.g. `0.1.100`. */
  version?: string
  /**
   * The release the floating tag (`latest`) points at now, e.g. `0.1.102` —
   * matched by digest, not by the highest number: repositories keep stray old
   * tags (`0.2.1` from before a version reset) that outrank real releases.
   */
  latest?: string
}

const RELEASE_TAG = /^v?(\d+)\.(\d+)\.(\d+)$/
const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ')
/** How many of the newest release tags we compare before giving up. */
const MAX_TAGS = 150
const BATCH = 12
const REQUEST_TIMEOUT_MS = 5_000
const MISS_TTL_MS = 10 * 60_000
const HIT_TTL_MS = 60 * 60_000

/** `ghcr.io/adhar-io/adhar:latest` → `{ registry: 'ghcr.io', repository: 'adhar-io/adhar' }`. */
export function parseImageRef(image: string | undefined): ImageRef | undefined {
  if (!image) return undefined
  let ref = image.split('@')[0]
  const lastSlash = ref.lastIndexOf('/')
  const colon = ref.lastIndexOf(':')
  if (colon > lastSlash) ref = ref.slice(0, colon)
  const parts = ref.split('/')
  const first = parts[0]
  const hasRegistry = parts.length > 1 && (first.includes('.') || first.includes(':') || first === 'localhost')
  if (!hasRegistry) {
    // Docker Hub shorthand: `nginx` → `library/nginx`.
    const repository = parts.length === 1 ? `library/${parts[0]}` : parts.join('/')
    return repository ? { registry: 'registry-1.docker.io', repository } : undefined
  }
  const registry = first === 'docker.io' ? 'registry-1.docker.io' : first
  const repository = parts.slice(1).join('/')
  return repository ? { registry, repository } : undefined
}

/** Release tags only (`1.2.3` / `v1.2.3`), newest first. */
export function releaseTags(tags: string[]): string[] {
  const key = (t: string) => (t.match(RELEASE_TAG) ?? []).slice(1, 4).map(Number)
  return tags
    .filter((t) => RELEASE_TAG.test(t))
    .sort((a, b) => {
      const [x, y] = [key(a), key(b)]
      for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return y[i] - x[i]
      return 0
    })
}

/** Parses `Bearer realm="…",service="…",scope="…"` into its fields. */
export function parseChallenge(header: string | null): Record<string, string> | undefined {
  if (!header || !/^bearer\s/i.test(header)) return undefined
  const out: Record<string, string> = {}
  for (const m of header.slice(7).matchAll(/(\w+)="([^"]*)"/g)) out[m[1].toLowerCase()] = m[2]
  return out.realm ? out : undefined
}

async function fetchWithTimeout(url: string, init: RequestInit = {}): Promise<Response> {
  return await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
}

async function anonymousToken(ref: ImageRef): Promise<string | undefined> {
  const probe = await fetchWithTimeout(`https://${ref.registry}/v2/`)
  await probe.body?.cancel()
  if (probe.ok) return undefined // open registry, no token needed
  const challenge = parseChallenge(probe.headers.get('www-authenticate'))
  if (!challenge) throw new Error(`registry ${ref.registry} offers no bearer challenge`)
  const url = new URL(challenge.realm)
  if (challenge.service) url.searchParams.set('service', challenge.service)
  url.searchParams.set('scope', `repository:${ref.repository}:pull`)
  const res = await fetchWithTimeout(url.toString())
  if (!res.ok) throw new Error(`token request failed: ${res.status}`)
  const body = (await res.json()) as { token?: string; access_token?: string }
  return body.token ?? body.access_token
}

/** The tag an image ref was pulled by (`latest`), when it is not a release tag. */
export function floatingTagOf(image: string): string | undefined {
  const ref = image.split('@')[0]
  const colon = ref.lastIndexOf(':')
  const tag = colon > ref.lastIndexOf('/') ? ref.slice(colon + 1) : 'latest'
  return RELEASE_TAG.test(tag) ? undefined : tag
}

async function lookup(ref: ImageRef, floating: string | undefined, digest: string): Promise<DigestRelease> {
  const token = await anonymousToken(ref)
  const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {}
  const base = `https://${ref.registry}/v2/${ref.repository}`
  const manifestDigest = async (tag: string) => {
    const res = await fetchWithTimeout(`${base}/manifests/${encodeURIComponent(tag)}`, {
      method: 'HEAD',
      headers: { ...headers, accept: MANIFEST_ACCEPT },
    }).catch(() => undefined)
    await res?.body?.cancel()
    return res?.ok ? res.headers.get('docker-content-digest') : null
  }
  const [list, floatingDigest] = await Promise.all([
    fetchWithTimeout(`${base}/tags/list?n=10000`, { headers }),
    floating ? manifestDigest(floating) : Promise.resolve(null),
  ])
  if (!list.ok) throw new Error(`tag list failed: ${list.status}`)
  const candidates = releaseTags(((await list.json()) as { tags?: string[] }).tags ?? []).slice(0, MAX_TAGS)
  let version: string | undefined
  let latest: string | undefined
  for (let i = 0; i < candidates.length && (!version || (floatingDigest && !latest)); i += BATCH) {
    const batch = candidates.slice(i, i + BATCH)
    const digests = await Promise.all(batch.map(manifestDigest))
    version ??= batch.find((_, j) => digests[j] === digest)
    if (floatingDigest) latest ??= batch.find((_, j) => digests[j] === floatingDigest)
  }
  return { version, latest }
}

const hits = new Map<string, { at: number; release: DigestRelease }>()
const misses = new Map<string, { at: number; latest?: string }>()
const inflight = new Map<string, Promise<DigestRelease>>()

/**
 * The release tag behind `digest` (full `sha256:…`) in `image`'s repository.
 * Waits at most `waitMs`; a slower lookup keeps running and fills the cache for
 * the next call. Never throws.
 */
export async function releaseForDigest(image: string | undefined, digest: string | undefined, waitMs = 4_000): Promise<DigestRelease> {
  const ref = parseImageRef(image)
  if (!ref || !digest || !/^sha256:[0-9a-f]{64}$/.test(digest)) return {}
  const key = `${ref.registry}/${ref.repository}@${digest}`
  const hit = hits.get(key)
  if (hit && Date.now() - hit.at < HIT_TTL_MS) return hit.release
  const miss = misses.get(key)
  if (miss && Date.now() - miss.at < MISS_TTL_MS) return { latest: miss.latest }

  let job = inflight.get(key)
  if (!job) {
    job = lookup(ref, floatingTagOf(image!), digest)
      .then((r) => {
        if (r.version) hits.set(key, { at: Date.now(), release: r })
        else misses.set(key, { at: Date.now(), latest: r.latest })
        return r
      })
      .catch(() => {
        // A failed refresh keeps the last good answer; otherwise back off.
        if (hit) hits.set(key, { at: Date.now(), release: hit.release })
        else misses.set(key, { at: Date.now() })
        return hit?.release ?? {}
      })
      .finally(() => inflight.delete(key))
    inflight.set(key, job)
  }
  // An expired hit is still the right release: answer with it while refreshing.
  if (hit) return hit.release
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<DigestRelease>((resolve) => {
    timer = setTimeout(() => resolve({}), waitMs)
  })
  try {
    return await Promise.race([job, timeout])
  } finally {
    clearTimeout(timer)
  }
}
