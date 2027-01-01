import { useEffect, useMemo, useState } from 'react'
import { Button, PageActions, Checkbox, EmptyState, Field, Input, Modal, SearchInput, Spinner, useToast } from '@adhar/shell-ui'
import { cn, formatRelative } from '@adhar/utils'
import type { metabase } from '@adhar/api-clients'
import {
  metabaseClient,
  useAlerts,
  useCards,
  useChannelSpecs,
  useDashboardIndex,
  useInvalidateBi,
  useMbProperties,
  useMbUser,
  useMbUsers,
  useSubscriptions,
} from '../data/bi.ts'
import { useBiParams, useGoBi, useSetBiParams } from '../data/bi-nav.ts'
import {
  DAY_LABEL,
  DAYS,
  type Day,
  DEFAULT_SCHEDULE,
  describeSchedule,
  formatHour,
  type Frame,
  fromChannel,
  nextRun,
  type Schedule,
  toChannelSchedule,
} from '../data/bi-schedule.ts'
import {
  attachments,
  type ChannelFilter,
  emailRecipients,
  filterNotifications,
  type Me,
  type NotificationSort,
  type OwnerFilter,
  parseRecipients,
  primaryChannel,
  sendsTo,
  sortNotifications,
  upcomingRuns,
} from '../data/bi-pulses.ts'
import { ConfirmDialog, displayIcon, ensureBiStyles, Icon, IconButton, Menu, Segmented } from '../components/bi-kit.tsx'
import { BiSkeletonRows, classifyMbError, errorToast, InlineError, MetabaseUnavailable } from './bi-states.tsx'

/**
 * Subscriptions & alerts. Metabase 0.51 sends dashboards on a schedule as
 * *dashboard subscriptions* (still served by `/api/pulse`) and watches saved
 * questions with *alerts* (`/api/alert`). Both are listed with their schedule
 * in words, the next send time (computed in Metabase's report timezone),
 * channels and recipients; both can be searched, filtered (channel, created by
 * me, sent to me), sorted, expanded for the full recipient list and upcoming
 * sends, created, duplicated, edited, sent now (subscriptions) and deleted, and
 * a recipient can take themselves off one. Channels are only offered when
 * Metabase has them configured.
 *
 * Deep links: `?section=pulses&view=alerts&q=revenue`; `&dashboard=<id>` opens
 * a new subscription for that dashboard and `&view=alerts&question=<id>` a new
 * alert on that question.
 */

type View = 'subscriptions' | 'alerts'

type SubDraft = { kind: 'new'; dashboardId?: number } | { kind: 'edit'; item: metabase.MbPulse } | { kind: 'copy'; item: metabase.MbPulse }
type AlertDraft = { kind: 'new'; questionId?: number } | { kind: 'edit'; item: metabase.MbAlert } | { kind: 'copy'; item: metabase.MbAlert }

const fmtWhen = (t: number) => new Date(t).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const selectCls = 'h-9 rounded-md border border-edge-default bg-surface-raised px-2 text-[13px] text-content'

export function Pulses() {
  ensureBiStyles()
  const params = useBiParams()
  const setParams = useSetBiParams()
  const view: View = params.view === 'alerts' ? 'alerts' : 'subscriptions'
  const subs = useSubscriptions()
  const alerts = useAlerts()
  const specs = useChannelSpecs()
  const props = useMbProperties()
  const meQ = useMbUser()
  const dashboards = useDashboardIndex()
  const tz = (props.data?.['report-timezone-long'] as string | undefined) || undefined
  const me: Me | undefined = meQ.data ? { id: meQ.data.id, email: meQ.data.email } : undefined
  const [editSub, setEditSub] = useState<SubDraft | null>(null)
  const [editAlert, setEditAlert] = useState<AlertDraft | null>(null)
  const [channel, setChannel] = useState<ChannelFilter>('all')
  const [owner, setOwner] = useState<OwnerFilter>('all')
  const [sort, setSort] = useState<NotificationSort>('next')
  const q = params.q ?? ''
  const clear = () => {
    setChannel('all')
    setOwner('all')
    if (q) setParams({ q: undefined })
  }

  // `&dashboard=<id>` / `&question=<id>` open the matching "new" form once, then leave the URL.
  useEffect(() => {
    if (view === 'subscriptions' && params.dashboard && Number.isFinite(Number(params.dashboard))) {
      setEditSub({ kind: 'new', dashboardId: Number(params.dashboard) })
      setParams({ dashboard: undefined })
    } else if (view === 'alerts' && params.question && Number.isFinite(Number(params.question))) {
      setEditAlert({ kind: 'new', questionId: Number(params.question) })
      setParams({ question: undefined })
    }
  }, [view, params.dashboard, params.question]) // eslint-disable-line react-hooks/exhaustive-deps

  const email = specs.data?.channels?.email
  const slack = specs.data?.channels?.slack
  const noChannels = specs.isSuccess && !email?.configured && !slack?.configured

  const dashName = (id?: number | null) => dashboards.data?.find((d) => d.id === id)?.name
  const now = Date.now()
  const subItems = useMemo(() => {
    const rows = (subs.data ?? []).map((p) => ({ id: p.id, name: p.name, target: dashName(p.dashboard_id), channels: p.channels, creatorId: p.creator?.id, creatorName: p.creator?.common_name, item: p }))
    return sortNotifications(filterNotifications(rows, { q, channel, owner, me }), sort, now, tz).map((r) => r.item)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subs.data, dashboards.data, q, channel, owner, sort, me?.id, me?.email, tz])
  const alertItems = useMemo(() => {
    const rows = (alerts.data ?? []).map((a) => ({ id: a.id, name: a.card.name ?? `Question ${a.card.id}`, channels: a.channels, creatorId: a.creator?.id, creatorName: a.creator?.common_name, item: a }))
    return sortNotifications(filterNotifications(rows, { q, channel, owner, me }), sort, now, tz).map((r) => r.item)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [alerts.data, q, channel, owner, sort, me?.id, me?.email, tz])

  const total = view === 'alerts' ? alerts.data?.length ?? 0 : subs.data?.length ?? 0

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Segmented<View>
          ariaLabel="Kind"
          value={view}
          onChange={(v) => setParams({ view: v === 'subscriptions' ? undefined : v })}
          options={[
            { value: 'subscriptions', label: <><Icon name="mail" size={13} /> Dashboard subscriptions {subs.data ? subs.data.length : ''}</> },
            { value: 'alerts', label: <><Icon name="bell" size={13} /> Question alerts {alerts.data ? alerts.data.length : ''}</> },
          ]}
        />
        {total > 0 ? (
          <>
            <SearchInput value={q} onChange={(v) => setParams({ q: v || undefined })} placeholder={view === 'alerts' ? 'Search questions, recipients…' : 'Search names, dashboards, recipients…'} shortcut="/" className="w-80" />
            <select aria-label="Channel" value={channel} onChange={(e) => setChannel(e.target.value as ChannelFilter)} className={selectCls}>
              <option value="all">All channels</option>
              <option value="email">Email</option>
              <option value="slack">Slack</option>
            </select>
            <select aria-label="Whose" value={owner} onChange={(e) => setOwner(e.target.value as OwnerFilter)} className={selectCls}>
              <option value="all">Everyone’s</option>
              <option value="mine">Created by me</option>
              <option value="to-me">Sent to me</option>
            </select>
            <select aria-label="Sort" value={sort} onChange={(e) => setSort(e.target.value as NotificationSort)} className={cn(selectCls, 'ml-auto')}>
              <option value="next">Next to send first</option>
              <option value="name">Name A–Z</option>
              <option value="recipients">Most recipients</option>
            </select>
          </>
        ) : null}
      </div>
      <PageActions>
        <Button variant="primary" leading={<Icon name="plus" size={14} />} onClick={() => (view === 'alerts' ? setEditAlert({ kind: 'new' }) : setEditSub({ kind: 'new' }))}>
          {view === 'alerts' ? 'New alert' : 'New subscription'}
        </Button>
      </PageActions>

      {noChannels ? (
        <div role="status" className="flex items-start gap-2 rounded-lg bg-amber-500/10 p-3 text-[12.5px] text-amber-900 dark:text-amber-100">
          <Icon name="warning" size={15} className="mt-0.5" />
          <span>Neither email (SMTP) nor Slack is set up in Metabase, so nothing can be delivered yet. A Metabase admin can configure them under Admin → Settings → Notification channels.</span>
        </div>
      ) : null}

      {view === 'subscriptions' ? (
        <SubscriptionList query={subs} items={subItems} onClear={clear} tz={tz} me={me} dashName={dashName} onEdit={setEditSub} />
      ) : (
        <AlertList query={alerts} items={alertItems} onClear={clear} tz={tz} me={me} onEdit={setEditAlert} />
      )}

      {total > 0 ? <p className="text-[12px] text-content-subtle">Schedules run in {tz ?? 'Metabase’s report timezone'}; send times are shown in your local time.</p> : null}

      {editSub ? <SubscriptionEditor draft={editSub} specs={specs.data} tz={tz} onClose={() => setEditSub(null)} /> : null}
      {editAlert ? <AlertEditor draft={editAlert} specs={specs.data} tz={tz} onClose={() => setEditAlert(null)} /> : null}
    </div>
  )
}

/* ─────────── shared bits ─────────── */

function NextRun({ ch, tz }: { ch?: metabase.MbChannel; tz?: string }) {
  if (!ch || ch.enabled === false) return null
  const t = nextRun(fromChannel(ch), Date.now(), tz)
  if (!Number.isFinite(t)) return null
  return (
    <span title={new Date(t).toLocaleString()} className="text-[12px] text-content-muted">
      Next {formatRelative(new Date(t))}
    </span>
  )
}

function ChannelSummary({ channels }: { channels: metabase.MbChannel[] }) {
  const on = channels.filter((c) => c.enabled !== false)
  if (!on.length) return <span className="inline-flex items-center gap-1 text-[12px] font-medium text-amber-700 dark:text-amber-300"><Icon name="warning" size={12} /> No active channel</span>
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
      {on.map((c, i) => (
        <span key={i} className="inline-flex items-center gap-1 text-[12px] text-content-muted" title={(c.recipients ?? []).map((r) => r.email).join(', ')}>
          <Icon name={c.channel_type === 'slack' ? 'slack' : 'mail'} size={13} className="text-content-subtle" />
          {c.channel_type === 'slack' ? c.details?.channel ?? 'Slack' : `${(c.recipients ?? []).length} recipient${(c.recipients ?? []).length === 1 ? '' : 's'}`}
        </span>
      ))}
    </span>
  )
}

function NoMatch({ what, onClear }: { what: string; onClear(): void }) {
  return <EmptyState icon={<Icon name="search" size={22} />} title={`No ${what} match`} description="Nothing fits the search and filters set above." action={<Button size="sm" onClick={onClear}>Clear filters</Button>} />
}

function Expander({ open, onToggle, label }: { open: boolean; onToggle(): void; label: string }) {
  return (
    <button type="button" aria-expanded={open} aria-label={`${open ? 'Hide' : 'Show'} details of ${label}`} title={open ? 'Hide details' : 'Recipients and upcoming sends'} onClick={onToggle} className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded text-content-subtle hover:bg-surface-hover hover:text-content">
      <Icon name={open ? 'chevronDown' : 'chevronRight'} size={14} />
    </button>
  )
}

/** The expanded part of a row: who gets it, through what, and when next. */
function RowDetails({ channels, tz, me, extra, stamps }: { channels: metabase.MbChannel[]; tz?: string; me?: Me; extra?: Array<[string, React.ReactNode]>; stamps: { created_at?: string; updated_at?: string; creator?: string | null } }) {
  const people = emailRecipients(channels)
  const slackTo = channels.filter((c) => c.enabled !== false && c.channel_type === 'slack').map((c) => c.details?.channel).filter(Boolean) as string[]
  const ch = channels.find((c) => c.enabled !== false)
  const upcoming = ch ? upcomingRuns(fromChannel(ch), 3, Date.now(), tz) : []
  const mine = me?.email?.toLowerCase()
  const dt = 'text-[11px] font-medium text-content-subtle'
  return (
    <dl className="mt-3 grid grid-cols-1 gap-x-6 gap-y-3 rounded-lg bg-surface-sunken/60 p-3 md:grid-cols-2">
      <div className="min-w-0 md:col-span-2">
        <dt className={dt}>Recipients</dt>
        <dd className="mt-1 flex flex-wrap gap-1.5">
          {people.map((r) => {
            const isMe = (me?.id != null && r.id === me.id) || (!!mine && r.email.toLowerCase() === mine)
            return (
              <span key={r.email} title={r.email} className={cn('inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[12px] text-content', isMe ? 'bg-brand-500/10' : 'bg-surface-raised')}>
                <Icon name={r.id != null ? 'user' : 'mail'} size={11} className="text-content-subtle" />
                {r.common_name ?? r.email}{isMe ? ' (you)' : ''}
              </span>
            )
          })}
          {slackTo.map((c) => (
            <span key={c} className="inline-flex items-center gap-1 rounded-full bg-surface-raised px-2 py-0.5 text-[12px] text-content">
              <Icon name="slack" size={11} className="text-content-subtle" /> {c}
            </span>
          ))}
          {!people.length && !slackTo.length ? <span className="text-[12px] text-content-muted">Nobody — it has no active channel, so nothing is sent.</span> : null}
        </dd>
      </div>
      <div className="min-w-0">
        <dt className={dt}>Upcoming sends (your time)</dt>
        <dd className="mt-1 text-[12.5px] text-content">{upcoming.length ? upcoming.map(fmtWhen).join(' · ') : '—'}</dd>
      </div>
      {(extra ?? []).map(([k, v]) => (
        <div key={k} className="min-w-0">
          <dt className={dt}>{k}</dt>
          <dd className="mt-1 text-[12.5px] text-content">{v}</dd>
        </div>
      ))}
      <div className="min-w-0">
        <dt className={dt}>Created</dt>
        <dd className="mt-1 text-[12.5px] text-content">
          {stamps.created_at ? <span title={new Date(stamps.created_at).toLocaleString()}>{formatRelative(stamps.created_at)}</span> : '—'}
          {stamps.creator ? ` by ${stamps.creator}` : ''}
          {stamps.updated_at && stamps.updated_at !== stamps.created_at ? <span className="text-content-muted" title={new Date(stamps.updated_at).toLocaleString()}> · edited {formatRelative(stamps.updated_at)}</span> : null}
        </dd>
      </div>
    </dl>
  )
}

/* ─────────── subscriptions ─────────── */

interface ListProps<T, D> {
  items: T[]
  onClear(): void
  tz?: string
  me?: Me
  onEdit(d: D): void
}

function SubscriptionList({ query, items, onClear, tz, me, dashName, onEdit }: ListProps<metabase.MbPulse, SubDraft> & { query: ReturnType<typeof useSubscriptions>; dashName(id?: number | null): string | undefined }) {
  const toast = useToast()
  const go = useGoBi()
  const invalidate = useInvalidateBi()
  const [del, setDel] = useState<metabase.MbPulse | null>(null)
  const [busy, setBusy] = useState<number | null>(null)
  const [open, setOpen] = useState<number | null>(null)

  if (query.isLoading) return <BiSkeletonRows rows={4} />
  if (query.isError) return <MetabaseUnavailable resource="subscriptions" error={query.error} onRetry={() => query.refetch()} retrying={query.isFetching} />
  if (!(query.data ?? []).length) {
    return (
      <EmptyState
        icon={<Icon name="mail" size={22} />}
        title="No dashboard subscriptions"
        description="Send a dashboard to email or Slack on a schedule — hourly, daily, weekly or monthly."
        action={<Button variant="primary" size="sm" leading={<Icon name="plus" size={13} />} onClick={() => onEdit({ kind: 'new' })}>New subscription</Button>}
      />
    )
  }
  if (!items.length) return <NoMatch what="subscriptions" onClear={onClear} />

  const sendNow = async (p: metabase.MbPulse) => {
    setBusy(p.id)
    try {
      await metabaseClient.testSubscription({ name: p.name, cards: p.cards, channels: p.channels, dashboard_id: p.dashboard_id, skip_if_empty: false, parameters: p.parameters })
      toast.success(`Sent “${p.name}”`, { description: 'Delivered once now to every recipient.' })
    } catch (e) {
      toast.error('Couldn’t send it', { description: errorToast(e) })
    } finally {
      setBusy(null)
    }
  }
  const remove = async () => {
    if (!del) return
    setBusy(del.id)
    try {
      await metabaseClient.updateSubscription(del.id, { archived: true })
      invalidate(['subscriptions'])
      toast.success(`Deleted “${del.name}”`)
      setDel(null)
    } catch (e) {
      toast.error('Couldn’t delete it', { description: errorToast(e) })
    } finally {
      setBusy(null)
    }
  }
  const unsubscribe = async (p: metabase.MbPulse) => {
    setBusy(p.id)
    try {
      await metabaseClient.unsubscribeSubscription(p.id)
      invalidate(['subscriptions'])
      toast.success(`You’re off “${p.name}”`, { description: 'It keeps sending to everyone else.' })
    } catch (e) {
      toast.error('Couldn’t unsubscribe you', { description: errorToast(e) })
    } finally {
      setBusy(null)
    }
  }

  return (
    <>
      <ul className="divide-y divide-edge-subtle overflow-hidden rounded-xl bg-surface-raised">
        {items.map((p) => {
          const ch = primaryChannel(p.channels)
          const readOnly = p.can_write === false
          const toMe = sendsTo(p.channels, me)
          const files = attachments(p.cards)
          const filters = (p.parameters ?? []).length
          return (
            <li key={p.id} className="px-4 py-3">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <div className="flex min-w-0 flex-1 items-start gap-1.5">
                  <Expander open={open === p.id} onToggle={() => setOpen((o) => (o === p.id ? null : p.id))} label={p.name} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <Icon name="dashboard" size={15} className="shrink-0 text-content-subtle" />
                      <span className="truncate text-[13.5px] font-medium text-content">{p.name}</span>
                      {toMe ? <span className="shrink-0 rounded bg-brand-500/10 px-1.5 py-0.5 text-[10.5px] font-medium text-brand-800 dark:text-brand-200">Sent to you</span> : null}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
                      {p.dashboard_id ? (
                        <button type="button" onClick={() => go('dashboards', { dashboard: String(p.dashboard_id) })} className="text-[12px] font-medium text-brand-700 hover:underline dark:text-brand-300">
                          {dashName(p.dashboard_id) ?? `Dashboard ${p.dashboard_id}`}
                        </button>
                      ) : null}
                      {ch ? <span className="inline-flex items-center gap-1 text-[12px] text-content"><Icon name="clock" size={13} className="text-content-subtle" />{describeSchedule(fromChannel(ch))}</span> : null}
                      <NextRun ch={ch} tz={tz} />
                      <ChannelSummary channels={p.channels} />
                    </div>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1 pl-8 sm:pl-0">
                  <Button size="xs" leading={<Icon name="send" size={12} />} loading={busy === p.id} disabled={!p.channels.some((c) => c.enabled !== false)} onClick={() => sendNow(p)}>
                    Send now
                  </Button>
                  <Button size="xs" disabled={readOnly} title={readOnly ? 'You can’t edit this subscription' : undefined} onClick={() => onEdit({ kind: 'edit', item: p })}>Edit</Button>
                  <Menu
                    trigger={(_o, t) => <IconButton icon="more" label={`More for ${p.name}`} onClick={t} />}
                    items={[
                      { label: 'Duplicate…', icon: 'copy', onSelect: () => onEdit({ kind: 'copy', item: p }) },
                      ...(p.dashboard_id ? [{ label: 'Open the dashboard', icon: 'dashboard' as const, onSelect: () => go('dashboards', { dashboard: String(p.dashboard_id) }) }] : []),
                      ...(toMe ? [{ label: 'Unsubscribe me', icon: 'x' as const, onSelect: () => void unsubscribe(p) }] : []),
                      'sep' as const,
                      { label: 'Delete…', icon: 'trash', danger: true, onSelect: () => setDel(p), disabled: readOnly, hint: readOnly ? 'You can’t edit this subscription' : undefined },
                    ]}
                  />
                </div>
              </div>
              {open === p.id ? (
                <RowDetails
                  channels={p.channels}
                  tz={tz}
                  me={me}
                  stamps={{ created_at: p.created_at, updated_at: p.updated_at, creator: p.creator?.common_name }}
                  extra={[
                    ['Contents', `${p.cards.length} question${p.cards.length === 1 ? '' : 's'}${files.length ? ` · ${files.join(' + ')} attached` : ''}${filters ? ` · ${filters} dashboard filter${filters === 1 ? '' : 's'} applied` : ''}`],
                    ['When every card is empty', p.skip_if_empty ? 'Skipped — nothing is sent' : 'Sent anyway'],
                  ]}
                />
              ) : null}
            </li>
          )
        })}
      </ul>
      <ConfirmDialog
        open={!!del}
        title="Delete subscription?"
        body={<>“{del?.name}” stops sending to {del ? emailRecipients(del.channels).length : 0} recipient(s). They aren’t notified.</>}
        confirmLabel="Delete"
        danger
        busy={busy === del?.id}
        onConfirm={remove}
        onClose={() => setDel(null)}
      />
    </>
  )
}

/* ─────────── alerts ─────────── */

function lowerFirst(s: string): string {
  return s.charAt(0).toLowerCase() + s.slice(1)
}

function alertCondition(a: metabase.MbAlert): string {
  if (a.alert_condition === 'rows') return 'When the question returns any rows'
  return a.alert_above_goal ? 'When it goes above the goal' : 'When it goes below the goal'
}

function AlertList({ query, items, onClear, tz, me, onEdit }: ListProps<metabase.MbAlert, AlertDraft> & { query: ReturnType<typeof useAlerts> }) {
  const toast = useToast()
  const go = useGoBi()
  const invalidate = useInvalidateBi()
  const [del, setDel] = useState<metabase.MbAlert | null>(null)
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState<number | null>(null)
  if (query.isLoading) return <BiSkeletonRows rows={4} />
  if (query.isError) return <MetabaseUnavailable resource="alerts" error={query.error} onRetry={() => query.refetch()} retrying={query.isFetching} />
  if (!(query.data ?? []).length) {
    return (
      <EmptyState
        icon={<Icon name="bell" size={22} />}
        title="No question alerts"
        description="Get notified when a saved question returns rows, or when a number crosses its goal."
        action={<Button variant="primary" size="sm" leading={<Icon name="plus" size={13} />} onClick={() => onEdit({ kind: 'new' })}>New alert</Button>}
      />
    )
  }
  if (!items.length) return <NoMatch what="alerts" onClear={onClear} />
  const remove = async () => {
    if (!del) return
    setBusy(true)
    try {
      await metabaseClient.updateAlert(del.id, { archived: true })
      invalidate(['alerts'])
      toast.success('Alert deleted')
      setDel(null)
    } catch (e) {
      toast.error('Couldn’t delete the alert', { description: errorToast(e) })
    } finally {
      setBusy(false)
    }
  }
  const unsubscribe = async (a: metabase.MbAlert) => {
    try {
      await metabaseClient.unsubscribeAlert(a.id)
      invalidate(['alerts'])
      toast.success('You’re off this alert', { description: 'It keeps notifying everyone else.' })
    } catch (e) {
      toast.error('Couldn’t unsubscribe you', { description: errorToast(e) })
    }
  }
  return (
    <>
      <ul className="divide-y divide-edge-subtle overflow-hidden rounded-xl bg-surface-raised">
        {items.map((a) => {
          const ch = primaryChannel(a.channels)
          const name = a.card.name ?? `Question ${a.card.id}`
          const toMe = sendsTo(a.channels, me)
          return (
            <li key={a.id} className="px-4 py-3">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <div className="flex min-w-0 flex-1 items-start gap-1.5">
                  <Expander open={open === a.id} onToggle={() => setOpen((o) => (o === a.id ? null : a.id))} label={name} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <Icon name={displayIcon(a.card.display)} size={15} className="shrink-0 text-content-subtle" />
                      <button type="button" onClick={() => go('questions', { question: String(a.card.id) })} className="truncate text-left text-[13.5px] font-medium text-content hover:text-brand-700 dark:hover:text-brand-300">
                        {name}
                      </button>
                      {toMe ? <span className="shrink-0 rounded bg-brand-500/10 px-1.5 py-0.5 text-[10.5px] font-medium text-brand-800 dark:text-brand-200">Sent to you</span> : null}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span className="inline-flex items-center gap-1 text-[12px] text-content"><Icon name="bell" size={13} className="text-content-subtle" />{alertCondition(a)}{a.alert_first_only ? ' · first time only' : ''}</span>
                      {ch ? <span className="text-[12px] text-content-muted">Checked {lowerFirst(describeSchedule(fromChannel(ch)))}</span> : null}
                      <NextRun ch={ch} tz={tz} />
                      <ChannelSummary channels={a.channels} />
                    </div>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1 pl-8 sm:pl-0">
                  <Button size="xs" onClick={() => onEdit({ kind: 'edit', item: a })}>Edit</Button>
                  <Menu
                    trigger={(_o, t) => <IconButton icon="more" label={`More for the alert on ${name}`} onClick={t} />}
                    items={[
                      { label: 'Duplicate…', icon: 'copy', onSelect: () => onEdit({ kind: 'copy', item: a }) },
                      { label: 'Open the question', icon: 'question', onSelect: () => go('questions', { question: String(a.card.id) }) },
                      ...(toMe ? [{ label: 'Unsubscribe me', icon: 'x' as const, onSelect: () => void unsubscribe(a) }] : []),
                      'sep' as const,
                      { label: 'Delete…', icon: 'trash', danger: true, onSelect: () => setDel(a) },
                    ]}
                  />
                </div>
              </div>
              {open === a.id ? (
                <RowDetails
                  channels={a.channels}
                  tz={tz}
                  me={me}
                  stamps={{ created_at: a.created_at, updated_at: a.updated_at, creator: a.creator?.common_name }}
                  extra={[
                    ['Condition', `${alertCondition(a)}${a.alert_first_only ? ' — then the alert removes itself' : ' — every time it is true'}`],
                    ['Attachment', a.card.include_csv ? 'Results as CSV' : a.card.include_xls ? 'Results as XLSX' : 'None'],
                  ]}
                />
              ) : null}
            </li>
          )
        })}
      </ul>
      <ConfirmDialog open={!!del} title="Delete alert?" body={<>The alert on “{del?.card.name}” stops checking.</>} confirmLabel="Delete" danger busy={busy} onConfirm={remove} onClose={() => setDel(null)} />
    </>
  )
}


/* ─────────── editors ─────────── */

export function ScheduleBuilder({ value, onChange, tz, label = 'Send' }: { value: Schedule; onChange(s: Schedule): void; tz?: string; label?: string }) {
  const upcoming = upcomingRuns(value, 3, Date.now(), tz)
  const sel = 'h-9 rounded-md border border-edge-default bg-surface-raised px-2 text-[13px] text-content'
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[13px] text-content-muted">{label}</span>
        <select aria-label="Frequency" value={value.type} onChange={(e) => onChange({ ...value, type: e.target.value as Schedule['type'], day: e.target.value === 'weekly' ? (value.day ?? 'mon') : value.day })} className={sel}>
          <option value="hourly">hourly</option>
          <option value="daily">daily</option>
          <option value="weekly">weekly</option>
          <option value="monthly">monthly</option>
        </select>
        {value.type === 'monthly' ? (
          <>
            <span className="text-[13px] text-content-muted">on the</span>
            <select aria-label="Week of month" value={value.frame} onChange={(e) => onChange({ ...value, frame: e.target.value as Frame })} className={sel}>
              <option value="first">first</option>
              <option value="mid">15th</option>
              <option value="last">last</option>
            </select>
            {value.frame !== 'mid' ? (
              <select aria-label="Day" value={value.day ?? ''} onChange={(e) => onChange({ ...value, day: (e.target.value || null) as Day | null })} className={sel}>
                <option value="">day of the month</option>
                {DAYS.map((d) => <option key={d} value={d}>{DAY_LABEL[d]}</option>)}
              </select>
            ) : null}
          </>
        ) : null}
        {value.type === 'weekly' ? (
          <>
            <span className="text-[13px] text-content-muted">on</span>
            <select aria-label="Weekday" value={value.day ?? 'mon'} onChange={(e) => onChange({ ...value, day: e.target.value as Day })} className={sel}>
              {DAYS.map((d) => <option key={d} value={d}>{DAY_LABEL[d]}</option>)}
            </select>
          </>
        ) : null}
        {value.type !== 'hourly' ? (
          <>
            <span className="text-[13px] text-content-muted">at</span>
            <select aria-label="Hour" value={value.hour} onChange={(e) => onChange({ ...value, hour: Number(e.target.value) })} className={sel}>
              {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{formatHour(h)}</option>)}
            </select>
          </>
        ) : null}
      </div>
      <div className="text-[12px] text-content-muted">
        {describeSchedule(value)}
        {tz ? <span className="text-content-subtle"> · scheduled in {tz}</span> : null}
        {upcoming.length ? <div className="mt-0.5">Next, in your time: {upcoming.map(fmtWhen).join(' · ')}</div> : null}
      </div>
    </div>
  )
}

interface ChannelDraft {
  email: boolean
  recipients: metabase.MbRecipient[]
  slack: boolean
  slackChannel: string
}

function draftFrom(channels: metabase.MbChannel[] | undefined): ChannelDraft {
  const e = channels?.find((c) => c.channel_type === 'email')
  const s = channels?.find((c) => c.channel_type === 'slack')
  return { email: e ? e.enabled !== false : true, recipients: e?.recipients ?? [], slack: !!s && s.enabled !== false, slackChannel: s?.details?.channel ?? '' }
}

function channelsFrom(d: ChannelDraft, s: Schedule, specs?: metabase.MbPulseFormInput): metabase.MbChannel[] {
  const sched = toChannelSchedule(s)
  const out: metabase.MbChannel[] = []
  if (d.email && specs?.channels?.email?.configured !== false) {
    out.push({ channel_type: 'email', enabled: true, ...sched, recipients: d.recipients.map((r) => (r.id != null ? { id: r.id, email: r.email } : { email: r.email })), details: {} })
  }
  if (d.slack && d.slackChannel.trim()) {
    out.push({ channel_type: 'slack', enabled: true, ...sched, recipients: [], details: { channel: d.slackChannel.trim() } })
  }
  return out
}

function ChannelsEditor({ value, onChange, specs }: { value: ChannelDraft; onChange(d: ChannelDraft): void; specs?: metabase.MbPulseFormInput }) {
  const users = useMbUsers()
  const me = useMbUser()
  const toast = useToast()
  const [entry, setEntry] = useState('')
  const emailOk = specs?.channels?.email?.configured !== false
  const slackOk = !!specs?.channels?.slack?.configured
  const slackOptions = specs?.channels?.slack?.fields?.find((f) => f.name === 'channel')?.options ?? []
  const add = (raw: string) => {
    const v = raw.trim()
    if (!v) return
    // A Metabase user's name on its own, or a typed / pasted list of addresses.
    const named = users.data?.find((x) => x.common_name?.toLowerCase() === v.toLowerCase())
    const { emails, invalid } = named?.email ? { emails: [named.email], invalid: [] } : parseRecipients(v)
    const have = new Set(value.recipients.map((r) => r.email.toLowerCase()))
    const added: metabase.MbRecipient[] = []
    for (const email of emails) {
      if (have.has(email.toLowerCase())) continue
      have.add(email.toLowerCase())
      const u = users.data?.find((x) => x.email?.toLowerCase() === email.toLowerCase())
      added.push(u?.id != null ? { id: u.id, email: u.email ?? email, common_name: u.common_name } : { email })
    }
    if (added.length) onChange({ ...value, recipients: [...value.recipients, ...added] })
    if (invalid.length) toast.warning(invalid.length === 1 ? `“${invalid[0]}” isn’t an email address` : `${invalid.length} entries aren’t email addresses`, { description: invalid.length > 1 ? invalid.slice(0, 5).join(', ') : undefined })
    setEntry(invalid.join(', '))
  }
  const meIn = !!me.data?.email && value.recipients.some((r) => r.email.toLowerCase() === me.data!.email.toLowerCase())
  return (
    <div className="space-y-3">
      <div className={cn('rounded-lg border border-edge-default p-3', !emailOk && 'opacity-60')}>
        <Checkbox label={<span className="inline-flex items-center gap-1.5"><Icon name="mail" size={14} /> Email</span>} description={emailOk ? undefined : 'Email (SMTP) isn’t configured in Metabase.'} checked={value.email && emailOk} disabled={!emailOk} onChange={(e) => onChange({ ...value, email: (e.target as HTMLInputElement).checked })} />
        {value.email && emailOk ? (
          <div className="mt-2 space-y-2">
            <div className="flex flex-wrap gap-1.5">
              {value.recipients.map((r) => (
                <span key={r.email} className="inline-flex items-center gap-1 rounded-full bg-surface-sunken px-2 py-0.5 text-[12px] text-content ring-1 ring-inset ring-edge-default">
                  {r.common_name ?? r.email}
                  <button type="button" aria-label={`Remove ${r.email}`} onClick={() => onChange({ ...value, recipients: value.recipients.filter((x) => x.email !== r.email) })} className="text-content-subtle hover:text-content">
                    <Icon name="x" size={11} />
                  </button>
                </span>
              ))}
            </div>
            <Input
              list="bi-users"
              value={entry}
              placeholder="Add people or paste a list of emails, then Enter"
              onChange={(e) => setEntry(e.target.value)}
              onPaste={(e) => {
                const text = e.clipboardData.getData('text')
                if (/[\s,;]/.test(text.trim())) {
                  e.preventDefault()
                  add(text)
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ',') {
                  e.preventDefault()
                  add(entry)
                }
              }}
              onBlur={() => add(entry)}
            />
            <datalist id="bi-users">
              {(users.data ?? []).map((u) => <option key={u.id ?? u.email} value={u.email}>{u.common_name}</option>)}
            </datalist>
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-content-subtle">
              <span>{value.recipients.length} recipient{value.recipients.length === 1 ? '' : 's'}</span>
              {me.data?.email && !meIn ? <button type="button" onClick={() => add(me.data!.email)} className="font-medium text-brand-700 hover:underline dark:text-brand-300">Add me</button> : null}
              {value.recipients.length > 1 ? <button type="button" onClick={() => onChange({ ...value, recipients: [] })} className="font-medium text-content-muted hover:text-content">Clear all</button> : null}
            </div>
            {users.isError && classifyMbError(users.error).kind === 'forbidden' ? <div className="text-[11px] text-content-subtle">Your account can’t list Metabase users — type email addresses.</div> : null}
          </div>
        ) : null}
      </div>
      <div className={cn('rounded-lg border border-edge-default p-3', !slackOk && 'opacity-60')}>
        <Checkbox label={<span className="inline-flex items-center gap-1.5"><Icon name="slack" size={14} /> Slack</span>} description={slackOk ? undefined : 'Slack isn’t connected to Metabase.'} checked={value.slack && slackOk} disabled={!slackOk} onChange={(e) => onChange({ ...value, slack: (e.target as HTMLInputElement).checked })} />
        {value.slack && slackOk ? (
          <div className="mt-2">
            {slackOptions.length ? (
              <select aria-label="Slack channel" value={value.slackChannel} onChange={(e) => onChange({ ...value, slackChannel: e.target.value })} className="h-9 w-full rounded-md border border-edge-default bg-surface-raised px-2 text-[13px] text-content">
                <option value="">Pick a channel…</option>
                {slackOptions.map((o) => <option key={o} value={o}>{o}</option>)}
              </select>
            ) : (
              <Input value={value.slackChannel} onChange={(e) => onChange({ ...value, slackChannel: e.target.value })} placeholder="#channel" />
            )}
          </div>
        ) : null}
      </div>
    </div>
  )
}

function channelProblem(d: ChannelDraft, specs?: metabase.MbPulseFormInput): string | null {
  const emailOn = d.email && specs?.channels?.email?.configured !== false
  const slackOn = d.slack && !!specs?.channels?.slack?.configured
  if (!emailOn && !slackOn) return 'Turn on at least one channel.'
  if (emailOn && !d.recipients.length && !slackOn) return 'Add at least one email recipient.'
  if (slackOn && !d.slackChannel.trim()) return 'Pick a Slack channel.'
  return null
}

function SubscriptionEditor({ draft, specs, tz, onClose }: { draft: SubDraft; specs?: metabase.MbPulseFormInput; tz?: string; onClose(): void }) {
  const toast = useToast()
  const invalidate = useInvalidateBi()
  const dashboards = useDashboardIndex()
  /** The subscription being edited; null when creating (from scratch, a copy, or a deep link). */
  const initial = draft.kind === 'edit' ? draft.item : null
  const from = draft.kind === 'new' ? null : draft.item
  const [dashId, setDashId] = useState<number | null>(from?.dashboard_id ?? (draft.kind === 'new' ? draft.dashboardId ?? null : null))
  const [name, setName] = useState(draft.kind === 'copy' ? `${draft.item.name} (copy)` : (from?.name ?? ''))
  const [sched, setSched] = useState<Schedule>(from ? fromChannel(primaryChannel(from.channels)) : { ...DEFAULT_SCHEDULE })
  const [ch, setCh] = useState<ChannelDraft>(draftFrom(from?.channels))
  const [skipEmpty, setSkipEmpty] = useState(from?.skip_if_empty ?? true)
  const [attach, setAttach] = useState<'none' | 'csv' | 'xls'>(from?.cards.some((c) => c.include_xls) ? 'xls' : from?.cards.some((c) => c.include_csv) ? 'csv' : 'none')
  const [busy, setBusy] = useState<'save' | 'test' | null>(null)

  useEffect(() => {
    if (!initial && dashId && !name) setName(dashboards.data?.find((d) => d.id === dashId)?.name ?? '')
  }, [dashId]) // eslint-disable-line react-hooks/exhaustive-deps

  const problem = !dashId ? 'Pick a dashboard.' : channelProblem(ch, specs)

  const build = async (): Promise<metabase.MbPulseInput> => {
    const detail = await metabaseClient.getDashboardDetail(dashId!)
    const cards: metabase.MbPulseCard[] = detail.dashcards
      .filter((dc) => dc.card_id != null)
      .map((dc) => ({ id: dc.card_id!, include_csv: attach === 'csv', include_xls: attach === 'xls', dashboard_card_id: dc.id, dashboard_id: detail.id }))
    if (!cards.length) throw new Error('This dashboard has no question cards to send — add a saved question to it first.')
    return { name: name.trim() || detail.name, cards, channels: channelsFrom(ch, sched, specs), dashboard_id: detail.id, collection_id: detail.collection_id ?? null, skip_if_empty: skipEmpty, parameters: from?.parameters ?? [] }
  }

  const save = async () => {
    setBusy('save')
    try {
      const body = await build()
      if (initial) await metabaseClient.updateSubscription(initial.id, body)
      else await metabaseClient.createSubscription(body)
      invalidate(['subscriptions'])
      toast.success(initial ? 'Subscription updated' : 'Subscription created', { description: describeSchedule(sched) })
      onClose()
    } catch (e) {
      toast.error('Couldn’t save the subscription', { description: errorToast(e) })
    } finally {
      setBusy(null)
    }
  }
  const test = async () => {
    setBusy('test')
    try {
      await metabaseClient.testSubscription({ ...(await build()), skip_if_empty: false })
      toast.success('Test sent', { description: 'Check the inbox / channel.' })
    } catch (e) {
      toast.error('Couldn’t send the test', { description: errorToast(e) })
    } finally {
      setBusy(null)
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      title={initial ? 'Edit subscription' : draft.kind === 'copy' ? 'Duplicate subscription' : 'New dashboard subscription'}
      width="lg"
      branded
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          {problem ? <span className="mr-auto text-[12px] text-content-muted">{problem}</span> : null}
          <Button leading={<Icon name="send" size={13} />} disabled={!!problem} loading={busy === 'test'} onClick={test}>Send test</Button>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!!problem} loading={busy === 'save'} onClick={save}>{initial ? 'Save' : 'Create'}</Button>
        </div>
      }
    >
      <div className="space-y-4">
        <Field label="Dashboard" required>
          {dashboards.isLoading ? (
            <Spinner />
          ) : dashboards.isError ? (
            <InlineError error={dashboards.error} />
          ) : (
            <select value={dashId ?? ''} onChange={(e) => setDashId(e.target.value ? Number(e.target.value) : null)} disabled={!!initial} className="h-9 w-full rounded-md border border-edge-default bg-surface-raised px-2 text-[13px] text-content">
              <option value="">Pick a dashboard…</option>
              {(dashboards.data ?? []).map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
          )}
        </Field>
        <Field label="Name">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Defaults to the dashboard name" />
        </Field>
        <Field label="Schedule">
          <ScheduleBuilder value={sched} onChange={setSched} tz={tz} />
        </Field>
        <Field label="Deliver to">
          <ChannelsEditor value={ch} onChange={setCh} specs={specs} />
        </Field>
        <div className="flex flex-col gap-2">
          <Checkbox label="Don’t send if every card is empty" checked={skipEmpty} onChange={(e) => setSkipEmpty((e.target as HTMLInputElement).checked)} />
        </div>
        <Field label="Attach results" hint="Each question’s rows, as a file on the email.">
          <Segmented<'none' | 'csv' | 'xls'>
            ariaLabel="Attachment"
            value={attach}
            onChange={setAttach}
            options={[
              { value: 'none', label: 'No attachment' },
              { value: 'csv', label: 'CSV' },
              { value: 'xls', label: 'Excel (XLSX)' },
            ]}
          />
        </Field>
      </div>
    </Modal>
  )
}

function hasGoal(c?: metabase.MbCard): boolean {
  const s = c?.visualization_settings ?? {}
  return s['graph.goal_value'] != null || s['progress.goal'] != null
}

function AlertEditor({ draft, specs, tz, onClose }: { draft: AlertDraft; specs?: metabase.MbPulseFormInput; tz?: string; onClose(): void }) {
  const toast = useToast()
  const invalidate = useInvalidateBi()
  const cards = useCards()
  const initial = draft.kind === 'edit' ? draft.item : null
  const from = draft.kind === 'new' ? null : draft.item
  const [cardId, setCardId] = useState<number | null>(from?.card.id ?? (draft.kind === 'new' ? draft.questionId ?? null : null))
  const [cond, setCond] = useState<'rows' | 'above' | 'below'>(from ? (from.alert_condition === 'rows' ? 'rows' : from.alert_above_goal ? 'above' : 'below') : 'rows')
  const [firstOnly, setFirstOnly] = useState(from?.alert_first_only ?? false)
  const [csv, setCsv] = useState(!!from?.card.include_csv)
  const [sched, setSched] = useState<Schedule>(from ? fromChannel(primaryChannel(from.channels)) : { ...DEFAULT_SCHEDULE, type: 'hourly' })
  const [ch, setCh] = useState<ChannelDraft>(draftFrom(from?.channels))
  const [busy, setBusy] = useState(false)
  const [q, setQ] = useState('')
  const card = cards.data?.find((c) => c.id === cardId)
  const goalOk = hasGoal(card)
  const list = useMemo(() => {
    const f = q.trim().toLowerCase()
    return (cards.data ?? []).filter((c) => !c.archived && (!f || c.name.toLowerCase().includes(f))).slice(0, 300)
  }, [cards.data, q])
  const problem = !cardId ? 'Pick a question.' : cond !== 'rows' && !goalOk ? 'Goal alerts need a goal line set on the question in Metabase.' : channelProblem(ch, specs)

  const save = async () => {
    if (!cardId) return
    setBusy(true)
    const body: metabase.MbAlertInput = {
      card: { id: cardId, include_csv: csv, include_xls: false, dashboard_card_id: null },
      alert_condition: cond === 'rows' ? 'rows' : 'goal',
      alert_above_goal: cond === 'rows' ? null : cond === 'above',
      alert_first_only: firstOnly,
      channels: channelsFrom(ch, sched, specs),
    }
    try {
      if (initial) await metabaseClient.updateAlert(initial.id, body)
      else await metabaseClient.createAlert(body)
      invalidate(['alerts'])
      toast.success(initial ? 'Alert updated' : 'Alert created', { description: `Checked ${lowerFirst(describeSchedule(sched))}` })
      onClose()
    } catch (e) {
      toast.error('Couldn’t save the alert', { description: errorToast(e) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      title={initial ? 'Edit alert' : draft.kind === 'copy' ? 'Duplicate alert' : 'New question alert'}
      width="lg"
      branded
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          {problem ? <span className="mr-auto text-[12px] text-content-muted">{problem}</span> : null}
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!!problem} loading={busy} onClick={save}>{initial ? 'Save' : 'Create'}</Button>
        </div>
      }
    >
      <div className="space-y-4">
        <Field label="Question" required>
          {initial ? (
            <div className="text-[13px] font-medium text-content">{initial.card.name ?? card?.name}</div>
          ) : cards.isError ? (
            <InlineError error={cards.error} />
          ) : (
            <div className="space-y-1.5">
              <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter questions…" />
              <select size={6} value={cardId ?? ''} onChange={(e) => setCardId(Number(e.target.value))} aria-label="Question" className="w-full rounded-md border border-edge-default bg-surface-raised p-1 text-[13px] text-content">
                {list.map((c) => <option key={c.id} value={c.id}>{c.name} — {c.collection?.name ?? 'Our analytics'}</option>)}
              </select>
            </div>
          )}
        </Field>
        <Field label="Alert me">
          <Segmented<'rows' | 'above' | 'below'>
            ariaLabel="Condition"
            value={cond}
            onChange={setCond}
            options={[
              { value: 'rows', label: 'When it has results' },
              { value: 'above', label: 'Goes above goal', disabled: !goalOk, title: goalOk ? undefined : 'Set a goal line on the question in Metabase first' },
              { value: 'below', label: 'Goes below goal', disabled: !goalOk, title: goalOk ? undefined : 'Set a goal line on the question in Metabase first' },
            ]}
          />
        </Field>
        <div className="flex flex-col gap-2">
          <Checkbox label="Only alert the first time" description="Then the alert removes itself." checked={firstOnly} onChange={(e) => setFirstOnly((e.target as HTMLInputElement).checked)} />
          <Checkbox label="Attach the results as CSV" checked={csv} onChange={(e) => setCsv((e.target as HTMLInputElement).checked)} />
        </div>
        <Field label="Check">
          <ScheduleBuilder value={sched} onChange={setSched} tz={tz} label="Check" />
        </Field>
        <Field label="Notify">
          <ChannelsEditor value={ch} onChange={setCh} specs={specs} />
        </Field>
      </div>
    </Modal>
  )
}

