import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

/**
 * Invitations and the platform's email server — the client of
 * `/api/invitations` and `/api/settings/smtp` (apps/console/app/server/
 * invitations-api.ts, smtp-settings.ts).
 *
 * The server decides who may see what: an organisation's admins its join
 * invitations, platform staff the create-org ones and the email server. A
 * token is in the issuing response only — these hooks never store it.
 */

export type InvitationKind = 'create-org' | 'join-org'
export type InvitationState = 'active' | 'expired' | 'revoked' | 'used'

export interface Invitation {
  id: string
  kind: InvitationKind
  orgSlug?: string
  orgName?: string
  role?: 'admin' | 'member'
  team?: string
  email?: string
  maxUses: number
  uses: number
  state: InvitationState
  expiresAt: string
  createdAt: string
  createdBy: { id: string; label: string }
  revokedAt?: string
  note?: string
  prefix: string
  redemptions: Array<{ userId: string; label: string; at: string; orgSlug?: string }>
  delivery?: { email: 'sent' | 'failed' | 'not_configured' | 'skipped'; to?: string; at: string }
}

export interface IssuedInvitation {
  invitation: Invitation
  token: string
  link: string
  email: { status: 'sent' | 'failed' | 'not_configured' | 'skipped'; detail?: string }
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message)
    this.name = 'ApiError'
  }
}

async function api<T>(path: string, init?: Omit<RequestInit, 'body'> & { json?: unknown }): Promise<T> {
  const { json, ...rest } = init ?? {}
  const res = await fetch(path, {
    credentials: 'same-origin',
    ...rest,
    headers: { accept: 'application/json', ...(json !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: json !== undefined ? JSON.stringify(json) : undefined,
  })
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
  if (!res.ok) {
    const code = typeof body.error === 'string' ? body.error : undefined
    const detail = typeof body.detail === 'string' && body.detail ? body.detail : code ?? `HTTP ${res.status}`
    throw new ApiError(detail, res.status, code)
  }
  return body as T
}

const KEY = {
  list: (scope: 'org' | 'platform') => ['invitations', scope] as const,
  smtp: ['settings', 'smtp'] as const,
}

export function useInvitations(scope: 'org' | 'platform', enabled = true) {
  return useQuery({
    queryKey: KEY.list(scope),
    enabled,
    retry: (n, e) => n < 2 && !(e instanceof ApiError && e.status < 500),
    queryFn: () => api<{ items: Invitation[]; mailConfigured: boolean }>(`/api/invitations?scope=${scope}`),
  })
}

export interface IssueRequest {
  kind: InvitationKind
  role?: 'admin' | 'member'
  team?: string
  email?: string
  maxUses?: number
  expiresInDays?: number
  note?: string
  sendEmail?: boolean
}

export function useIssueInvitation(scope: 'org' | 'platform') {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (req: IssueRequest) => api<IssuedInvitation>('/api/invitations', { method: 'POST', json: req }),
    onSettled: () => qc.invalidateQueries({ queryKey: KEY.list(scope) }),
  })
}

export function useRevokeInvitation(scope: 'org' | 'platform') {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => api<{ invitation: Invitation }>(`/api/invitations/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    onSettled: () => qc.invalidateQueries({ queryKey: KEY.list(scope) }),
  })
}

/* ─────────── the email server ─────────── */

export interface SmtpView {
  enabled: boolean
  host: string
  port: number
  security: 'starttls' | 'ssl' | 'none'
  from: string
  fromDisplayName: string
  username: string
  passwordSet: boolean
}

export function useSmtpSettings(enabled = true) {
  return useQuery({
    queryKey: KEY.smtp,
    enabled,
    retry: (n, e) => n < 2 && !(e instanceof ApiError && e.status < 500),
    queryFn: () =>
      api<{
        settings: SmtpView
        saved: boolean
        secret: string
        /** What Keycloak's realm holds now; null when it could not be asked. */
        realm: { smtpHost: string | null; verifyEmail: boolean; resetPasswordAllowed: boolean } | null
        applyNote: string
      }>('/api/settings/smtp'),
  })
}

/** Whether the SAVED server accepts a connection from the platform; null = mail is off. */
export function useSmtpDelivery(enabled = true) {
  return useQuery({
    queryKey: [...KEY.smtp, 'delivery'],
    enabled,
    retry: false,
    queryFn: () => api<{ reachable: boolean | null; detail?: string }>('/api/settings/smtp/delivery'),
  })
}

export type SmtpSave = Partial<Omit<SmtpView, 'passwordSet'>> & { password?: string; clearPassword?: boolean }

export function useSaveSmtp() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (s: SmtpSave) => api<{ settings: SmtpView }>('/api/settings/smtp', { method: 'PUT', json: s }),
    onSettled: () => qc.invalidateQueries({ queryKey: KEY.smtp }),
  })
}

export function useTestSmtp() {
  return useMutation({
    mutationFn: (req: { to: string; settings?: SmtpSave }) =>
      api<{ sent: boolean; to: string }>('/api/settings/smtp/test', { method: 'POST', json: req }),
  })
}
