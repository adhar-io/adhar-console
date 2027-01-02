import { PLATFORM_ORG } from '@adhar/shell-ui'

/**
 * The platform libraries' releases, as Nexus holds them (pure; tested in
 * `library-releases_test.ts`).
 *
 * adhar-kit and adhar-ui are released by Tekton (`release-adhar-kit`,
 * `release-adhar-ui`, platform/stack/.../adhar-libraries) straight into Nexus:
 * no Gitea tag or release is cut, because the Gitea repositories are copies of
 * GitHub's main branch and adhar-kit re-publishes one version (0.1.0) on every
 * push. So a Releases tab that read only Gitea said "No releases" for the two
 * repositories that release the most. What was published IS the release.
 *
 * The repositories and groups are the ones the pipelines deploy to (the
 * `maven-hosted` / `npm-hosted` keys of Secret nexus-credentials) and the
 * groups the builds publish under.
 */
export interface LibrarySpec {
  /** Nexus hosted repository the release pipeline deploys to. */
  repository: string
  /** Maven groupId, or the npm scope without `@`. */
  group: string
  ecosystem: 'Maven' | 'npm'
  /** The Tekton Pipeline that releases it (Develop → Builds). */
  pipeline: string
}

export const PLATFORM_LIBRARIES: Readonly<Record<string, LibrarySpec>> = {
  'adhar-kit': { repository: 'maven-hosted', group: 'com.adhar.kit', ecosystem: 'Maven', pipeline: 'release-adhar-kit' },
  'adhar-ui': { repository: 'npm-hosted', group: 'adhar-ui', ecosystem: 'npm', pipeline: 'release-adhar-ui' },
}

/** The library a Gitea repository releases, when it is one of the platform's. */
export function libraryOf(repo: { name?: string; full_name?: string; owner?: { login?: string } }): LibrarySpec | undefined {
  const owner = repo.owner?.login || repo.full_name?.split('/')[0]
  const name = repo.full_name?.includes('/') ? repo.full_name.split('/')[1] : repo.name
  if (owner !== PLATFORM_ORG || !name) return undefined
  return Object.hasOwn(PLATFORM_LIBRARIES, name) ? PLATFORM_LIBRARIES[name] : undefined
}

export interface PublishedComponent {
  group?: string
  name: string
  version?: string
  assets: { lastModified?: string; blobCreated?: string }[]
}

export interface PublishedPackage {
  /** `com.adhar.kit:adhar-kit-core` / `@adhar-ui/react`. */
  coordinate: string
  name: string
  publishedAt?: string
}

export interface LibraryRelease {
  version: string
  packages: PublishedPackage[]
  /** The newest upload among its packages: a re-published version moves. */
  publishedAt?: string
}

function latest(a: string | undefined, b: string | undefined): string | undefined {
  if (!a) return b
  if (!b) return a
  return Date.parse(b) > Date.parse(a) ? b : a
}

function coordinate(spec: LibrarySpec, c: PublishedComponent): string {
  if (spec.ecosystem === 'npm') return c.group ? `@${c.group}/${c.name}` : c.name
  return `${c.group ?? spec.group}:${c.name}`
}

/**
 * One release per published version, newest upload first. Components outside
 * the library's group (anything else deployed to the same hosted repository)
 * are not its releases.
 */
export function libraryReleases(spec: LibrarySpec, components: readonly PublishedComponent[]): LibraryRelease[] {
  const byVersion = new Map<string, LibraryRelease>()
  for (const c of components) {
    if ((c.group ?? '') !== spec.group || !c.version) continue
    const at = c.assets.reduce<string | undefined>((m, a) => latest(m, latest(a.lastModified, a.blobCreated)), undefined)
    const rel = byVersion.get(c.version) ?? { version: c.version, packages: [] }
    rel.packages.push({ coordinate: coordinate(spec, c), name: c.name, publishedAt: at })
    rel.publishedAt = latest(rel.publishedAt, at)
    byVersion.set(c.version, rel)
  }
  const out = [...byVersion.values()]
  for (const r of out) r.packages.sort((a, b) => a.name.localeCompare(b.name))
  return out.sort((a, b) => (Date.parse(b.publishedAt ?? '') || 0) - (Date.parse(a.publishedAt ?? '') || 0) || b.version.localeCompare(a.version, undefined, { numeric: true }))
}

/** How a consumer depends on one package of a release. */
export function installHint(spec: LibrarySpec, pkg: PublishedPackage, version: string): string {
  if (spec.ecosystem === 'npm') return `${pkg.coordinate}@${version}`
  return `${pkg.coordinate}:${version}`
}
