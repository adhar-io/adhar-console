import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Badge, Button, type Column, DataTable, EmptyState, Field, Input, Modal, PageActions, Select, Tabs, Textarea, useToast, useToolPublicUrl, IconPlus } from '@adhar/shell-ui'
import { formatRelative } from '@adhar/utils'
import type { Capabilities } from '../data/api.ts'
import { LABEL, WORKFLOW_EVENT_BINDINGS } from '../data/gvr.ts'
import { type Scope, ScopeWatches, useInvalidateWorkflows, useRuns, useTemplates, useWorkflowCluster } from '../data/hooks.ts'
import type { Workflow } from '../data/nodes.ts'
import type { ScopeNamespace } from '../data/scope.ts'
import {
  createSubscription,
  createWebhook,
  curlExample,
  emptyTriggerForm,
  firingsSelector,
  getWebhookToken,
  listTriggers,
  rotateWebhook,
  testWebhook,
  type TriggerForm,
  triggerFormErrors,
  type TriggerRow,
  webhookUrl,
  writableNamespaces,
} from '../data/triggers.ts'
import { ErrorNote, Loading, ScopeLine, tabIcon } from './common.tsx'

/**
 * Workflows → Triggers (`?section=workflow-triggers`, design 0026 §6.9,
 * §7.2–§7.3; W4-C2). Webhooks (a binding + a sender ServiceAccount whose
 * token is the credential), platform-event subscriptions (a binding on the
 * relay's `adhar-bus` discriminator), the runs triggers started, and a way to
 * the schedules. Created in dev and test only: production is publish-only, so
 * the forms do not offer a production namespace and the BFF refuses one.
 */

type Tab = 'webhooks' | 'events' | 'firings'

export function TriggersPage({ scope, caps, onOpenRun, onOpenSchedules }: { scope: Scope; caps: Capabilities; onOpenRun(w: Workflow): void; onOpenSchedules(): void }) {
  const { cluster, key } = useWorkflowCluster()
  const [tab, setTab] = useState<Tab>('webhooks')
  const [creating, setCreating] = useState<'webhook' | 'bus' | null>(null)
  const queryKey = ['workflows', 'triggers', key, scope.key]
  const q = useQuery({
    queryKey,
    queryFn: () => listTriggers({ namespaces: scope.namespaces.map((n) => n.namespace), cluster, only: scope.only }),
    enabled: caps.installed && scope.ready,
    staleTime: 15_000,
  })
  const writable = writableNamespaces(scope.namespaces)
  if (!caps.installed) return <EmptyState title="Argo Workflows is not installed" description="Triggers start Argo templates; this cluster runs no Argo Workflows." />
  const rows = q.data?.items ?? []
  return (
    <div className="space-y-3">
      <p className="text-xs text-content-muted">A trigger starts a saved template without a person. In production, triggers are published through Git; here they are created in dev and test.</p>
      <PageActions>
        <Button variant="secondary" onClick={onOpenSchedules}>Schedules</Button>
        <Button variant="secondary" disabled={!writable.length} title={writable.length ? undefined : 'No dev or test namespace in scope'} onClick={() => setCreating('bus')}>Subscribe to a platform event</Button>
        <Button leading={<IconPlus />} variant="primary" disabled={!writable.length} title={writable.length ? undefined : 'No dev or test namespace in scope'} onClick={() => setCreating('webhook')}>New webhook</Button>
      </PageActions>
      <ScopeWatches gvr={WORKFLOW_EVENT_BINDINGS} mode={q.data?.mode} namespaces={scope.namespaces.map((n) => n.namespace)} denied={q.data?.denied} queryKeys={[queryKey]} throttleMs={5_000} />
      <ScopeLine scope={scope} mode={q.data?.mode} denied={q.data?.denied} />
      <Tabs<Tab>
        tabs={[
          { id: 'webhooks', label: `Webhooks${q.data ? ` (${rows.filter((r) => r.kind !== 'bus').length})` : ''}`, icon: tabIcon('webhooks') },
          { id: 'events', label: `Platform events${q.data ? ` (${rows.filter((r) => r.kind === 'bus').length})` : ''}`, icon: tabIcon('events') },
          { id: 'firings', label: 'Recent firings', icon: tabIcon('firings') },
        ]}
        value={tab}
        onChange={setTab}
        ariaLabel="Trigger views"
      >
        {() => (
          <div className="pt-3">
            {tab === 'firings' ? <Firings scope={scope} onOpenRun={onOpenRun} /> : q.isLoading ? <Loading label="Reading triggers…" /> : q.error ? <ErrorNote title="Could not read triggers" error={q.error} /> : (
              <TriggerTable rows={rows.filter((r) => (tab === 'events' ? r.kind === 'bus' : r.kind !== 'bus'))} kind={tab === 'events' ? 'bus' : 'webhook'} prodNamespaces={new Set(scope.namespaces.filter((n) => n.tier === 'prod').map((n) => n.namespace))} />
            )}
          </div>
        )}
      </Tabs>
      {creating ? <CreateTriggerDialog kind={creating} scope={scope} namespaces={writable} onClose={() => setCreating(null)} /> : null}
    </div>
  )
}

function TriggerTable({ rows, kind, prodNamespaces }: { rows: TriggerRow[]; kind: 'webhook' | 'bus'; prodNamespaces: Set<string> }) {
  const [token, setToken] = useState<TriggerRow | null>(null)
  const [testing, setTesting] = useState<TriggerRow | null>(null)
  if (!rows.length) {
    return kind === 'bus'
      ? <EmptyState title="No platform-event subscriptions" description="A subscription starts a template when the platform publishes an event — a package synced, a promotion finished. The platform relay delivers the events." />
      : <EmptyState title="No webhooks" description="A webhook gives an outside system (a Git host, a monitoring tool) a URL and a token that start one template." />
  }
  const columns: Column<TriggerRow>[] = [
    {
      key: 'name',
      header: kind === 'bus' ? 'Subscription' : 'Webhook',
      pinned: true,
      cell: (r) => (
        <span className="flex items-center gap-2">
          <span className="font-mono text-[13px] text-content">{r.name}</span>
          {r.kind === 'other' ? <span title="Made by hand: shown, not managed here"><Badge tone="slate">hand-made</Badge></span> : null}
        </span>
      ),
      value: (r) => r.name,
    },
    ...(kind === 'bus'
      ? ([
        { key: 'type', header: 'Event', cell: (r: TriggerRow) => <span className="font-mono text-xs text-content">{r.eventType ?? '—'}</span>, value: (r: TriggerRow) => r.eventType ?? '' },
        { key: 'subject', header: 'Subject', cell: (r: TriggerRow) => <span className="font-mono text-xs text-content-muted">{r.subject ?? 'any'}</span>, value: (r: TriggerRow) => r.subject ?? '' },
      ] satisfies Column<TriggerRow>[])
      : []),
    { key: 'template', header: 'Starts', cell: (r) => <span className="font-mono text-xs text-content-muted">{r.template ?? '—'}</span>, value: (r) => r.template ?? '' },
    { key: 'parameters', header: 'Parameters', cell: (r) => <span className="font-mono text-[11px] text-content-muted">{r.parameters.join(', ') || '—'}</span>, value: (r) => r.parameters.join(' '), defaultHidden: kind === 'bus' },
    { key: 'selector', header: 'Selector', cell: (r) => <span className="font-mono text-[11px] text-content-subtle">{r.selector}</span>, value: (r) => r.selector, defaultHidden: true },
    { key: 'namespace', header: 'Namespace', cell: (r) => <span className="text-xs text-content-muted">{r.namespace}</span>, value: (r) => r.namespace },
    { key: 'created', header: 'Created', cell: (r) => <span className="text-xs text-content-muted">{r.created ? formatRelative(r.created) : '—'}</span>, value: (r) => r.created ?? '' },
    ...(kind === 'webhook'
      ? ([{
        key: 'actions',
        header: '',
        sortable: false,
        filter: false,
        cell: (r: TriggerRow) => (r.kind === 'webhook' ? <WebhookActions row={r} prod={prodNamespaces.has(r.namespace)} onToken={() => setToken(r)} onTest={() => setTesting(r)} /> : null),
        value: () => '',
      }] satisfies Column<TriggerRow>[])
      : []),
  ]
  return (
    <>
      <DataTable rows={rows} columns={columns} rowKey={(r) => `${r.namespace}/${r.name}`} tableId={`workflow-triggers-${kind}`} dense defaultSort={{ key: 'name', dir: 'asc' }} />
      {token ? <TokenDialog namespace={token.namespace} name={token.name} onClose={() => setToken(null)} /> : null}
      {testing ? <TestEventDialog row={testing} onClose={() => setTesting(null)} /> : null}
    </>
  )
}

function WebhookActions({ row, prod, onToken, onTest }: { row: TriggerRow; prod: boolean; onToken(): void; onTest(): void }) {
  const { cluster } = useWorkflowCluster()
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  return (
    <span className="flex justify-end gap-1" onClick={(e) => e.stopPropagation()}>
      <Button size="xs" variant="secondary" onClick={onToken}>Token</Button>
      <Button size="xs" variant="secondary" onClick={onTest}>Send test event</Button>
      <Button
        size="xs"
        variant="secondary"
        disabled={busy || prod}
        title={prod ? 'Production triggers come from Git: rotate this one with adhar workflow trigger rotate' : 'Delete the token Secret and mint a new one: the old token stops working at once'}
        onClick={async () => {
          if (!globalThis.confirm?.(`Rotate the token of ${row.namespace}/${row.name}? Senders using the old token are refused from now on.`)) return
          setBusy(true)
          try {
            await rotateWebhook(row.namespace, row.name, cluster)
            toast.success(`Rotated. Read the new token with Token once the API server has minted it.`)
          } catch (e) {
            toast.error(e instanceof Error ? e.message : String(e))
          } finally {
            setBusy(false)
          }
        }}
      >
        Rotate
      </Button>
    </span>
  )
}

/** The token, fetched when asked and held only in this dialog's state: never cached, never logged. */
function TokenDialog({ namespace, name, onClose }: { namespace: string; name: string; onClose(): void }) {
  const { cluster } = useWorkflowCluster()
  const argoUi = useToolPublicUrl('argo-workflows')
  const [state, setState] = useState<{ token?: string; error?: string; loading?: boolean }>({})
  return (
    <Modal open onClose={onClose} width="lg" title={`Token of ${namespace}/${name}`} description="The sender presents this token. Copy it into the sender's secret store now: this page does not keep it.">
      <TokenReveal
        url={webhookUrl(argoUi, namespace, name)}
        eventPath={`/api/v1/events/${namespace}/${name}`}
        token={state.token}
        error={state.error}
        loading={state.loading}
        onReveal={async () => {
          setState({ loading: true })
          try {
            const t = await getWebhookToken(namespace, name, cluster)
            setState({ token: t.token })
          } catch (e) {
            setState({ error: e instanceof Error ? e.message : String(e) })
          }
        }}
      />
    </Modal>
  )
}

/** Pure, for tests: the URL, the paste-ready request, the scope warning, and the token once revealed. */
export function TokenReveal({ url, eventPath, token, error, loading, onReveal }: { url: string | null; eventPath: string; token?: string; error?: string; loading?: boolean; onReveal(): void }) {
  return (
    <div className="space-y-3 text-sm">
      <Field label="URL" hint={url ? undefined : 'argo-server has no public address here; senders inside the cluster post to argo-server at this path'}>
        <Input aria-label="Webhook URL" readOnly className="font-mono" value={url ?? eventPath} />
      </Field>
      <p role="note" className="rounded-md bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
        Argo checks the token's right to submit in this namespace, not which binding it names: a token can start any template in its namespace whose binding matches the event. Give each sender its own webhook, and rotate a token that leaks.
      </p>
      {token ? (
        <Field label="Token" hint="Shown once. Closing this dialog forgets it.">
          <Textarea aria-label="Webhook token" readOnly rows={3} className="font-mono text-[11px]" value={token} />
        </Field>
      ) : (
        <Button size="sm" onClick={onReveal} disabled={loading}>{loading ? 'Reading…' : 'Reveal token'}</Button>
      )}
      {error ? <p role="alert" className="text-xs text-rose-600">{error}</p> : null}
      <Field label="A sender's request">
        <Textarea aria-label="Example request" readOnly rows={4} className="font-mono text-[11px]" value={curlExample(url ?? eventPath)} />
      </Field>
    </div>
  )
}

function TestEventDialog({ row, onClose }: { row: TriggerRow; onClose(): void }) {
  const { cluster } = useWorkflowCluster()
  const toast = useToast()
  const refresh = useInvalidateWorkflows()
  const [text, setText] = useState('{\n  "ref": "refs/heads/main"\n}')
  const [busy, setBusy] = useState(false)
  let payload: unknown
  let parseError: string | null = null
  try {
    payload = JSON.parse(text)
  } catch (e) {
    parseError = e instanceof Error ? e.message : String(e)
  }
  return (
    <Modal open onClose={onClose} width="lg" title={`Send a test event to ${row.namespace}/${row.name}`} description="Posted to argo-server exactly as a sender would, as you. If the binding's selector matches, a run starts; it appears under Recent firings.">
      <div className="space-y-3">
        <Field label="Payload (JSON)" error={parseError ?? undefined}>
          <Textarea aria-label="Payload" rows={8} className="font-mono text-xs" value={text} onChange={(e) => setText(e.currentTarget.value)} />
        </Field>
        <p className="font-mono text-[11px] text-content-subtle">{row.selector}</p>
        <div className="flex justify-end gap-2">
          <Button size="sm" variant="secondary" onClick={onClose}>Close</Button>
          <Button
            size="sm"
            disabled={busy || parseError !== null}
            onClick={async () => {
              setBusy(true)
              try {
                await testWebhook(row.namespace, row.name, payload, cluster)
                toast.success('Accepted. A run starts if the selector matched.')
                refresh()
              } catch (e) {
                toast.error(e instanceof Error ? e.message : String(e))
              } finally {
                setBusy(false)
              }
            }}
          >
            Send
          </Button>
        </div>
      </div>
    </Modal>
  )
}

function Firings({ scope, onOpenRun }: { scope: Scope; onOpenRun(w: Workflow): void }) {
  const runs = useRuns(scope, firingsSelector())
  if (runs.isLoading) return <Loading label="Reading runs…" />
  if (runs.error) return <ErrorNote title="Could not read runs" error={runs.error} />
  const items = runs.data?.items ?? []
  if (!items.length) return <EmptyState title="No runs started by a trigger" description="Runs a trigger started carry its name; finished runs past their TTL are in History." />
  return (
    <ul className="divide-y divide-edge-subtle text-xs">
      {items.slice(0, 100).map((w) => (
        <li key={`${w.metadata.namespace}/${w.metadata.name}`} className="flex items-center gap-3 py-1.5">
          <button type="button" className="font-mono text-brand-700 hover:underline dark:text-brand-300" onClick={() => onOpenRun(w)}>{w.metadata.name}</button>
          <span className="text-content-muted">by {w.metadata.labels?.[LABEL.eventBinding]}</span>
          <span className="text-content-muted">{w.metadata.labels?.[LABEL.phase] ?? w.status?.phase ?? 'Pending'}</span>
          <span className="text-content-subtle">{w.metadata.namespace}{w.metadata.creationTimestamp ? ` · ${formatRelative(w.metadata.creationTimestamp)}` : ''}</span>
        </li>
      ))}
    </ul>
  )
}

/** The create form's fields. Pure, for tests. */
export function TriggerFormFields({ kind, form, onChange, namespace, onNamespace, namespaces, templates }: {
  kind: 'webhook' | 'bus'
  form: TriggerForm
  onChange(f: TriggerForm): void
  namespace: string
  onNamespace(ns: string): void
  namespaces: ScopeNamespace[]
  templates: string[]
}) {
  const set = <K extends keyof TriggerForm>(k: K, v: TriggerForm[K]) => onChange({ ...form, [k]: v })
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-3">
        <Field label="Name" hint="at most 49 characters">
          <Input aria-label="Name" value={form.name} onChange={(e) => set('name', e.currentTarget.value.trim())} />
        </Field>
        <Field label="Namespace" hint="dev and test only">
          <Select aria-label="Namespace" value={namespace} onChange={(e) => onNamespace(e.currentTarget.value)} options={namespaces.map((n) => ({ value: n.namespace, label: n.environment ? `${n.namespace} (${n.environment})` : n.namespace }))} />
        </Field>
      </div>
      <Field label="Template it starts">
        <Input aria-label="Template" list="trigger-templates" value={form.template} onChange={(e) => set('template', e.currentTarget.value.trim())} />
      </Field>
      <datalist id="trigger-templates">{templates.map((t) => <option key={t} value={t} />)}</datalist>
      <label className="flex items-center gap-2 text-xs text-content-muted">
        <input type="checkbox" checked={form.clusterTemplate} onChange={(e) => set('clusterTemplate', e.currentTarget.checked)} />
        It is a cluster template
      </label>
      {kind === 'bus' ? (
        <div className="grid grid-cols-2 gap-3">
          <Field label="Event type" hint="io.adhar.<domain>.<object>.<verb>">
            <Input aria-label="Event type" className="font-mono" value={form.eventType} onChange={(e) => set('eventType', e.currentTarget.value.trim())} />
          </Field>
          <Field label="Subject" hint="optional: one object, e.g. shop/checkout-prod">
            <Input aria-label="Subject" className="font-mono" value={form.subject} onChange={(e) => set('subject', e.currentTarget.value.trim())} />
          </Field>
        </div>
      ) : null}
      <Field label="Also require" hint={kind === 'bus' ? 'optional expression over payload.data' : 'optional expression over payload and metadata, e.g. payload.ref == "refs/heads/main"'}>
        <Input aria-label="Selector" className="font-mono" value={form.selector} onChange={(e) => set('selector', e.currentTarget.value)} />
      </Field>
      <Field label="Parameters" hint="one per line: name=event field, e.g. commit=payload.after">
        <Textarea aria-label="Parameters" rows={3} className="font-mono text-xs" value={form.parameters} onChange={(e) => set('parameters', e.currentTarget.value)} />
      </Field>
    </div>
  )
}

function CreateTriggerDialog({ kind, scope, namespaces, onClose }: { kind: 'webhook' | 'bus'; scope: Scope; namespaces: ScopeNamespace[]; onClose(): void }) {
  const { cluster } = useWorkflowCluster()
  const toast = useToast()
  const refresh = useInvalidateWorkflows()
  const t = useTemplates(scope)
  const [form, setForm] = useState<TriggerForm>(emptyTriggerForm)
  const [namespace, setNamespace] = useState(namespaces[0]?.namespace ?? '')
  const [busy, setBusy] = useState(false)
  const [created, setCreated] = useState<{ namespace: string; name: string } | null>(null)
  const templates = useMemo(() => {
    const own = (t.data?.wts.items ?? []).filter((x) => x.metadata.namespace === namespace).map((x) => x.metadata.name)
    const cluster = (t.data?.cwts.items ?? []).map((x) => x.metadata.name)
    return form.clusterTemplate ? cluster : own
  }, [t.data, namespace, form.clusterTemplate])
  const errors = triggerFormErrors(form, kind)
  if (created) return <TokenDialog namespace={created.namespace} name={created.name} onClose={onClose} />
  return (
    <Modal
      open
      onClose={onClose}
      width="lg"
      title={kind === 'bus' ? 'Subscribe to a platform event' : 'New webhook'}
      description={kind === 'bus' ? 'A binding on the platform relay: when the platform publishes a matching event, the template runs in this namespace.' : 'A binding plus a sender ServiceAccount whose token is the credential. Created as you; your access decides whether it can be.'}
    >
      <div className="space-y-4">
        <TriggerFormFields kind={kind} form={form} onChange={setForm} namespace={namespace} onNamespace={setNamespace} namespaces={namespaces} templates={templates} />
        {errors.length && form.name ? <ul role="alert" className="list-disc pl-5 text-xs text-rose-600">{errors.map((e) => <li key={e}>{e}</li>)}</ul> : null}
        <div className="flex justify-end gap-2">
          <Button size="sm" variant="secondary" onClick={onClose}>Cancel</Button>
          <Button
            size="sm"
            disabled={busy || errors.length > 0 || !namespace}
            onClick={async () => {
              setBusy(true)
              try {
                const r = kind === 'bus' ? await createSubscription(namespace, form, cluster) : await createWebhook(namespace, form, cluster)
                refresh()
                if (kind === 'webhook') setCreated({ namespace: r.namespace, name: r.name })
                else {
                  toast.success(`Subscribed ${r.namespace}/${r.name}.`)
                  onClose()
                }
              } catch (e) {
                toast.error(e instanceof Error ? e.message : String(e))
              } finally {
                setBusy(false)
              }
            }}
          >
            {busy ? 'Creating…' : 'Create'}
          </Button>
        </div>
      </div>
    </Modal>
  )
}
