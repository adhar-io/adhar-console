import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { AutomationEvent, AutomationStatus, DryRunResult, RuleRow, RunRecord, RunStatus, TriggerType } from './platform-rules-model.ts'

/**
 * `/api/automation/*` from the browser, and the TanStack hooks over it. The
 * server decides everything that matters (who may save, as whom a rule acts);
 * these only carry requests and say what the server said.
 */

const BASE = '/api/automation'

export class AutomationApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
  }
}

async function call<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    method: init.method ?? 'GET',
    credentials: 'same-origin',
    headers: { accept: 'application/json', ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  })
  const body = await res.json().catch(() => null) as ({ error?: string; detail?: string } & T) | null
  if (!res.ok) throw new AutomationApiError(res.status, body?.error ?? 'error', body?.detail ?? `The console answered HTTP ${res.status}.`)
  return body as T
}

export const automationKeys = {
  all: ['automation'] as const,
  status: ['automation', 'status'] as const,
  rules: ['automation', 'rules'] as const,
  runs: (q: object) => ['automation', 'runs', q] as const,
  run: (id: string) => ['automation', 'run', id] as const,
  events: (type?: string) => ['automation', 'events', type ?? ''] as const,
}

export function useAutomationStatus() {
  return useQuery({ queryKey: automationKeys.status, queryFn: () => call<AutomationStatus>('/status'), staleTime: 60_000 })
}

export function useRules() {
  return useQuery({ queryKey: automationKeys.rules, queryFn: () => call<{ items: RuleRow[] }>('/rules'), staleTime: 15_000 })
}

export function useRuns(q: { rule?: string; status?: RunStatus; limit?: number; offset?: number }) {
  const params = new URLSearchParams()
  if (q.rule) params.set('rule', q.rule)
  if (q.status) params.set('status', q.status)
  params.set('limit', String(q.limit ?? 50))
  params.set('offset', String(q.offset ?? 0))
  return useQuery({
    queryKey: automationKeys.runs(q),
    queryFn: () => call<{ items: RunRecord[]; total: number }>(`/runs?${params}`),
    staleTime: 10_000,
    refetchInterval: 30_000,
  })
}

export function useRun(id: string | undefined) {
  return useQuery({ queryKey: automationKeys.run(id ?? ''), queryFn: () => call<RunRecord>(`/runs/${encodeURIComponent(id!)}`), enabled: Boolean(id) })
}

export function useRecentEvents(type: TriggerType | undefined, enabled = true) {
  const q = new URLSearchParams({ limit: '30', ...(type ? { type } : {}) })
  return useQuery({
    queryKey: automationKeys.events(type),
    queryFn: () => call<{ items: Array<{ docId: string; event: AutomationEvent }> }>(`/events?${q}`),
    enabled,
    staleTime: 15_000,
  })
}

/** Workflow templates a namespace offers the signed-in person (their own list access applies). */
export function useNamespaceTemplates(namespace: string) {
  const ns = namespace.trim()
  return useQuery({
    queryKey: ['automation', 'templates', ns],
    enabled: /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(ns),
    staleTime: 60_000,
    retry: false,
    queryFn: async () => {
      const res = await fetch(`/api/k8s/apis/argoproj.io/v1alpha1/namespaces/${encodeURIComponent(ns)}/workflowtemplates`, {
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      if (!res.ok) return [] as string[]
      const body = await res.json() as { items?: Array<{ metadata?: { name?: string } }> }
      return (body.items ?? []).map((t) => t.metadata?.name ?? '').filter(Boolean).sort()
    },
  })
}

function useInvalidate() {
  const qc = useQueryClient()
  return () => qc.invalidateQueries({ queryKey: automationKeys.all })
}

export function useSaveRule() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: ({ id, body }: { id?: string; body: Record<string, unknown> }) =>
      call<RuleRow>(id ? `/rules/${encodeURIComponent(id)}` : '/rules', { method: id ? 'PUT' : 'POST', body }),
    onSuccess: invalidate,
  })
}

export function useSetEnabled() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      call<RuleRow>(`/rules/${encodeURIComponent(id)}/enabled`, { method: 'POST', body: { enabled } }),
    onSuccess: invalidate,
  })
}

export function useDeleteRule() {
  const invalidate = useInvalidate()
  return useMutation({ mutationFn: (id: string) => call<{ ok: true }>(`/rules/${encodeURIComponent(id)}`, { method: 'DELETE' }), onSuccess: invalidate })
}

export type DryRunTarget = { eventId: string } | { type: TriggerType } | { event: AutomationEvent }

/** A saved rule (as its owner, or `as: 'caller'`), or a draft body (as the caller). Never acts. */
export function dryRun(o: { id?: string; draft?: Record<string, unknown>; target: DryRunTarget; as?: 'owner' | 'caller' }): Promise<DryRunResult> {
  if (o.id) return call<DryRunResult>(`/rules/${encodeURIComponent(o.id)}/dry-run`, { method: 'POST', body: { ...o.target, ...(o.as ? { as: o.as } : {}) } })
  return call<DryRunResult>('/dry-run', { method: 'POST', body: { rule: o.draft, ...o.target } })
}

export function useRunNow() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: ({ id, eventId }: { id: string; eventId: string }) =>
      call<RunRecord>(`/rules/${encodeURIComponent(id)}/run`, { method: 'POST', body: { eventId } }),
    onSuccess: invalidate,
  })
}

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
