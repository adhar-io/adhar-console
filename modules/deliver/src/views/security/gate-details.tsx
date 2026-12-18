import { useMemo } from 'react'
import { cn, formatRelative } from '@adhar/utils'
import type { GateView, OriginReport, Waiver } from '../../data/security-api.ts'
import { deadlineLeft, gateFindingRows, gateReasons, LAYER_INFO } from '../../data/security-findings.ts'
import { safeExternalUrl } from '../../data/safe-url.ts'
import { fmtDateTime, SevChip, shortDigest, TD, TH } from './shared.tsx'

const OWNER_TONE: Record<string, string> = {
  Platform: 'bg-sky-50 text-sky-800 dark:bg-sky-500/15 dark:text-sky-200',
  'App team': 'bg-surface-sunken text-content-muted',
}

/** One scanner's verdict and counts, as a line. */
function OriginLine({ name, o }: { name: string; o?: OriginReport }) {
  if (!o) return null
  const v = o.vulnerabilities
  const failing = o.failing.vulnerabilities + o.failing.misconfigurations + o.failing.secrets + o.failing.licenses
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <span className="w-14 font-medium text-content">{name}</span>
      <span className={cn('rounded px-1.5 text-[10px] font-semibold uppercase', o.verdict === 'pass' ? 'bg-emerald-50 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-200' : 'bg-rose-50 text-rose-800 dark:bg-rose-500/15 dark:text-rose-200')}>
        {o.verdict ?? (failing ? 'fail' : 'pass')}
      </span>
      <span className="tabular-nums text-content-muted">
        {v.critical} critical · {v.high} high · {v.medium} medium · {v.low} low
        {o.misconfigurations ? ` · ${o.misconfigurations} misconfig` : ''}
        {o.secrets ? ` · ${o.secrets} secret${o.secrets === 1 ? '' : 's'}` : ''}
        {o.licenses.denied ? ` · ${o.licenses.denied} denied license${o.licenses.denied === 1 ? '' : 's'}` : ''}
      </span>
      {o.waived ? <span className="text-content-subtle">{o.waived} already waived</span> : null}
      <span className={cn('tabular-nums', failing ? 'font-medium text-rose-700 dark:text-rose-300' : 'text-content-subtle')}>{failing} failing</span>
    </div>
  )
}

/**
 * What a reviewer needs to decide a paused scan gate: why it stopped, the
 * failing findings with where each sits and who can fix it, what is new since
 * the previous run, what is already waived, and how long is left.
 */
export function GateDetails({ gate, previous, waivers, compact = false }: { gate: GateView; previous?: GateView; waivers: Waiver[]; compact?: boolean }) {
  const now = Date.now()
  const rows = useMemo(() => gateFindingRows(gate, waivers, previous, now), [gate, waivers, previous]) // eslint-disable-line react-hooks/exhaustive-deps
  const reasons = gateReasons(gate)
  const left = gate.state === 'awaiting' ? deadlineLeft(gate.deadline, now) : undefined
  const r = gate.report
  const total = gate.failingTotal ?? rows.length
  const builderOnly = rows.length > 0 && rows.length >= total && rows.every((f) => f.layer === 'builder' || f.layer === 'base-os')

  return (
    <div className="space-y-3 text-[12px]">
      {!compact ? (
        <div className="grid gap-x-6 gap-y-1 text-content-muted sm:grid-cols-2">
          {gate.repo ? (
            <div>
              Source <span className="font-mono text-content">{gate.repo}</span>
              {gate.revision ? <span className="font-mono"> @ {gate.revision.slice(0, 12)}</span> : null}
            </div>
          ) : null}
          {gate.digest ? <div>Image <span className="font-mono text-content">{shortDigest(gate.digest)}</span></div> : null}
          {r ? (
            <div>
              Policy <span className="text-content">{r.mode ?? 'enforce'}</span>, fails on <span className="text-content">{r.failOnSeverity ?? '—'}</span>
              {r.project ? <> in <span className="text-content">{r.project}</span></> : null}
              {r.waivers != null ? <> · {r.waivers} waiver{r.waivers === 1 ? '' : 's'} in effect</> : null}
            </div>
          ) : null}
          {gate.requestedAt ? (
            <div>
              Review requested {formatRelative(gate.requestedAt)}
              {left ? <span className={cn(left.urgent ? 'font-medium text-rose-700 dark:text-rose-300' : '')}> · {left.text}</span> : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {reasons.length ? (
        <div className="rounded-lg bg-rose-50/60 px-3 py-2 text-rose-900 dark:bg-rose-500/10 dark:text-rose-100">
          <div className="font-medium">Why the gate stopped</div>
          <ul className="mt-0.5 list-disc pl-4">{reasons.map((x) => <li key={x}>{x}</li>)}</ul>
        </div>
      ) : null}

      {!compact && r && (r.image || r.source) ? (
        <div className="space-y-1">
          <OriginLine name="Image" o={r.image} />
          <OriginLine name="Source" o={r.source} />
        </div>
      ) : null}

      {builderOnly ? (
        <p className="rounded-lg border border-sky-200 bg-sky-50/60 px-3 py-2 text-sky-900 dark:border-sky-500/30 dark:bg-sky-500/10 dark:text-sky-100">
          Every failing finding comes from the build platform (buildpack or run-image layers), not from this repository's code or dependencies. The app team cannot fix them; a newer builder will.
        </p>
      ) : null}

      {rows.length ? (
        <div className="overflow-x-auto rounded-lg border border-edge-subtle">
          <table className="w-full min-w-[640px] text-left">
            <thead className="bg-surface-sunken/50">
              <tr>
                <th className={TH}>Finding</th>
                <th className={TH}>Package</th>
                {!compact ? <th className={TH}>Where</th> : null}
                <th className={TH}>Fix</th>
                <th className={TH}>Waiver</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-edge-subtle">
              {rows.map((f) => {
                const info = LAYER_INFO[f.layer]
                const href = safeExternalUrl(f.url)
                return (
                  <tr key={`${f.kind}|${f.id}|${f.pkg ?? ''}|${f.target ?? ''}`}>
                    <td className={TD}>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <SevChip severity={f.severity} />
                        {href
                          ? <a href={href} target="_blank" rel="noopener noreferrer" className="font-mono font-medium text-brand-700 hover:underline dark:text-brand-300">{f.id}</a>
                          : <span className="font-mono font-medium text-content">{f.id}</span>}
                        {f.isNew ? <span className="rounded bg-amber-100 px-1 text-[10px] font-semibold text-amber-900 dark:bg-amber-500/20 dark:text-amber-200">new</span> : null}
                      </div>
                      <div className="mt-0.5 text-[11px] text-content-subtle">{f.kind}{f.origin ? ` · ${f.origin} scan` : ''}</div>
                    </td>
                    <td className={TD}>
                      {f.pkg ? <div className="font-mono text-content">{f.pkg}</div> : <span className="text-content-subtle">—</span>}
                      {f.version ? <div className="font-mono text-[11px] text-content-muted">{f.version}</div> : null}
                    </td>
                    {!compact ? (
                      <td className={TD}>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-content">{info.label}</span>
                          <span className={cn('rounded px-1.5 text-[10px] font-medium', OWNER_TONE[info.owner])}>{info.owner}</span>
                        </div>
                        {f.target ? <div className="mt-0.5 max-w-[22rem] truncate font-mono text-[11px] text-content-subtle" title={f.target}>{f.target}</div> : null}
                      </td>
                    ) : null}
                    <td className={cn(TD, 'max-w-[18rem]')} title={info.hint}>
                      <span className={f.fixed ? 'text-content' : 'text-content-muted'}>{f.fix}</span>
                    </td>
                    <td className={TD}>
                      {f.waiver
                        ? (
                          <span className={f.waiver.status === 'approved' ? 'text-emerald-700 dark:text-emerald-300' : 'text-amber-700 dark:text-amber-300'}>
                            {f.waiver.status === 'approved' ? 'Approved' : 'Requested'} · {f.waiver.scope}
                            <div className="text-[11px] text-content-subtle">until {fmtDateTime(f.waiver.expiresAt)}</div>
                          </span>
                        )
                        : <span className="text-content-subtle">none</span>}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="text-content-subtle">
          {total
            ? `The run did not publish its failing findings (${total} fail the gate). They are listed in the run's scan-gate log and in the vulnerability attestation on the image.`
            : 'The run did not publish a list of findings.'}
        </p>
      )}
      {rows.length && total > rows.length ? (
        <p className="text-[11px] text-content-subtle">
          Showing the {rows.length} most severe of {total} failing findings — the rest are in the run's scan-gate log ({gate.namespace}/{gate.name}).
        </p>
      ) : null}
      {previous ? (
        <p className="text-[11px] text-content-subtle">
          Compared with the previous run {previous.name}{previous.createdAt ? ` (${formatRelative(previous.createdAt)})` : ''}{previous.decision ? `, which was ${previous.decision.value}${previous.decision.by ? ` by ${previous.decision.by}` : ''}` : ''}.
        </p>
      ) : null}
    </div>
  )
}
