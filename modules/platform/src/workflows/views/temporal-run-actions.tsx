import { useState } from 'react'
import { Button, Can, canResource, consoleCheck, CONSOLE_PERMISSIONS, useCan, useToast } from '@adhar/shell-ui'
import { DURABLE_RUN_ACTIONS, DURABLE_RUNS } from '../data/gvr.ts'
import { useWorkflowCluster } from '../data/hooks.ts'
import { actOnRun, describeRequest, type RequestObject, type RunAction, type RunRefLite, type RunStart, startDurableRun } from '../data/requests.ts'
import type { TemporalRun } from '../data/temporal.ts'
import { ResetDialog } from './reset-dialog.tsx'
import { TypedConfirm } from './run-actions.tsx'
import { type SignalDecl, SignalDialog } from './signal-dialog.tsx'

/**
 * A Temporal run's header actions (design 0029 §8.7). Each creates a request
 * object through the gateway AS THE USER and then follows its status — the
 * interpreter, not the console, decides; a refusal is shown with its reason.
 * Cancel is the default way to stop (compensation and onExit run). Terminate
 * and Reset sit under "More", need typed confirmation and `workflowsAdmin`
 * (P5 also limits them in prod), and Terminate is never offered on a run that
 * delegated a game day.
 */

export interface TemporalActionContext {
  run: TemporalRun
  /** Signals the run declares (snapshot `spec.signals`, or the worker catalogue). */
  signals: SignalDecl[]
  waitingSignals?: string[]
  /** How to start the same run again, when it can be read back (snapshot, or start input). */
  retry?: RunStart
  /** The run delegated a game day (INV-8): never terminate it. */
  gameDay?: boolean
  /** Reset to this History event (chosen in the History tab). */
  resetEventId?: number
  onSettled?(): void
  onStarted?(created: RequestObject): void
}

export function TemporalRunActions({ run, signals, waitingSignals, retry, gameDay, resetEventId, onSettled, onStarted }: TemporalActionContext) {
  const { cluster } = useWorkflowCluster()
  const toast = useToast()
  const admin = useCan(consoleCheck(CONSOLE_PERMISSIONS.workflowsAdmin))
  const [busy, setBusy] = useState<string | null>(null)
  const [dialog, setDialog] = useState<null | 'signal' | 'reset' | 'terminate' | 'cancel'>(null)
  const [more, setMore] = useState(false)
  const ref: RunRefLite = { scope: run.scope, workflowId: run.workflowId, runId: run.runId }
  const running = run.status === 'Running'
  const failed = run.status === 'Failed' || run.status === 'TimedOut' || run.status === 'Terminated'
  const createAction = canResource(DURABLE_RUN_ACTIONS, 'create', { namespace: run.namespace })

  const act = async (key: string, a: RunAction, reason?: string) => {
    setBusy(key)
    try {
      const req = await actOnRun(run.namespace, ref, a, reason, { cluster })
      const d = describeRequest(req.status)
      if (d.tone === 'refused') toast.error(`Could not ${key} ${run.workflowId}`, { description: d.text })
      else toast.success(`${key[0].toUpperCase()}${key.slice(1)} requested`, { description: d.tone === 'ok' ? `${run.workflowId} · recorded as you` : d.text })
      onSettled?.()
    } catch (e) {
      toast.error(`Could not ${key} ${run.workflowId}`, { description: e instanceof Error ? e.message : String(e) })
    } finally {
      setBusy(null)
    }
  }

  const again = async () => {
    if (!retry) return
    setBusy('retry')
    try {
      const req = await startDurableRun(run.namespace, retry, { cluster })
      const d = describeRequest(req.status)
      if (d.tone === 'refused') toast.error('Could not start the run again', { description: d.text })
      else {
        toast.success('Started again with the same input', { description: req.status?.workflowId ?? d.text })
        onStarted?.(req)
      }
    } catch (e) {
      toast.error('Could not start the run again', { description: e instanceof Error ? e.message : String(e) })
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {running ? (
        <Can check={createAction}>
          <Button size="sm" variant="secondary" loading={busy === 'cancel'} onClick={() => setDialog('cancel')}>Cancel run</Button>
          {signals.length ? <Button size="sm" variant="ghost" loading={busy === 'signal'} onClick={() => setDialog('signal')}>Signal…</Button> : null}
        </Can>
      ) : null}
      {!running && retry ? (
        <Can check={canResource(DURABLE_RUNS, 'create', { namespace: run.namespace })}>
          <Button size="sm" variant={failed ? 'secondary' : 'ghost'} loading={busy === 'retry'} onClick={again}>{failed ? 'Retry' : 'Run again'}</Button>
        </Can>
      ) : null}
      {admin ? (
        <Can check={createAction}>
          <Button size="sm" variant="ghost" aria-expanded={more} onClick={() => setMore(!more)}>More ▾</Button>
          {more ? (
            <span className="flex gap-1.5">
              {running && !gameDay ? <Button size="sm" variant="ghost" className="text-rose-600 dark:text-rose-400" onClick={() => setDialog('terminate')}>Terminate…</Button> : null}
              <Button size="sm" variant="ghost" className="text-rose-600 dark:text-rose-400" onClick={() => setDialog('reset')}>Reset…</Button>
            </span>
          ) : null}
        </Can>
      ) : null}

      {dialog === 'cancel' ? (
        <TypedConfirm
          title={`Cancel ${run.workflowId}?`}
          body="Cancel is graceful: compensation and the workflow's onExit still run."
          name={run.workflowId}
          action="Cancel run"
          onClose={() => setDialog(null)}
          onConfirm={() => {
            setDialog(null)
            void act('cancel', { action: 'cancel' })
          }}
        />
      ) : null}
      {dialog === 'terminate' ? (
        <TypedConfirm
          title={`Terminate ${run.workflowId}?`}
          body="Terminate stops the run at once: no cleanup, no compensation, no onExit. Cancel is the safe way to end a run."
          name={run.workflowId}
          action="Terminate"
          onClose={() => setDialog(null)}
          onConfirm={() => {
            setDialog(null)
            void act('terminate', { action: 'terminate' })
          }}
        />
      ) : null}
      {dialog === 'reset' ? (
        <ResetDialog
          workflowId={run.workflowId}
          initialEventId={resetEventId}
          onClose={() => setDialog(null)}
          onConfirm={(choice, reason) => {
            setDialog(null)
            void act('reset', choice, reason)
          }}
        />
      ) : null}
      {dialog === 'signal' ? (
        <SignalDialog
          signals={signals}
          waiting={waitingSignals}
          onClose={() => setDialog(null)}
          onSend={(name, payload) => {
            setDialog(null)
            void act('signal', { action: 'signal', name, payload })
          }}
        />
      ) : null}
    </div>
  )
}
