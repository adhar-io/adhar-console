/** Pure matching for the Development panel (tested in work-dev_test.ts). */

/** True when `text` mentions `key` as a whole token (CON-4 ≠ CON-42, case-insensitive). */
export function mentionsKey(text: string | null | undefined, key: string): boolean {
  if (!text || !key) return false
  const k = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(^|[^A-Za-z0-9])${k}(?![0-9])`, 'i').test(text)
}

/** `https://gitea.x/org/repo(.git)` or `git@gitea.x:org/repo.git` → `{owner, repo}`. */
export function repoFromUrl(url: string | undefined): { owner: string; repo: string } | undefined {
  if (!url) return undefined
  const m = /[/:]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim())
  return m ? { owner: m[1].toLowerCase(), repo: m[2].toLowerCase() } : undefined
}

/* ───── builds (Tekton PipelineRuns ↔ pull requests) ───── */

/** The part of a Tekton PipelineRun the Development panel reads. */
export interface RawPipelineRun {
  metadata?: { name?: string; namespace?: string; labels?: Record<string, string>; creationTimestamp?: string }
  spec?: { pipelineRef?: { name?: string }; params?: Array<{ name?: string; value?: unknown }> }
  status?: { conditions?: Array<{ type?: string; status?: string; reason?: string }>; startTime?: string; completionTime?: string }
}

export type BuildState = 'succeeded' | 'failed' | 'running' | 'pending' | 'cancelled'

export interface DevBuild {
  name: string
  namespace: string
  pipeline: string
  /** Bare repository name, lower-cased. */
  repo?: string
  /** What the run built: a commit SHA or a branch name, lower-cased. */
  revision?: string
  state: BuildState
  /** Completion, else start, else creation. */
  at?: string
}

const runParam = (run: RawPipelineRun, ...names: string[]): string | undefined => {
  for (const p of run.spec?.params ?? []) if (p.name && names.includes(p.name) && typeof p.value === 'string' && p.value) return p.value
  return undefined
}

/**
 * Read a PipelineRun the way the rest of the console does (Decide's builds
 * model): repo from the `repo-name` / `repo-url` params or the `adhar.io/app`
 * label, revision from the `git-revision` family of params.
 */
export function toDevBuild(run: RawPipelineRun): DevBuild {
  const labels = run.metadata?.labels ?? {}
  const c = (run.status?.conditions ?? []).find((x) => x.type === 'Succeeded')
  const state: BuildState = !c
    ? (run.status?.startTime ? 'running' : 'pending')
    : c.status === 'True' ? 'succeeded' : c.status === 'False' ? (/cancel/i.test(c.reason ?? '') ? 'cancelled' : 'failed') : 'running'
  const repo = runParam(run, 'repo-name', 'repoName') ?? labels['adhar.io/app'] ?? runParam(run, 'repo-url', 'git-url', 'url')
  const rev = runParam(run, 'git-revision', 'revision', 'commit', 'sha') ?? labels['tekton.dev/git-revision']
  return {
    name: run.metadata?.name ?? '',
    namespace: run.metadata?.namespace ?? '',
    pipeline: labels['tekton.dev/pipeline'] ?? run.spec?.pipelineRef?.name ?? 'inline',
    repo: repo?.replace(/\.git$/, '').replace(/\/$/, '').split('/').filter(Boolean).pop()?.toLowerCase(),
    revision: rev?.replace(/^refs\/heads\//, '').toLowerCase(),
    state,
    at: run.status?.completionTime ?? run.status?.startTime ?? run.metadata?.creationTimestamp,
  }
}

export interface PrRef {
  repo: string
  number: number
  /** Head commit of the PR branch. */
  headSha?: string | null
  /** Head branch name. */
  headRef?: string | null
  mergeSha?: string | null
}

const SHA_RE = /^[0-9a-f]{7,40}$/

/**
 * The builds of one pull request, newest first: runs of the same repo whose
 * revision is the PR's head or merge commit (short SHAs match by prefix), or
 * its head branch by name. A run that names no repo is matched by commit only
 * — a full SHA is unique enough; a branch name is not.
 */
export function buildsForPr(builds: DevBuild[], pr: PrRef): DevBuild[] {
  const repo = pr.repo.toLowerCase()
  const shas = [pr.headSha, pr.mergeSha].filter((s): s is string => !!s).map((s) => s.toLowerCase())
  const branch = pr.headRef?.toLowerCase()
  return builds
    .filter((b) => {
      if (!b.name || !b.revision) return false
      if (b.repo && b.repo !== repo) return false
      if (SHA_RE.test(b.revision) && shas.some((s) => s.startsWith(b.revision!) || b.revision!.startsWith(s))) return true
      return !!b.repo && !!branch && b.revision === branch
    })
    .sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''))
}

/** StatusBadge kind + label for a build. */
export function buildBadge(state: BuildState): { kind: 'healthy' | 'failed' | 'progressing' | 'unknown'; label: string } {
  switch (state) {
    case 'succeeded': return { kind: 'healthy', label: 'Passed' }
    case 'failed': return { kind: 'failed', label: 'Failed' }
    case 'running': return { kind: 'progressing', label: 'Running' }
    case 'pending': return { kind: 'progressing', label: 'Queued' }
    default: return { kind: 'unknown', label: 'Cancelled' }
  }
}
