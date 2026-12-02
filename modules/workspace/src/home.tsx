import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useRouter } from '@tanstack/react-router'
import { CONSOLE_PERMISSIONS, EmptyState, ErrorBoundary, PageHeader, SETTINGS_CATEGORIES, useAccessReview } from '@adhar/shell-ui'
import { cn } from '@adhar/utils'
import { PrimaryButton } from './components/section-shell.tsx'
import { Organization } from './views/organization.tsx'
import { Members } from './views/members.tsx'
import { Teams } from './views/teams.tsx'
import { RolesPermissions } from './views/roles.tsx'
import { Projects } from './views/projects.tsx'
import { Environments } from './views/environments.tsx'
import { Integrations } from './views/integrations.tsx'
import { Tokens } from './views/tokens.tsx'
import { AuditLog } from './views/audit-log.tsx'
import { Plan } from './views/plan.tsx'
import { UsageView } from './views/usage.tsx'
import { Webhooks } from './views/webhooks.tsx'
import { DangerZone } from './views/danger-zone.tsx'
import { Theming } from './views/theming.tsx'
import { CloudProviders } from './views/cloud-providers.tsx'
import { Sso } from './views/sso.tsx'
import { Mfa } from './views/mfa-session.tsx'
import { IpAllowlist } from './views/ip-allowlist.tsx'
import { SecurityPolicies } from './views/security-policies.tsx'
import { Compliance } from './views/compliance.tsx'
import { Approvals } from './views/approvals.tsx'
import { PaymentMethods } from './views/payment-methods.tsx'
import { Invoices } from './views/invoices.tsx'
import { CostCenters } from './views/cost-centers.tsx'
import { Budgets } from './views/budgets.tsx'
import { CostAllocation } from './views/cost-allocation.tsx'
import { BrandingLocale } from './views/branding.tsx'
import { WorkspaceDefaults } from './views/defaults.tsx'
import { NotificationRouting } from './views/notification-routing.tsx'
import { FeatureFlags } from './views/feature-flags.tsx'
import { Invitations } from './views/invitations.tsx'
import { EmailSettings } from './views/email.tsx'
import { RoleBadge } from './components/role-gate.tsx'
import { useWorkspaceMe } from './data/client.ts'

type Section =
  | 'organization'
  | 'branding'
  | 'defaults'
  | 'notifications'
  | 'features'
  | 'members'
  | 'invitations'
  | 'email'
  | 'teams'
  | 'roles'
  | 'sso'
  | 'mfa'
  | 'ip-allowlist'
  | 'security'
  | 'audit'
  | 'compliance'
  | 'approvals'
  | 'clouds'
  | 'projects'
  | 'environments'
  | 'integrations'
  | 'tokens'
  | 'webhooks'
  | 'plan'
  | 'usage'
  | 'payments'
  | 'invoices'
  | 'cost-centers'
  | 'budgets'
  | 'allocation'
  | 'theming'
  | 'danger'

interface NavItem {
  id: Section
  label: string
  description?: string
  icon: ReactNode
  /**
   * The Kubernetes RBAC read this page needs (docs/rbac.md). Only the audit
   * trail and billing are read-guarded by the BFF; every other page is
   * readable by any member, with its writes gated inside the page.
   */
  read?: 'audit' | 'billing'
}
interface Group {
  label: string
  caption?: string
  items: NavItem[]
}

const GROUP_DEFS: Group[] = [
  {
    label: 'Organization',
    caption: 'Identity, people, and access shape',
    items: [
      { id: 'organization', label: 'General', description: 'Name, domain, region, SSO realm', icon: <IconOrg /> },
      { id: 'branding', label: 'Branding & locale', description: 'Logo, brand color, timezone', icon: <IconBrush /> },
      { id: 'members', label: 'Members', description: 'People & lifecycle', icon: <IconUsers /> },
      { id: 'invitations', label: 'Invitations', description: 'Invite people to join, or to create an organization', icon: <IconMail /> },
      { id: 'teams', label: 'Teams', description: 'Group people for access grants', icon: <IconTeam /> },
      { id: 'roles', label: 'Roles & permissions', description: 'Built-in + custom RBAC matrix', icon: <IconShield /> },
    ],
  },
  {
    label: 'Identity & access',
    caption: 'Authentication & authorization',
    items: [
      { id: 'sso', label: 'SSO & SCIM', description: 'OIDC / SAML / SCIM provisioning', icon: <IconKey /> },
      { id: 'mfa', label: 'MFA & sessions', description: 'Factors, step-up, lifetimes', icon: <IconLock /> },
      { id: 'ip-allowlist', label: 'IP allowlist', description: 'CIDR-based access control', icon: <IconNetwork /> },
    ],
  },
  {
    label: 'Security & compliance',
    caption: 'Policy, audit, frameworks',
    items: [
      { id: 'security', label: 'Security policies', description: 'Passwords, signing, encryption', icon: <IconBolt /> },
      { id: 'audit', label: 'Audit log', description: 'Who did what, when, from where', icon: <IconBookOpen />, read: 'audit' },
      { id: 'compliance', label: 'Compliance', description: 'SOC 2, ISO, GDPR, HIPAA, PCI', icon: <IconCert /> },
      { id: 'approvals', label: 'Approval policies', description: 'Multi-person approval gates', icon: <IconCheckList /> },
    ],
  },
  {
    label: 'Workloads',
    caption: 'Clouds, projects, environments',
    items: [
      { id: 'clouds', label: 'Cloud providers', description: 'AWS · GCP · Azure · Civo · DO · On-prem', icon: <IconCloud /> },
      { id: 'projects', label: 'Projects', description: 'Repos, apps, environments', icon: <IconFolder /> },
      { id: 'environments', label: 'Environments', description: 'Dev → staging → prod', icon: <IconCloud /> },
      { id: 'defaults', label: 'Resource defaults', description: 'What new resources inherit', icon: <IconSliders /> },
    ],
  },
  {
    label: 'Connectivity',
    caption: 'Tools, tokens, events',
    items: [
      { id: 'integrations', label: 'Integrations', description: 'Backing tool wiring', icon: <IconPlug /> },
      { id: 'tokens', label: 'API tokens', description: 'Org tokens for CI', icon: <IconTokens /> },
      { id: 'webhooks', label: 'Webhooks', description: 'Outbound events', icon: <IconWebhook /> },
      { id: 'notifications', label: 'Notification routing', description: 'Where org events go', icon: <IconBell /> },
      { id: 'email', label: 'Email', description: 'The platform\'s mail server (platform admins)', icon: <IconMail /> },
    ],
  },
  {
    label: 'Billing & finance',
    caption: 'Plan, invoices, costs',
    items: [
      { id: 'plan', label: 'Plan', description: 'Tier, seats, renewal', icon: <IconCreditCard />, read: 'billing' },
      { id: 'usage', label: 'Usage & quotas', description: 'Real-time consumption', icon: <IconGauge />, read: 'billing' },
      { id: 'payments', label: 'Payment methods', description: 'Card · ACH · invoice', icon: <IconCard />, read: 'billing' },
      { id: 'invoices', label: 'Invoices', description: 'Statements + line items', icon: <IconInvoice />, read: 'billing' },
      { id: 'cost-centers', label: 'Cost centers', description: 'Chargeback structure', icon: <IconBuilding />, read: 'billing' },
      { id: 'budgets', label: 'Budgets', description: 'Caps, alerts, forecasts', icon: <IconTarget />, read: 'billing' },
      { id: 'allocation', label: 'Cost allocation', description: 'Spend by project / team / cluster', icon: <IconPieChart />, read: 'billing' },
    ],
  },
  {
    label: 'Preferences',
    caption: 'Previews, appearance, and the danger zone',
    items: [
      { id: 'features', label: 'Feature previews', description: 'Opt-in console capabilities', icon: <IconFlag /> },
      { id: 'theming', label: 'Theming', description: 'Color presets', icon: <IconPalette /> },
      { id: 'danger', label: 'Delete org', description: 'Irreversible', icon: <IconAlert /> },
    ],
  },
]

/**
 * The categories — and which pages each holds, in tab order — come from the
 * shared registry the main sidebar is built from (shell-ui
 * settings-sections.ts); GROUP_DEFS above only supplies each page's label,
 * icon and permissions.
 */
const ITEM_BY_ID = new Map(GROUP_DEFS.flatMap((g) => g.items).map((it) => [it.id, it] as const))
const GROUPS: Group[] = SETTINGS_CATEGORIES.map((c) => ({
  label: c.label,
  caption: c.caption,
  items: c.sections.map((id) => ITEM_BY_ID.get(id as Section)).filter((it): it is NavItem => Boolean(it)),
}))

const ALL_SECTIONS = new Set<Section>(GROUPS.flatMap((g) => g.items.map((i) => i.id)))

function coerce(section?: string): Section {
  return section && ALL_SECTIONS.has(section as Section) ? (section as Section) : 'organization'
}

export default function WorkspaceHome({ section: urlSection }: { section?: string } = {}) {
  const [section, setSection] = useState<Section>(() => coerce(urlSection))
  const me = useWorkspaceMe()
  const auditRead = useAccessReview(CONSOLE_PERMISSIONS.auditView)
  const billingRead = useAccessReview(CONSOLE_PERMISSIONS.billingView)
  // useRouter({ warn: false }) is null when this remote does not share the
  // host's router; fall back to a plain URL change the host router hears.
  const router = useRouter({ warn: false })

  useEffect(() => {
    setSection(coerce(urlSection))
  }, [urlSection])

  // Only what this person may read; a category with nothing readable is
  // hidden. A page drops out only once its read is KNOWN denied — while the
  // answer loads everything shows, rather than flashing and jumping.
  const auditDenied = auditRead.results.some((r) => r === false)
  const billingDenied = billingRead.results.some((r) => r === false)
  const groups = useMemo(
    () =>
      GROUPS.map((g) => ({
        ...g,
        items: g.items.filter((it) => !(it.read === 'audit' && auditDenied) && !(it.read === 'billing' && billingDenied)),
      })).filter((g) => g.items.length > 0),
    [auditDenied, billingDenied],
  )
  const activeGroup = groups.find((g) => g.items.some((i) => i.id === section)) ?? groups[0]
  const activeItem = activeGroup?.items.find((i) => i.id === section) ?? activeGroup?.items[0]

  /** Change page AND the URL, so the console sidebar, Back and shared links agree. */
  const go = (id: Section) => {
    setSection(id)
    if (router) {
      void router.navigate({ to: '/settings', search: { section: id } as never })
    } else {
      history.pushState(history.state, '', `/settings?section=${encodeURIComponent(id)}`)
      globalThis.dispatchEvent(new PopStateEvent('popstate', { state: history.state }))
    }
  }

  return (
    <div className="space-y-5">
      <PageHeader
        title={activeGroup?.label ?? 'Workspace settings'}
        // The signed-in user's role here — admin or member, from the
        // organisation's Keycloak groups (or a platform admin group). What they
        // may DO is still asked per action on each page.
        badge={me.data?.role ? <RoleBadge role={me.data.role} via={me.data.via} /> : undefined}
      />

      {activeGroup?.caption ? <p className="-mt-5 text-[13px] text-content-muted">{activeGroup.caption}</p> : null}

      {/* The tabs and the page they open are one white surface, set on the
          tinted canvas — the tab row is that surface's header. */}
      <section className="overflow-hidden rounded-2xl border border-edge-default bg-surface-raised shadow-sm">
        {activeGroup ? <CategoryTabs group={activeGroup} active={activeItem?.id} onPick={go} /> : null}
        <div id="settings-panel" role="tabpanel" aria-label={activeItem?.label} className="min-w-0 space-y-6 p-5 sm:p-6">
          {/* One page failing must not blank the whole settings screen. */}
          <ErrorBoundary key={activeItem?.id}>
            {/* A personal tenant has no organisation to configure: one state
                instead of a 409 on every page. The palette is per device, so
                Theming still works there. */}
            {me.data && me.data.org === null && activeItem?.id !== 'theming'
              ? <NoOrganization onboard={() => (router ? void router.navigate({ to: '/onboarding' }) : globalThis.location.assign('/onboarding'))} />
              : <SectionBody section={activeItem?.id ?? 'organization'} />}
          </ErrorBoundary>
        </div>
      </section>
    </div>
  )
}

/**
 * The pages of one category as tabs. The category itself is chosen in the main
 * sidebar; this row moves between its pages. Arrow keys / Home / End move
 * between tabs, and every pick updates the URL through the caller.
 */
function CategoryTabs({ group, active, onPick }: { group: Group; active?: Section; onPick(id: Section): void }) {
  const refs = useRef(new Map<Section, HTMLButtonElement | null>())
  const items = group.items
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) return
    e.preventDefault()
    const i = Math.max(0, items.findIndex((it) => it.id === active))
    const n = items.length
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : (i + (e.key === 'ArrowRight' ? 1 : -1) + n) % n
    onPick(items[next].id)
    refs.current.get(items[next].id)?.focus()
  }
  return (
    <div>
      <div className="overflow-x-auto border-b border-edge-default px-3 pt-2 [scrollbar-width:none]">
        <div
          role="tablist"
          aria-label={group.label}
          onKeyDown={onKey}
          className="flex min-w-max items-end gap-1"
        >
          {items.map((it) => {
            const on = it.id === active
            const danger = it.id === 'danger'
            return (
              <button
                key={it.id}
                ref={(el) => {
                  refs.current.set(it.id, el)
                }}
                type="button"
                role="tab"
                aria-selected={on}
                aria-controls="settings-panel"
                tabIndex={on ? 0 : -1}
                title={it.description}
                onClick={() => onPick(it.id)}
                className={cn(
                  'group relative inline-flex items-center gap-2 whitespace-nowrap rounded-t-lg border-b-2 px-3.5 py-2.5 text-[13px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40',
                  on
                    ? danger
                      ? 'border-rose-600 bg-rose-50/60 text-rose-700 dark:bg-rose-500/10 dark:text-rose-300'
                      : 'border-brand-600 bg-brand-50/60 text-brand-700 dark:border-brand-400 dark:bg-brand-500/10 dark:text-brand-300'
                    : danger
                      ? 'border-transparent text-rose-700/80 hover:border-rose-300 hover:text-rose-700 dark:text-rose-300/80'
                      : 'border-transparent text-content-muted hover:border-edge-strong hover:bg-surface-sunken/60 hover:text-content',
                )}
              >
                <span
                  className={cn(
                    'flex h-6 w-6 items-center justify-center rounded-md transition-colors',
                    on
                      ? danger
                        ? 'bg-rose-600 text-white'
                        : 'bg-brand-600 text-white shadow-sm shadow-brand-600/30'
                      : 'bg-surface-sunken text-content-subtle group-hover:text-content',
                  )}
                >
                  {it.icon}
                </span>
                {it.label}
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )
}

function NoOrganization({ onboard }: { onboard(): void }) {
  return (
    <EmptyState
      title="No organization open"
      description="Settings belong to an organization, and you have none open. If an admin added you to one, open it from the organization switcher — being added never moves you into an organization by itself. Otherwise create one, or ask an organization admin to add you."
      action={<PrimaryButton onClick={onboard}>Create an organization</PrimaryButton>}
    />
  )
}

function SectionBody({ section }: { section: Section }) {
  switch (section) {
    case 'organization': return <Organization />
    case 'branding': return <BrandingLocale />
    case 'defaults': return <WorkspaceDefaults />
    case 'notifications': return <NotificationRouting />
    case 'features': return <FeatureFlags />
    case 'members': return <Members />
    case 'invitations': return <Invitations />
    case 'email': return <EmailSettings />
    case 'teams': return <Teams />
    case 'roles': return <RolesPermissions />
    case 'sso': return <Sso />
    case 'mfa': return <Mfa />
    case 'ip-allowlist': return <IpAllowlist />
    case 'security': return <SecurityPolicies />
    case 'audit': return <AuditLog />
    case 'compliance': return <Compliance />
    case 'approvals': return <Approvals />
    case 'clouds': return <CloudProviders />
    case 'projects': return <Projects />
    case 'environments': return <Environments />
    case 'integrations': return <Integrations />
    case 'tokens': return <Tokens />
    case 'webhooks': return <Webhooks />
    case 'plan': return <Plan />
    case 'usage': return <UsageView />
    case 'payments': return <PaymentMethods />
    case 'invoices': return <Invoices />
    case 'cost-centers': return <CostCenters />
    case 'budgets': return <Budgets />
    case 'allocation': return <CostAllocation />
    case 'theming': return <Theming />
    case 'danger': return <DangerZone />
  }
}

/* ─────────── inline icons ─────────── */
const ic = 'h-3.5 w-3.5'
function IconOrg() { return <svg className={ic} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M3 21h18"/><path d="M5 21V7l7-4 7 4v14"/><path d="M9 9h.01"/><path d="M9 13h.01"/><path d="M9 17h.01"/><path d="M15 9h.01"/><path d="M15 13h.01"/><path d="M15 17h.01"/></svg> }
function IconUsers() { return <svg className={ic} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg> }
function IconTeam() { return <svg className={ic} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><circle cx="9" cy="7" r="4"/><path d="M3 21v-2a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v2"/><path d="M16 11a3 3 0 1 0-3-3"/><path d="M21 21v-2a4 4 0 0 0-3-3.87"/></svg> }
function IconShield() { return <svg className={ic} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg> }
function IconKey() { return <svg className={ic} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="m21 2-9.6 9.6"/><circle cx="7.5" cy="15.5" r="5.5"/><path d="m18 6 3 3"/><path d="m15 9 3 3"/></svg> }
function IconLock() { return <svg className={ic} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg> }
function IconNetwork() { return <svg className={ic} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><circle cx="12" cy="12" r="10"/><path d="M2 12h20"/><path d="M12 2a15 15 0 0 1 4 10 15 15 0 0 1-4 10 15 15 0 0 1-4-10 15 15 0 0 1 4-10z"/></svg> }
function IconBolt() { return <svg className={ic} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/></svg> }
function IconBookOpen() { return <svg className={ic} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2Z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7Z"/></svg> }
function IconCert() { return <svg className={ic} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><circle cx="12" cy="9" r="6"/><path d="m9 14-2 7 5-2 5 2-2-7"/></svg> }
function IconCheckList() { return <svg className={ic} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="m3 7 2 2 4-4"/><path d="m3 14 2 2 4-4"/><path d="M13 6h8"/><path d="M13 13h8"/><path d="M13 20h8"/></svg> }
function IconFolder() { return <svg className={ic} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg> }
function IconCloud() { return <svg className={ic} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M17 18a5 5 0 0 0-1.4-9.8 7 7 0 0 0-13 3 5 5 0 0 0 .9 9.8H17"/></svg> }
function IconPlug() { return <svg className={ic} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M9 2v6"/><path d="M15 2v6"/><path d="M5 8h14v3a7 7 0 0 1-14 0V8z"/><path d="M12 18v4"/></svg> }
function IconTokens() { return <svg className={ic} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M3 6h18"/><path d="M3 12h18"/><path d="M3 18h18"/></svg> }
function IconWebhook() { return <svg className={ic} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M18 16.98c2.69-.07 4.34-3.86 2.62-6.04"/><path d="M5.71 8.27c.85-1.5 3.21-2.39 4.93-1.16"/><circle cx="6.5" cy="17.5" r="2.5"/><circle cx="17.5" cy="6.5" r="2.5"/><circle cx="11" cy="13" r="2.5"/></svg> }
function IconCreditCard() { return <svg className={ic} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/></svg> }
function IconGauge() { return <svg className={ic} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="m12 14 4-4"/><path d="M3 12a9 9 0 1 1 18 0"/></svg> }
function IconCard() { return <svg className={ic} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><rect x="2" y="6" width="20" height="13" rx="2"/><path d="M2 11h20"/></svg> }
function IconInvoice() { return <svg className={ic} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M9 13h6"/><path d="M9 17h6"/></svg> }
function IconBuilding() { return <svg className={ic} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><rect x="4" y="2" width="16" height="20" rx="2"/><path d="M9 22v-4h6v4"/><path d="M8 6h.01"/><path d="M16 6h.01"/><path d="M12 6h.01"/><path d="M8 10h.01"/><path d="M16 10h.01"/><path d="M12 10h.01"/><path d="M8 14h.01"/><path d="M16 14h.01"/><path d="M12 14h.01"/></svg> }
function IconTarget() { return <svg className={ic} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/></svg> }
function IconPieChart() { return <svg className={ic} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M21.21 15.89A10 10 0 1 1 8 2.83"/><path d="M22 12A10 10 0 0 0 12 2v10z"/></svg> }
function IconPalette() { return <svg className={ic} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><circle cx="13.5" cy="6.5" r=".5"/><circle cx="17.5" cy="10.5" r=".5"/><circle cx="8.5" cy="7.5" r=".5"/><circle cx="6.5" cy="12.5" r=".5"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.93 0 1.5-.7 1.5-1.5 0-.39-.15-.74-.4-1-.23-.27-.36-.62-.36-1 0-.83.67-1.5 1.5-1.5H16c3.31 0 6-2.69 6-6 0-4.96-4.5-9-10-9z"/></svg> }
function IconAlert() { return <svg className={ic} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg> }
function IconBrush() { return <svg className={ic} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="m9.06 11.9 8.07-8.06a2.85 2.85 0 1 1 4.03 4.03l-8.06 8.08"/><path d="M7.07 14.94c-1.66 0-3 1.35-3 3.02 0 1.33-2.5 1.52-2 2.02 1.08 1.1 2.49 2.02 4 2.02 2.2 0 4-1.8 4-4.04a3.01 3.01 0 0 0-3-3.02z"/></svg> }
function IconSliders() { return <svg className={ic} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg> }
function IconMail() { return <svg className={ic} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-10 6L2 7"/></svg> }
function IconBell() { return <svg className={ic} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg> }
function IconFlag() { return <svg className={ic} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" y1="22" x2="4" y2="15"/></svg> }
