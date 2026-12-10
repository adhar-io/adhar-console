import { useMemo } from 'react'
import { Button, Modal } from '@adhar/shell-ui'
import { cn } from '@adhar/utils'
import type { WfDoc } from '../model/doc.ts'
import { type ConvertTarget, convertDocument, type DocumentConversion } from '../model/temporal/convert.ts'
import type { GoDiagnostic } from '../model/temporal/validate.ts'

/**
 * Convert Argo ⇄ Durable (design 0029 §7.2, §8.4; T3-C3). The rules are the
 * CLI's (`model/temporal/convert.ts`, a port of adhar `durable/convert.go`):
 * the common subset converts WITHOUT CHANGE — the YAML is edited, not
 * regenerated, so the diff shows the few lines that change — and nothing is
 * dropped:
 *
 *   - a field the target cannot run is REFUSED by path, with the reason, and
 *     Convert is not offered until it is removed (by the person, in the YAML
 *     or the inspector);
 *   - an Argo `when` is refused, not translated (CEL is different on purpose);
 *   - a field borrowed with a stated difference converts and is listed;
 *   - what converts but the durable validator would still refuse is shown as
 *     a warning: it can be fixed on the canvas afterwards.
 *
 * Applying replaces the editor's text as ONE undo step.
 */

export interface ConversionView {
  conversion: DocumentConversion
  /** Convert may be applied: nothing blocks it and nothing is refused. */
  canApply: boolean
  /** The lines the conversion changes (`-` before, `+` after), in order. */
  diff: Array<{ sign: '-' | '+'; line: string }>
}

/** The lines `a` and `b` do not share, by a longest-common-subsequence walk (documents are small). */
export function lineDiff(a: string, b: string): Array<{ sign: '-' | '+'; line: string }> {
  const x = a.split('\n')
  const y = b.split('\n')
  const n = x.length
  const m = y.length
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) lcs[i][j] = x[i] === y[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
  }
  const out: Array<{ sign: '-' | '+'; line: string }> = []
  let i = 0
  let j = 0
  while (i < n || j < m) {
    if (i < n && j < m && x[i] === y[j]) {
      i++
      j++
    } else if (i < n && (j === m || lcs[i + 1][j] >= lcs[i][j + 1])) out.push({ sign: '-', line: x[i++] })
    else out.push({ sign: '+', line: y[j++] })
  }
  return out
}

export function conversionView(doc: WfDoc, to: ConvertTarget): ConversionView {
  const conversion = convertDocument(doc, to)
  const canApply = !conversion.blocked && conversion.text !== undefined && conversion.report.refused.length === 0
  return { conversion, canApply, diff: conversion.text === undefined ? [] : lineDiff(doc.source, conversion.text) }
}

const TARGET_LABEL: Record<ConvertTarget, string> = { temporal: 'a DurableWorkflow (Temporal)', argo: 'an Argo WorkflowTemplate' }

function List({ title, items, tone }: { title: string; items: readonly GoDiagnostic[]; tone: 'refused' | 'invalid' | 'note' }) {
  if (!items.length) return null
  return (
    <section aria-label={title} className="space-y-1">
      <h3 className="text-xs font-semibold text-content">{title}</h3>
      <ul className="space-y-1">
        {items.map((d) => (
          <li
            key={`${d.path}:${d.message}`}
            className={cn('rounded-md px-2 py-1 text-[11px]', tone === 'refused' ? 'bg-rose-500/10 text-rose-700 dark:text-rose-300' : tone === 'invalid' ? 'bg-amber-500/10 text-amber-800 dark:text-amber-300' : 'bg-surface-sunken text-content-muted')}
          >
            {d.path ? <span className="font-mono">{d.path}: </span> : null}
            {d.message}
          </li>
        ))}
      </ul>
    </section>
  )
}

export interface ConvertDialogProps {
  doc: WfDoc
  to: ConvertTarget
  onApply(text: string): void
  onCancel(): void
}

export function ConvertPanel({ doc, to, onApply, onCancel }: ConvertDialogProps) {
  const view = useMemo(() => conversionView(doc, to), [doc, to])
  const { conversion: c } = view
  return (
    <div className="space-y-3 text-xs">
      {c.blocked ? <p role="alert" className="rounded-md bg-rose-500/10 px-3 py-2 text-rose-700 dark:text-rose-300">{c.blocked}</p> : (
        <>
          {c.report.refused.length ? (
            <p role="alert" className="rounded-md bg-rose-500/10 px-3 py-2 text-rose-700 dark:text-rose-300">
              {c.report.refused.length} field{c.report.refused.length === 1 ? '' : 's'} cannot be converted. Nothing is dropped for you: remove {c.report.refused.length === 1 ? 'it' : 'them'} (or rewrite {c.report.refused.length === 1 ? 'it' : 'them'}), then convert.
            </p>
          ) : <p role="status" className="text-content-muted">Everything else converts unchanged; only these lines change.</p>}
          <List title="Refused" items={c.report.refused} tone="refused" />
          <List title="Converts, but the durable engine would refuse it as it is" items={c.report.invalid} tone="invalid" />
          <List title="Converts, with a stated difference" items={c.report.notes} tone="note" />
          {view.diff.length ? (
            <section aria-label="What changes" className="space-y-1">
              <h3 className="text-xs font-semibold text-content">What changes</h3>
              <pre className="max-h-48 overflow-auto rounded-lg bg-surface-sunken p-2 font-mono text-[11px]">
                {view.diff.map((l, i) => <div key={i} className={l.sign === '+' ? 'text-emerald-700 dark:text-emerald-300' : 'text-rose-700 dark:text-rose-300'}>{l.sign} {l.line}</div>)}
              </pre>
            </section>
          ) : null}
        </>
      )}
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>
        <Button size="sm" disabled={!view.canApply} onClick={() => view.canApply && onApply(c.text!)}>Convert</Button>
      </div>
    </div>
  )
}

export function ConvertDialog(props: ConvertDialogProps) {
  return (
    <Modal open onClose={props.onCancel} width="lg" title={`Convert to ${TARGET_LABEL[props.to]}`} description="The common subset converts unchanged; what the other engine cannot run is refused, never dropped.">
      <ConvertPanel {...props} />
    </Modal>
  )
}
