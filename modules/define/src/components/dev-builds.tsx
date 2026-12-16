import { StatusBadge } from '@adhar/shell-ui'
import { formatRelative } from '@adhar/utils'
import { buildHref, type DevPr, useBuildsFor } from '../data/work-dev.ts'
import { buildBadge } from '../data/work-dev-match.ts'
import { isPlainLeftClick, navigateTo } from '../data/work-nav.ts'
import { InlineLoading } from './work-ui.tsx'

/**
 * Build status for a work item's pull requests: the latest Tekton
 * PipelineRuns of each PR's head (or merge) commit, linking to Builds.
 * Renders nothing until there is a pull request to look builds up for.
 */
export function DevBuilds({ prs }: { prs: DevPr[] | undefined }) {
  const q = useBuildsFor(prs)
  if (!prs?.length) return null
  const rows = (q.data ?? []).flatMap((p) => p.builds.map((b) => ({ ...b, pr: `${p.repo}#${p.number}` })))
  const go = (href: string) => (e: React.MouseEvent) => {
    if (!isPlainLeftClick(e)) return
    e.preventDefault()
    navigateTo(href)
  }
  return (
    <div className="space-y-1.5">
      <div className="text-[11px] font-semibold uppercase tracking-wider text-content-subtle">Builds</div>
      {q.isLoading ? <InlineLoading label="Checking Tekton…" /> : q.isError ? <p className="text-[12px] text-content-subtle">{(q.error as Error).message}</p> : rows.length ? (
        <ul className="space-y-1">
          {rows.map((b) => {
            const badge = buildBadge(b.state)
            const href = buildHref(b.namespace, b.name)
            return (
              <li key={`${b.pr}:${b.namespace}/${b.name}`} className="flex items-center gap-2 text-[12.5px]">
                <StatusBadge kind={badge.kind}>{badge.label}</StatusBadge>
                <a href={href} onClick={go(href)} className="min-w-0 truncate text-content hover:underline" title={`${b.pipeline} · ${b.namespace}/${b.name}`}>{b.name}</a>
                <span className="shrink-0 font-mono text-[11px] text-content-subtle">{b.pr}</span>
                {b.at ? <span className="ml-auto shrink-0 text-[11px] text-content-subtle" title={b.at}>{formatRelative(b.at)}</span> : null}
              </li>
            )
          })}
        </ul>
      ) : <p className="text-[12px] text-content-subtle">No Tekton builds found for {prs.length === 1 ? "this pull request's" : "these pull requests'"} commits.</p>}
    </div>
  )
}
