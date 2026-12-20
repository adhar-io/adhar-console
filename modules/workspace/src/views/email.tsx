import { useEffect, useState } from 'react'
import { EmptyState, useToast } from '@adhar/shell-ui'
import { ApiError, type SmtpSave, type SmtpView, useSaveSmtp, useSmtpDelivery, useSmtpSettings, useTestSmtp } from '../data/invitations.ts'
import {
  PrimaryButton,
  SecondaryButton,
  SelectField,
  SettingsCard,
  SettingsRow,
  TextField,
  ToggleField,
  ViewShell,
} from '../components/section-shell.tsx'

/**
 * Settings → Email — the platform's outgoing mail server (platform admins).
 *
 * Saved to the Kubernetes Secret `adhar-system/adhar-smtp`, which is ALSO what
 * Keycloak's realm sends with: invitations and provisioning notices from the
 * console, set-password and verify-email messages from Keycloak — one server.
 * While it is on, new accounts verify their email before they can sign in.
 * The password is write-only: leave it blank to keep the stored one.
 */
const DEFAULT_PORT = { starttls: 587, ssl: 465, none: 25 } as const

export function EmailSettings() {
  const q = useSmtpSettings()
  const delivery = useSmtpDelivery(q.isSuccess)
  const save = useSaveSmtp()
  const test = useTestSmtp()
  const toast = useToast()
  const [form, setForm] = useState<Omit<SmtpView, 'passwordSet'> & { password: string }>({
    enabled: false,
    host: '',
    port: 587,
    security: 'starttls',
    from: '',
    fromDisplayName: 'Adhar',
    username: '',
    password: '',
  })
  const [testTo, setTestTo] = useState('')

  useEffect(() => {
    if (!q.data) return
    const { passwordSet: _p, ...rest } = q.data.settings
    setForm({ ...rest, password: '' })
  }, [q.data])

  if (q.isError) {
    const e = q.error
    return (
      <ViewShell title="Email" description="The platform's outgoing mail server.">
        <EmptyState
          title={e instanceof ApiError && e.status === 403 ? 'Platform admins only' : 'Couldn\'t load the email settings'}
          description={e instanceof ApiError && e.status === 403
            ? 'The email server is the platform\'s, shared by every organisation and by Keycloak. Ask a platform admin to change it.'
            : (e as Error).message}
        />
      </ViewShell>
    )
  }

  const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => setForm((f) => ({ ...f, [k]: v }))
  const body = (): SmtpSave => ({
    enabled: form.enabled,
    host: form.host.trim(),
    port: Number(form.port),
    security: form.security,
    from: form.from.trim(),
    fromDisplayName: form.fromDisplayName.trim(),
    username: form.username.trim(),
    ...(form.password ? { password: form.password } : {}),
  })
  const passwordSet = q.data?.settings.passwordSet ?? false

  return (
    <ViewShell
      title="Email"
      description={
        <>
          The platform's outgoing mail server, used for invitations, provisioning notices and notification routing — and by Keycloak for
          verify-email and set-password messages. Stored in the Secret <code className="font-mono text-[12px]">{q.data?.secret ?? 'adhar-system/adhar-smtp'}</code>.
        </>
      }
    >
      {delivery.data?.reachable === false
        ? (
          <div role="alert" className="rounded-lg bg-amber-50 px-3 py-2 text-[12px] text-amber-800 dark:bg-amber-500/10 dark:text-amber-300">
            <div className="font-medium">No email is being sent</div>
            <p>{delivery.data.detail}</p>
          </div>
        )
        : null}

      <RealmState realm={q.data?.realm} note={q.data?.applyNote} />

      <SettingsCard title="Server">
        <div className="space-y-4">
          <ToggleField
            checked={form.enabled}
            onChange={(v) => set('enabled', v)}
            label="Send email"
            description="While on, new accounts must verify their email address before they can sign in."
          />
          <SettingsRow label="Host" description="Host name or IP, without scheme or port.">
            <TextField value={form.host} onChange={(v) => set('host', v)} placeholder="smtp.example.com" mono />
          </SettingsRow>
          <SettingsRow label="Security">
            <SelectField<'starttls' | 'ssl' | 'none'>
              value={form.security}
              onChange={(v) => setForm((f) => ({ ...f, security: v, port: DEFAULT_PORT[v] }))}
              options={[
                { value: 'starttls', label: 'STARTTLS (587)' },
                { value: 'ssl', label: 'SSL/TLS (465)' },
                { value: 'none', label: 'None — in-cluster relay only' },
              ]}
            />
          </SettingsRow>
          <SettingsRow label="Port">
            <TextField type="number" value={String(form.port)} onChange={(v) => set('port', Number(v) || 0)} />
          </SettingsRow>
          <SettingsRow label="From address">
            <TextField type="email" value={form.from} onChange={(v) => set('from', v)} placeholder="noreply@example.com" />
          </SettingsRow>
          <SettingsRow label="From name">
            <TextField value={form.fromDisplayName} onChange={(v) => set('fromDisplayName', v)} placeholder="Adhar" />
          </SettingsRow>
          <SettingsRow label="Username" description="Leave empty for a server that needs no login.">
            <TextField value={form.username} onChange={(v) => set('username', v)} />
          </SettingsRow>
          <SettingsRow label="Password" description={passwordSet ? 'A password is saved. Leave blank to keep it.' : 'No password saved.'}>
            <div className="flex gap-2">
              <TextField type="password" value={form.password} onChange={(v) => set('password', v)} placeholder={passwordSet ? '••••••••' : ''} />
              {passwordSet ? (
                <SecondaryButton
                  tone="rose"
                  onClick={() =>
                    save.mutate({ clearPassword: true }, {
                      onSuccess: () => toast.success('Password removed'),
                      onError: (e) => toast.error('Could not remove the password', { description: (e as Error).message }),
                    })}
                >
                  Remove
                </SecondaryButton>
              ) : null}
            </div>
          </SettingsRow>
          <div className="flex justify-end">
            <PrimaryButton
              disabled={save.isPending || q.isLoading}
              onClick={() =>
                save.mutate(body(), {
                  onSuccess: () => {
                    set('password', '')
                    toast.success('Email settings saved', { description: q.data?.applyNote ?? 'Keycloak applies changes within 5 minutes.' })
                  },
                  onError: (e) => toast.error('Could not save', { description: (e as Error).message }),
                })}
            >
              {save.isPending ? 'Saving…' : 'Save'}
            </PrimaryButton>
          </div>
        </div>
      </SettingsCard>

      <SettingsCard title="Send a test email" description="Uses the values above, saved or not (a blank password uses the saved one).">
        <div className="flex flex-col gap-2 sm:flex-row">
          <TextField type="email" value={testTo} onChange={setTestTo} placeholder="you@example.com" />
          <SecondaryButton
            disabled={test.isPending || !testTo.trim()}
            onClick={() =>
              test.mutate({ to: testTo.trim(), settings: body() }, {
                onSuccess: (r) => toast.success(`Test email sent to ${r.to}`),
                onError: (e) => toast.error('The test email was not sent', { description: (e as Error).message }),
              })}
          >
            {test.isPending ? 'Sending…' : 'Send test'}
          </SecondaryButton>
        </div>
      </SettingsCard>
    </ViewShell>
  )
}

/** What Keycloak's realm has NOW — read-only; it follows the Secret on its own schedule. */
function RealmState({
  realm,
  note,
}: {
  realm?: { smtpHost: string | null; verifyEmail: boolean; resetPasswordAllowed: boolean } | null
  note?: string
}) {
  return (
    <SettingsCard title="Keycloak right now" description={note ?? 'Keycloak applies changes within 5 minutes.'}>
      {realm === undefined ? (
        <p className="text-[12px] text-content-muted">Reading the realm…</p>
      ) : realm === null ? (
        <p className="text-[12px] text-content-muted">The realm could not be read (the console needs Keycloak's view-realm role).</p>
      ) : (
        <ul className="grid grid-cols-1 gap-2 text-[12px] sm:grid-cols-3">
          <li className="rounded-lg border border-edge-subtle px-3 py-2">
            <div className="font-medium text-content">Mail server</div>
            <div className="text-content-muted">{realm.smtpHost ? realm.smtpHost : 'none set'}</div>
          </li>
          <li className="rounded-lg border border-edge-subtle px-3 py-2">
            <div className="font-medium text-content">Email verification</div>
            <div className="text-content-muted">{realm.verifyEmail ? 'on — new accounts verify before signing in' : 'off'}</div>
          </li>
          <li className="rounded-lg border border-edge-subtle px-3 py-2">
            <div className="font-medium text-content">Password reset by email</div>
            <div className="text-content-muted">{realm.resetPasswordAllowed ? 'offered' : 'not offered'}</div>
          </li>
        </ul>
      )}
    </SettingsCard>
  )
}

export default EmailSettings
