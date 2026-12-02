import { useState } from 'react'
import { DataTable, EmptyState, Modal, useToast } from '@adhar/shell-ui'
import { formatRelative } from '@adhar/utils'
import { useTeams, useWorkspaceMe } from '../data/client.ts'
import {
  ApiError,
  type Invitation,
  type IssuedInvitation,
  type IssueRequest,
  useInvitations,
  useIssueInvitation,
  useRevokeInvitation,
} from '../data/invitations.ts'
import {
  PrimaryButton,
  SecondaryButton,
  SelectField,
  SettingsCard,
  TextField,
  ToggleField,
  ViewShell,
} from '../components/section-shell.tsx'

/**
 * Settings → Invitations.
 *
 * How people get into an organisation: an admin issues an invitation — for a
 * role, optionally a team, optionally bound to one email address — and the
 * link (or the token in it) is the way in. It is emailed when the platform
 * has an email server, and can always be copied. Only its hash is stored; the
 * token is shown once.
 *
 * Platform staff see a second list: invitations to CREATE an organisation,
 * which is the only way someone who signed themselves up gets one.
 */
export function Invitations() {
  const me = useWorkspaceMe()
  const isAdmin = me.data?.role === 'admin'
  const org = useInvitations('org', isAdmin)
  const platform = useInvitations('platform')
  const staff = platform.isSuccess
  const [issuing, setIssuing] = useState<'join-org' | 'create-org' | null>(null)
  const [issued, setIssued] = useState<IssuedInvitation | null>(null)

  return (
    <ViewShell
      title="Invitations"
      description="People join an organisation with an invitation: for a role, optionally a team, optionally only for one email address. The token is shown once and stored only as a hash."
      actions={
        <div className="flex gap-2">
          {isAdmin ? <PrimaryButton onClick={() => setIssuing('join-org')}>Invite people</PrimaryButton> : null}
          {staff ? <SecondaryButton onClick={() => setIssuing('create-org')}>Invite to create an organisation</SecondaryButton> : null}
        </div>
      }
    >
      {isAdmin ? (
        <InvitationTable
          title={`Invitations to ${me.data?.org?.name ?? 'this organisation'}`}
          scope="org"
          q={org}
          mailConfigured={org.data?.mailConfigured}
        />
      ) : (
        <EmptyState
          title="Only organisation admins invite people"
          description="Ask an admin of this organisation to send you or your colleague an invitation."
        />
      )}
      {staff ? (
        <InvitationTable title="Invitations to create an organisation (platform staff)" scope="platform" q={platform} mailConfigured={platform.data?.mailConfigured} />
      ) : null}

      <IssueModal
        kind={issuing}
        mailConfigured={(issuing === 'create-org' ? platform.data?.mailConfigured : org.data?.mailConfigured) ?? false}
        onClose={() => setIssuing(null)}
        onIssued={(r) => {
          setIssuing(null)
          setIssued(r)
        }}
      />
      <ShowOnce issued={issued} onClose={() => setIssued(null)} />
    </ViewShell>
  )
}

function InvitationTable({
  title,
  scope,
  q,
  mailConfigured,
}: {
  title: string
  scope: 'org' | 'platform'
  q: ReturnType<typeof useInvitations>
  mailConfigured?: boolean
}) {
  const revoke = useRevokeInvitation(scope)
  const toast = useToast()
  const rows = q.data?.items ?? []
  return (
    <SettingsCard
      title={title}
      description={mailConfigured === false
        ? 'This platform has no email server, so invitations are not emailed — copy the link and send it yourself. A platform admin can set one up in Settings → Email.'
        : undefined}
    >
      {q.isError ? (
        <EmptyState title="Couldn't load invitations" description={(q.error as Error).message} action={<SecondaryButton onClick={() => q.refetch()}>Retry</SecondaryButton>} />
      ) : (
        <DataTable
          tableId={`workspace.invitations.${scope}`}
          loading={q.isLoading}
          rows={rows}
          rowKey={(i) => i.id}
          empty={<EmptyState title="No invitations yet" description="Issued invitations, their state and who used them appear here." />}
          columns={[
            {
              key: 'for',
              header: 'For',
              cell: (i: Invitation) => (
                <div>
                  <div className="font-medium text-content">
                    {i.kind === 'create-org' ? 'Create an organisation' : `${i.role === 'admin' ? 'Admin' : 'Member'}${i.team ? ` · team ${i.team}` : ''}`}
                  </div>
                  <div className="text-[11px] text-content-muted">
                    {i.email ? `only ${i.email}` : 'anyone with the link'}
                    {i.note ? ` · “${i.note}”` : ''}
                  </div>
                </div>
              ),
            },
            { key: 'token', header: 'Token', cell: (i: Invitation) => <code className="rounded bg-surface-sunken px-1.5 py-0.5 font-mono text-[11px] text-content-muted">{i.prefix}…</code> },
            { key: 'state', header: 'State', cell: (i: Invitation) => <StateBadge i={i} /> },
            {
              key: 'used',
              header: 'Used',
              cell: (i: Invitation) => (
                <span title={i.redemptions.map((r) => `${r.label}${r.orgSlug ? ` → ${r.orgSlug}` : ''}`).join('\n')}>
                  {i.uses}/{i.maxUses}
                  {i.redemptions.length ? <span className="ml-1 text-[11px] text-content-muted">{i.redemptions.at(-1)!.label}</span> : null}
                </span>
              ),
            },
            { key: 'expires', header: 'Expires', cell: (i: Invitation) => formatRelative(i.expiresAt) },
            { key: 'by', header: 'Invited by', cell: (i: Invitation) => <span className="text-[12px]">{i.createdBy.label}</span> },
            {
              key: 'actions',
              header: '',
              cell: (i: Invitation) =>
                i.state === 'active' ? (
                  <div className="flex justify-end">
                    <SecondaryButton
                      tone="rose"
                      disabled={revoke.isPending}
                      onClick={() =>
                        revoke.mutate(i.id, {
                          onSuccess: () => toast.success('Invitation revoked'),
                          onError: (e) => toast.error('Could not revoke the invitation', { description: (e as Error).message }),
                        })}
                    >
                      Revoke
                    </SecondaryButton>
                  </div>
                ) : null,
            },
          ]}
        />
      )}
    </SettingsCard>
  )
}

function StateBadge({ i }: { i: Invitation }) {
  const tone: Record<Invitation['state'], string> = {
    active: 'bg-emerald-50 text-emerald-700 ring-emerald-200 dark:bg-emerald-500/10 dark:text-emerald-300',
    used: 'bg-surface-sunken text-content-muted ring-edge-default',
    expired: 'bg-amber-50 text-amber-800 ring-amber-200 dark:bg-amber-500/10 dark:text-amber-200',
    revoked: 'bg-rose-50 text-rose-700 ring-rose-200 dark:bg-rose-500/10 dark:text-rose-300',
  }
  return <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset ${tone[i.state]}`}>{i.state}</span>
}

function IssueModal({
  kind,
  mailConfigured,
  onClose,
  onIssued,
}: {
  kind: 'join-org' | 'create-org' | null
  mailConfigured: boolean
  onClose(): void
  onIssued(r: IssuedInvitation): void
}) {
  const scope = kind === 'create-org' ? 'platform' : 'org'
  const issue = useIssueInvitation(scope)
  const teams = useTeams()
  const [role, setRole] = useState<'member' | 'admin'>('member')
  const [team, setTeam] = useState('')
  const [email, setEmail] = useState('')
  const [maxUses, setMaxUses] = useState('1')
  const [days, setDays] = useState('7')
  const [note, setNote] = useState('')
  const [sendEmail, setSendEmail] = useState(true)

  const reset = () => {
    setRole('member')
    setTeam('')
    setEmail('')
    setMaxUses('1')
    setDays('7')
    setNote('')
    issue.reset()
  }

  const submit = () => {
    if (!kind) return
    const req: IssueRequest = {
      kind,
      ...(kind === 'join-org' ? { role, ...(team ? { team } : {}) } : {}),
      ...(email.trim() ? { email: email.trim() } : {}),
      maxUses: email.trim() ? 1 : Number(maxUses),
      expiresInDays: Number(days),
      ...(note.trim() ? { note: note.trim() } : {}),
      sendEmail: Boolean(email.trim()) && sendEmail,
    }
    issue.mutate(req, {
      onSuccess: (r) => {
        reset()
        onIssued(r)
      },
    })
  }

  return (
    <Modal
      open={kind !== null}
      onClose={() => {
        reset()
        onClose()
      }}
      branded
      title={kind === 'create-org' ? 'Invite someone to create an organisation' : 'Invite people'}
      description={kind === 'create-org'
        ? 'Whoever redeems it can create one organisation (or as many as the uses you allow) and becomes its admin.'
        : 'Whoever redeems it joins this organisation with the role (and team) you choose.'}
      footer={
        <>
          <SecondaryButton onClick={onClose}>Cancel</SecondaryButton>
          <PrimaryButton disabled={issue.isPending} onClick={submit}>{issue.isPending ? 'Creating…' : 'Create invitation'}</PrimaryButton>
        </>
      }
    >
      <div className="space-y-3">
        {kind === 'join-org' ? (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-content">Role</span>
              <SelectField<'member' | 'admin'> value={role} onChange={setRole} options={[{ value: 'member', label: 'Member' }, { value: 'admin', label: 'Admin' }]} />
            </label>
            <label className="block">
              <span className="mb-1 block text-xs font-medium text-content">Team (optional)</span>
              <SelectField<string>
                value={team}
                onChange={setTeam}
                options={[{ value: '', label: 'No team' }, ...(teams.data ?? []).map((t) => ({ value: t.slug, label: t.name }))]}
              />
            </label>
          </div>
        ) : null}
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-content">Email address (optional)</span>
          <TextField type="email" value={email} onChange={setEmail} placeholder="Only this address may use it" />
          <span className="mt-1 block text-[11px] text-content-muted">
            Bound to an address, the invitation works only for an account whose verified email is that address, once.
          </span>
        </label>
        {email.trim() ? (
          <ToggleField
            checked={sendEmail && mailConfigured}
            disabled={!mailConfigured}
            onChange={setSendEmail}
            label="Email the invitation"
            description={mailConfigured ? 'Sent from the platform\'s email server.' : 'No email server on this platform — you will copy the link.'}
          />
        ) : (
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-content">Uses</span>
            <SelectField<string> value={maxUses} onChange={setMaxUses} options={['1', '5', '10', '25', '50'].map((n) => ({ value: n, label: n === '1' ? 'Once' : `${n} times` }))} />
          </label>
        )}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-content">Expires after</span>
            <SelectField<string> value={days} onChange={setDays} options={[['1', '1 day'], ['7', '7 days'], ['14', '14 days'], ['30', '30 days'], ['90', '90 days']].map(([value, label]) => ({ value, label }))} />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-content">Note (optional)</span>
            <TextField value={note} onChange={setNote} placeholder="Shown to the person invited" />
          </label>
        </div>
        {issue.isError ? (
          <p className="text-[12px] text-rose-700 dark:text-rose-400">
            {issue.error instanceof ApiError ? issue.error.message : 'Could not create the invitation.'}
          </p>
        ) : null}
      </div>
    </Modal>
  )
}

function ShowOnce({ issued, onClose }: { issued: IssuedInvitation | null; onClose(): void }) {
  const link = issued ? (issued.link.startsWith('/') ? `${globalThis.location?.origin ?? ''}${issued.link}` : issued.link) : ''
  return (
    <Modal
      open={issued !== null}
      onClose={onClose}
      branded
      title="Invitation ready"
      description="This is the only time the link and token are shown — they are stored only as a hash."
      footer={<PrimaryButton onClick={onClose}>Done</PrimaryButton>}
    >
      {issued ? (
        <div className="space-y-3 text-[12px]">
          {issued.email.status === 'sent' ? (
            <p className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-emerald-800 dark:border-emerald-500/25 dark:bg-emerald-500/10 dark:text-emerald-200">
              Emailed to {issued.invitation.email}.
            </p>
          ) : issued.email.detail ? (
            <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900 dark:border-amber-500/25 dark:bg-amber-500/10 dark:text-amber-100">{issued.email.detail}</p>
          ) : null}
          <div>
            <div className="mb-1 font-medium text-content">Invite link</div>
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 truncate rounded-md border border-edge-default bg-surface-sunken px-3 py-2 font-mono">{link}</code>
              <SecondaryButton onClick={() => navigator.clipboard?.writeText(link)}>Copy</SecondaryButton>
            </div>
          </div>
          <div>
            <div className="mb-1 font-medium text-content">Token</div>
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 truncate rounded-md border border-edge-default bg-surface-sunken px-3 py-2 font-mono">{issued.token}</code>
              <SecondaryButton onClick={() => navigator.clipboard?.writeText(issued.token)}>Copy</SecondaryButton>
            </div>
          </div>
        </div>
      ) : null}
    </Modal>
  )
}

export default Invitations
