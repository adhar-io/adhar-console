/**
 * Which application repositories have a performance test, which do not yet,
 * and which cannot have one.
 *
 * The Tests tab used to list only the tests it found, so an application with
 * no `perf/` folder was simply absent: three of six applications on the Civo
 * cluster (2026-12-16) appeared nowhere, with nothing to say whether that was
 * a gap (the function: it serves HTTP, so it can and should be load-tested)
 * or by design (the batch job and the Temporal worker serve no requests).
 * Every application repository is now listed with one of three states.
 *
 * The workload comes from the application's control-plane Application
 * (`adhar.io/workload`, else `spec.parameters.type`), matched to its
 * repository by `source.repoURL`. An application the console cannot see an
 * Application for is assumed load-testable: saying "add a test" to a worker is
 * a smaller mistake than hiding a service that has none.
 *
 * Pure: no React, no network.
 */

export type CoverageState = 'tested' | 'untested' | 'not-load-testable'

export interface Coverage {
  /** The application repository. */
  app: string
  state: CoverageState
  /** `adhar.io/workload` (or the Application's type), when known. */
  workload?: string
  /** Why it cannot be load-tested (state `not-load-testable`). */
  reason?: string
  /** How many tests its `perf/` holds. */
  tests: number
}

/** Workloads that serve no requests, so a load test has nothing to send them. */
export const NOT_LOAD_TESTABLE: Readonly<Record<string, string>> = {
  batch: 'A batch job runs to completion and serves no requests — its readiness is its restart test and its deadline.',
  'durable-worker': 'A Temporal worker polls task queues and serves no requests — its readiness is its durable workflows.',
}

/** The Application's `spec.parameters.type` for each non-request workload. */
const TYPE_WORKLOAD: Readonly<Record<string, string>> = {
  batch: 'batch',
  worker: 'durable-worker',
}

export interface ApplicationLike {
  metadata: { name: string; labels?: Record<string, string> }
  spec?: { parameters?: { type?: string; source?: { repoURL?: string } } }
}

/** `https://gitea.example/adhar/shop.git` → `shop`. */
export function repoNameOf(url: string | undefined): string | undefined {
  const last = (url ?? '').trim().replace(/\/+$/, '').replace(/\.git$/, '').split('/').pop()
  return last || undefined
}

/** Repository name → workload, from the control-plane Applications. */
export function workloadsByRepo(apps: ApplicationLike[]): Map<string, string> {
  const out = new Map<string, string>()
  for (const a of apps) {
    const workload = a.metadata.labels?.['adhar.io/workload'] ??
      TYPE_WORKLOAD[a.spec?.parameters?.type ?? ''] ??
      a.spec?.parameters?.type
    if (!workload) continue
    const repo = repoNameOf(a.spec?.parameters?.source?.repoURL) ?? a.metadata.name
    out.set(repo, workload)
    if (!out.has(a.metadata.name)) out.set(a.metadata.name, workload)
  }
  return out
}

/** Whether an application repository can be load-tested. */
export function loadTestable(app: string, workloads: Map<string, string>): boolean {
  return !(workloads.get(app) ?? '') || !NOT_LOAD_TESTABLE[workloads.get(app)!]
}

/**
 * Every application repository, tested ones first, then those that should
 * have a test, then those that cannot — each group by name. A test committed
 * to a not-load-testable repository still counts as tested: what is there is
 * reported, never hidden.
 */
export function perfCoverage(
  apps: Array<{ name: string }>,
  tests: Array<{ repo: string }>,
  workloads: Map<string, string>,
): Coverage[] {
  const count = new Map<string, number>()
  for (const t of tests) count.set(t.repo, (count.get(t.repo) ?? 0) + 1)
  const rank: Record<CoverageState, number> = { tested: 0, untested: 1, 'not-load-testable': 2 }
  return apps.map((a): Coverage => {
    const workload = workloads.get(a.name)
    const n = count.get(a.name) ?? 0
    const base = { app: a.name, tests: n, ...(workload ? { workload } : {}) }
    if (n > 0) return { ...base, state: 'tested' }
    if (!loadTestable(a.name, workloads)) {
      return { ...base, state: 'not-load-testable', reason: NOT_LOAD_TESTABLE[workload!] }
    }
    return { ...base, state: 'untested' }
  }).sort((x, y) => rank[x.state] - rank[y.state] || x.app.localeCompare(y.app))
}

/** The app a new test should default to: the first load-testable one without a test. */
export function defaultNewTestApp(coverage: Coverage[], apps: Array<{ name: string }>): string {
  return coverage.find((c) => c.state === 'untested')?.app ??
    coverage.find((c) => c.state === 'tested')?.app ??
    apps[0]?.name ?? ''
}
