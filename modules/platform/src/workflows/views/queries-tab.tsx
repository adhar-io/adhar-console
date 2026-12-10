import { useState } from 'react'
import { Button, EmptyState, Select } from '@adhar/shell-ui'
import { queryTemporalRun, type TemporalRunRef } from '../data/temporal.ts'

/**
 * The Queries tab (design 0029 §8.7): `adhar.state` for interpreter runs, the
 * DECLARED queries of a code-first type (the DurableWorker catalogue), run as
 * the user, on demand. The BFF refuses any other name.
 */

export function QueriesTab({ runRef, queries }: { runRef: Omit<TemporalRunRef, 'engine'>; queries: string[] }) {
  const [name, setName] = useState(queries[0] ?? '')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null)
  if (!queries.length) {
    return <EmptyState compact title="No queries declared" description="This workflow type declares no queries in its DurableWorker catalogue, so the console offers none." />
  }
  const run = async () => {
    setBusy(true)
    try {
      const v = await queryTemporalRun(runRef, name)
      setResult({ ok: true, text: JSON.stringify(v, null, 2) })
    } catch (e) {
      setResult({ ok: false, text: e instanceof Error ? e.message : String(e) })
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <Select value={name} onChange={(e) => setName(e.currentTarget.value)} aria-label="Query" className="max-w-xs">
          {queries.map((q) => <option key={q} value={q}>{q}</option>)}
        </Select>
        <Button size="sm" loading={busy} onClick={run}>Run query</Button>
        <span className="text-xs text-content-subtle">Runs as you, against the live run.</span>
      </div>
      {result ? (
        <pre className={result.ok ? 'max-h-[28rem] overflow-auto rounded-xl border border-edge-default bg-surface-raised p-3 font-mono text-[11px] text-content-muted' : 'rounded-xl border border-rose-500/40 bg-rose-500/5 p-3 text-xs text-rose-700 dark:text-rose-300'}>{result.text}</pre>
      ) : null}
    </div>
  )
}
