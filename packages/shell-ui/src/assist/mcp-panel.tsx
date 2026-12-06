import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { cn } from '@adhar/utils'
import { Button } from '../button.tsx'
import { Checkbox } from '../form.tsx'
import { EmptyState } from '../empty-state.tsx'
import { useToast } from '../toast.tsx'
import { getMcpRegistry, putMcpPolicy, resetMcpPolicy, type McpMode, type McpRegistryView, type McpServerInfo, type McpToolInfo } from '../agui/mcp.ts'
import { I, IconRefresh, IconSearch } from './icons.tsx'

/**
 * The MCP view: which MCP servers the console's own agents can reach, whether
 * they are healthy, which tools each exposes to YOU (tool lists are fetched
 * with your token, so the gateway's per-group filtering shows), and the policy
 * governing each tool — enabled, which agents, auto or approval.
 *
 * Platform admins edit policy inline; everyone else sees it read-only. Every
 * outcome is a toast, never inline status text.
 */

export const IconPlug = ({ size = 13 }: { size?: number }) => (
  <I size={size}>
    <path d="M9 2v6M15 2v6" />
    <path d="M6 8h12v3a6 6 0 0 1-12 0z" />
    <path d="M12 17v5" />
  </I>
)

const STATUS_DOT: Record<McpServerInfo['status'], string> = {
  ok: 'bg-emerald-500',
  degraded: 'bg-amber-500',
  down: 'bg-rose-500',
  unknown: 'bg-slate-400',
}

function Section({ title, right, children }: { title: ReactNode; right?: ReactNode; children: ReactNode }) {
  return (
    <section className="space-y-1.5">
      <div className="flex items-center justify-between gap-2 px-1 text-[10px] font-semibold uppercase tracking-[0.08em] text-content-subtle">
        <span>{title}</span>
        {right}
      </div>
      {children}
    </section>
  )
}

function Chip({ tone = 'muted', children, title }: { tone?: 'muted' | 'ok' | 'warn' | 'bad' | 'brand'; children: ReactNode; title?: string }) {
  const tones = {
    muted: 'bg-surface-sunken text-content-muted',
    ok: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300',
    warn: 'bg-amber-50 text-amber-800 dark:bg-amber-500/10 dark:text-amber-300',
    bad: 'bg-rose-50 text-rose-700 dark:bg-rose-500/10 dark:text-rose-300',
    brand: 'bg-brand-50 text-brand-700 dark:bg-brand-500/10 dark:text-brand-300',
  }
  return <span title={title} className={cn('inline-flex shrink-0 items-center rounded px-1.5 py-px text-[9px] font-semibold uppercase tracking-wider', tones[tone])}>{children}</span>
}

function annotationChips(t: McpToolInfo): ReactNode[] {
  const a = t.annotations
  if (!a) return [<Chip key="none" title="The server gave no behaviour hints, so the tool is treated as a write">unannotated</Chip>]
  const out: ReactNode[] = []
  if (a.readOnlyHint) out.push(<Chip key="ro" tone="ok">read-only</Chip>)
  if (a.destructiveHint) out.push(<Chip key="de" tone="bad">destructive</Chip>)
  else if (a.readOnlyHint === false) out.push(<Chip key="wr" tone="warn">writes</Chip>)
  if (a.idempotentHint) out.push(<Chip key="id">idempotent</Chip>)
  if (a.openWorldHint) out.push(<Chip key="ow" title="Reaches systems outside the platform">open world</Chip>)
  return out
}

const REASON: Record<string, string> = {
  'read-only': 'read-only, so it runs without asking',
  destructive: 'marked destructive, so you approve each call',
  'write-or-unannotated': 'may change something, so you approve each call',
  'untrusted-server': 'its server is not trusted for annotations, so you approve each call',
  admin: 'set by a platform admin',
}

export function McpPanel() {
  const toast = useToast()
  const [view, setView] = useState<McpRegistryView | null>(null)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState<string | null>(null)

  const load = useCallback(async (refresh = false) => {
    setLoading(true)
    try {
      const v = await getMcpRegistry({ refresh })
      setView(v)
      setFailed(null)
      if (refresh) toast.success('MCP servers re-checked')
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      setFailed(msg)
      if (refresh) toast.error(`Could not re-check MCP servers: ${msg}`)
    } finally {
      setLoading(false)
    }
  }, [toast])

  useEffect(() => {
    void load()
  }, [load])

  const tools = useMemo(() => {
    const q = query.trim().toLowerCase()
    const list = view?.tools ?? []
    return q ? list.filter((t) => `${t.name} ${t.title ?? ''} ${t.description ?? ''} ${t.server}`.toLowerCase().includes(q)) : list
  }, [view?.tools, query])

  const save = useCallback(async (p: { server: string; tool: string; enabled: boolean; mode?: McpMode; agents?: string[] }, what: string) => {
    try {
      await putMcpPolicy(p)
      toast.success(what)
      await load()
    } catch (e) {
      toast.error(`Policy not saved: ${e instanceof Error ? e.message : String(e)}`)
    }
  }, [load, toast])

  const reset = useCallback(async (server: string, tool: string) => {
    try {
      await resetMcpPolicy(server, tool)
      toast.success('Back to the default policy')
      await load()
    } catch (e) {
      toast.error(`Policy not reset: ${e instanceof Error ? e.message : String(e)}`)
    }
  }, [load, toast])

  if (!view && loading) return <p className="px-1 text-[11px] text-content-subtle">Checking the MCP servers…</p>
  if (!view) {
    return (
      <EmptyState
        compact
        tone="error"
        title="MCP registry unavailable"
        description={failed ?? 'The console could not read its MCP registry.'}
        action={<Button size="xs" onClick={() => void load()}>Try again</Button>}
      />
    )
  }

  if (!view.configured) {
    return (
      <EmptyState
        compact
        icon={<IconPlug size={22} />}
        title="No MCP servers connected"
        description={
          view.canManage
            ? 'Connect the platform MCP gateway with MCP_GATEWAY_URL, or register servers with MCP_SERVERS on the console deployment. Their tools then appear here for you to govern.'
            : 'Agents use only the console’s built-in tools until a platform admin connects an MCP server.'
        }
        action={
          <>
            {view.canManage ? (
              <Button size="xs" onClick={() => void globalThis.navigator?.clipboard?.writeText('MCP_GATEWAY_URL=http://adhar-ai-gateway.adhar-system.svc.cluster.local:8080/mcp').then(() => toast.success('Copied the gateway setting'))}>
                Copy gateway setting
              </Button>
            ) : null}
            <Button size="xs" onClick={() => void load(true)} disabled={loading}>Check again</Button>
          </>
        }
      />
    )
  }

  const byServer = new Map<string, McpToolInfo[]>()
  for (const t of tools) byServer.set(t.server, [...(byServer.get(t.server) ?? []), t])

  return (
    <div className="space-y-4">
      {view.configErrors?.length ? (
        <ul className="space-y-0.5 rounded-xl border border-amber-200 bg-amber-50/60 px-3 py-2 text-[11px] text-amber-800 dark:border-amber-500/25 dark:bg-amber-500/10 dark:text-amber-300">
          {view.configErrors.map((e) => <li key={e}>{e}</li>)}
        </ul>
      ) : null}

      <Section
        title={`Servers · ${view.servers.length}`}
        right={
          <button type="button" title="Re-check servers and re-list tools" onClick={() => void load(true)} disabled={loading} className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 normal-case tracking-normal text-content-muted transition-colors hover:bg-surface-sunken hover:text-content disabled:opacity-50">
            <span className={loading ? 'animate-spin' : ''}><IconRefresh size={11} /></span> Refresh
          </button>
        }
      >
        <ul className="divide-y divide-edge-subtle rounded-xl border border-edge-subtle bg-surface-raised">
          {view.servers.map((s) => (
            <ServerRow
              key={s.id}
              server={s}
              error={view.errors[s.id]}
              canManage={view.canManage}
              onToggle={(enabled) => void save({ server: s.id, tool: '*', enabled }, enabled ? `${s.name} enabled for agents` : `${s.name} disabled for every agent`)}
            />
          ))}
        </ul>
      </Section>

      <Section title={`Tools · ${view.tools.length}`}>
        {view.tools.length > 6 ? (
          <label className="flex h-8 items-center gap-2 rounded-lg border border-edge-default bg-surface-raised px-2.5 focus-within:border-brand-400">
            <span className="text-content-subtle"><IconSearch size={12} /></span>
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter tools" className="min-w-0 flex-1 bg-transparent text-[12px] text-content outline-none placeholder:text-content-subtle focus:ring-0 focus-visible:shadow-none" />
          </label>
        ) : null}
        {!view.tools.length ? (
          <EmptyState
            compact
            icon={<IconPlug size={22} />}
            title="No tools available to you"
            description="The connected servers list no tools for your account. Your groups decide which tools the gateway offers."
            action={<Button size="xs" onClick={() => void load(true)} disabled={loading}>Check again</Button>}
          />
        ) : !tools.length ? (
          <p className="px-1 text-[11px] text-content-subtle">No tool matches “{query}”.</p>
        ) : (
          <div className="space-y-2.5">
            {[...byServer.entries()].map(([server, list]) => (
              <div key={server}>
                <div className="px-1 pb-1 text-[10px] font-medium text-content-muted">{view.servers.find((s) => s.id === server)?.name ?? server}</div>
                <ul className="divide-y divide-edge-subtle rounded-xl border border-edge-subtle bg-surface-raised">
                  {list.map((t) => (
                    <ToolRow
                      key={t.id}
                      tool={t}
                      agents={view.agents}
                      canManage={view.canManage}
                      open={open === t.id}
                      onOpen={() => setOpen((o) => (o === t.id ? null : t.id))}
                      onSave={save}
                      onReset={() => void reset(t.server, t.name)}
                    />
                  ))}
                </ul>
              </div>
            ))}
          </div>
        )}
      </Section>

      <p className="px-1 text-[10px] leading-snug text-content-subtle">
        Tools run with your identity. Approval calls wait for you in the conversation and are recorded in the AI audit trail.
      </p>
    </div>
  )
}

function ServerRow({ server: s, error, canManage, onToggle }: { server: McpServerInfo; error?: string; canManage: boolean; onToggle(enabled: boolean): void }) {
  const status = s.disabled ? 'disabled' : s.breaker === 'open' ? 'circuit open' : s.status
  return (
    <li className="px-2.5 py-2">
      <div className="flex items-center gap-2">
        <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', s.disabled ? 'bg-slate-400' : STATUS_DOT[s.status])} />
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-content">{s.name}</span>
        {canManage ? (
          <label className="flex items-center gap-1 text-[10px] text-content-subtle" title={s.disabled ? 'Let agents use this server' : 'Stop every agent using this server'}>
            <input type="checkbox" checked={!s.disabled} onChange={(e) => onToggle(e.target.checked)} className="h-3.5 w-3.5 accent-brand-600" />
            on
          </label>
        ) : null}
      </div>
      <div className="mt-0.5 truncate pl-3.5 font-mono text-[10px] text-content-subtle" title={s.endpoint}>{s.endpoint}</div>
      <div className="mt-1 flex flex-wrap items-center gap-1 pl-3.5">
        <Chip tone={s.disabled ? 'muted' : s.status === 'ok' ? 'ok' : s.status === 'unknown' ? 'muted' : s.status === 'degraded' ? 'warn' : 'bad'}>{status}</Chip>
        {s.protocolVersion ? <Chip title={s.era === 'legacy' ? 'Session-based (initialize) protocol' : 'Stateless protocol'}>{s.protocolVersion}</Chip> : null}
        {s.auth === 'user' ? <Chip tone="brand" title="Calls carry your own token">as you</Chip> : <Chip title="No credentials are sent">anonymous</Chip>}
        {!s.trustAnnotations ? <Chip tone="warn" title="Tool hints from this server are not trusted; every tool needs approval by default">untrusted hints</Chip> : null}
        {typeof s.toolCount === 'number' ? <span className="text-[10px] tabular-nums text-content-subtle">{s.toolCount} tools</span> : null}
        {typeof s.latencyMs === 'number' ? <span className="text-[10px] tabular-nums text-content-subtle">· {s.latencyMs} ms</span> : null}
      </div>
      {error || (s.status !== 'ok' && s.lastError) ? (
        <p className="mt-1 pl-3.5 text-[10px] leading-snug text-rose-600 [overflow-wrap:anywhere] dark:text-rose-400">{error ?? s.lastError}</p>
      ) : null}
      {s.rejectedTools?.length ? (
        <p className="mt-1 pl-3.5 text-[10px] leading-snug text-amber-700 dark:text-amber-300" title={s.rejectedTools.map((r) => `${r.name}: ${r.reason}`).join('\n')}>
          {s.rejectedTools.length} invalid tool definition{s.rejectedTools.length === 1 ? '' : 's'} ignored
        </p>
      ) : null}
    </li>
  )
}

function ToolRow({
  tool: t,
  agents,
  canManage,
  open,
  onOpen,
  onSave,
  onReset,
}: {
  tool: McpToolInfo
  agents: Array<{ id: string; name: string }>
  canManage: boolean
  open: boolean
  onOpen(): void
  onSave(p: { server: string; tool: string; enabled: boolean; mode?: McpMode; agents?: string[] }, what: string): void
  onReset(): void
}) {
  const p = t.policy
  const all = p.agents.includes('*')
  const agentLabel = all ? 'all agents' : p.agents.map((id) => agents.find((a) => a.id === id)?.name ?? id).join(', ') || 'no agents'
  const label = t.title || t.name
  const put = (patch: Partial<{ enabled: boolean; mode: McpMode; agents: string[] }>, what: string) =>
    onSave({ server: t.server, tool: t.name, enabled: p.enabled, mode: p.mode, agents: p.agents, ...patch }, what)
  return (
    <li className={cn('px-2.5 py-2', !p.enabled && 'opacity-70')}>
      <button type="button" onClick={onOpen} aria-expanded={open} className="flex w-full items-start gap-2 text-left">
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[12px] font-medium text-content" title={t.name}>{label}</span>
          {label !== t.name ? <span className="block truncate font-mono text-[10px] text-content-subtle">{t.name}</span> : null}
        </span>
        {!p.enabled ? <Chip>{p.serverDisabled ? 'server off' : 'off'}</Chip> : p.mode === 'auto' ? <Chip tone="ok">auto</Chip> : <Chip tone="warn">approval</Chip>}
      </button>
      <div className="mt-1 flex flex-wrap items-center gap-1">
        {annotationChips(t)}
        <span className="text-[10px] text-content-subtle">· {agentLabel}</span>
      </div>
      {open ? (
        <div className="mt-2 space-y-2 border-t border-edge-subtle pt-2">
          {t.description ? <p className="text-[11px] leading-relaxed text-content-muted">{t.description}</p> : null}
          {t.params.length ? <p className="font-mono text-[10px] text-content-subtle">({t.params.join(', ')})</p> : null}
          <p className="text-[10px] leading-snug text-content-subtle">
            {p.source === 'admin' ? `Set by ${p.updatedBy ?? 'a platform admin'}${p.updatedAt ? ` on ${new Date(p.updatedAt).toLocaleDateString()}` : ''}. Default: ${p.defaults.mode}.` : `Default policy: ${REASON[p.reason] ?? p.reason}.`}
          </p>
          {canManage ? (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <Button size="xs" variant={p.enabled ? 'secondary' : 'primary'} onClick={() => put({ enabled: !p.enabled }, p.enabled ? `${label} disabled` : `${label} enabled`)}>
                  {p.enabled ? 'Disable' : 'Enable'}
                </Button>
                <div role="radiogroup" aria-label="When it runs" className="inline-flex rounded-md bg-surface-sunken p-0.5">
                  {(['auto', 'approval'] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      role="radio"
                      aria-checked={p.mode === m}
                      onClick={() => p.mode !== m && put({ mode: m }, m === 'auto' ? `${label} now runs without asking` : `${label} now needs approval`)}
                      className={cn('h-6 rounded px-2 text-[11px] font-medium capitalize transition-colors', p.mode === m ? 'bg-surface-raised text-content shadow-sm' : 'text-content-muted hover:text-content')}
                    >
                      {m}
                    </button>
                  ))}
                </div>
                {p.source === 'admin' ? <Button size="xs" variant="ghost" onClick={onReset}>Reset to default</Button> : null}
              </div>
              {p.mode === 'auto' && t.annotations?.destructiveHint ? (
                <p className="text-[10px] leading-snug text-rose-600 dark:text-rose-400">This tool is marked destructive and will run without asking.</p>
              ) : null}
              <fieldset className="space-y-1">
                <legend className="text-[10px] font-semibold uppercase tracking-wider text-content-subtle">Agents</legend>
                <Checkbox
                  label={<span className="text-[11px]">All console agents</span>}
                  checked={all}
                  onChange={(e) => put({ agents: e.target.checked ? ['*'] : agents.map((a) => a.id) }, e.target.checked ? 'Every agent may use it' : 'Agents set individually')}
                />
                {!all ? (
                  <div className="grid grid-cols-2 gap-x-2 gap-y-1 pl-6">
                    {agents.map((a) => (
                      <Checkbox
                        key={a.id}
                        label={<span className="text-[11px]">{a.name}</span>}
                        checked={p.agents.includes(a.id)}
                        onChange={(e) => {
                          const next = e.target.checked ? [...p.agents, a.id] : p.agents.filter((x) => x !== a.id)
                          put({ agents: next }, `${a.name} ${e.target.checked ? 'may' : 'may no longer'} use ${label}`)
                        }}
                      />
                    ))}
                  </div>
                ) : null}
              </fieldset>
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  )
}
