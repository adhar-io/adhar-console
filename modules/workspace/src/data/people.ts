import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { workspaceErrorMessage } from './members-model.ts'
import { WorkspaceApiError } from './client.ts'

/**
 * Email verification — the client of `/api/people/*`
 * (apps/console/app/server/people-verification.ts).
 *
 * Platform staff see every account whose email Keycloak has not verified and
 * can vouch for one (never their own); whether the caller is staff is the
 * server's answer — the list query succeeds only for them, and the pages show
 * the staff parts on that alone.
 */

export interface UnverifiedPerson {
  userId: string
  email: string
  name: string
  username: string
  enabled: boolean
  createdAt?: string
  /** The caller's own account: listed, never verifiable by them. */
  self: boolean
}

export type MailState = 'enabled' | 'disabled' | 'incomplete' | 'absent' | 'unknown'

export interface UnverifiedPeople {
  items: UnverifiedPerson[]
  truncated: boolean
  /** From the adhar-smtp Secret; `configured: false` shows the banner, null says nothing. */
  mail: { state: MailState; configured: boolean | null }
}

export interface VerifyResult {
  userId: string
  email: string
  emailVerified: true
  alreadyVerified: boolean
  note: string
}

async function peopleFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/people/${path}`, {
    credentials: 'same-origin',
    ...init,
    headers: { accept: 'application/json', ...init?.headers },
  })
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
  if (!res.ok) {
    const code = typeof body.error === 'string' ? body.error : undefined
    const detail = typeof body.detail === 'string' ? body.detail : undefined
    throw new WorkspaceApiError(workspaceErrorMessage({ status: res.status, code, detail }), res.status, code, detail, body)
  }
  return body as T
}

export const PEOPLE_KEY = {
  unverified: ['people', 'unverified'] as const,
}

/** Every unverified account on the platform (platform staff; anyone else gets 403, and no staff UI). */
export function useUnverifiedPeople() {
  return useQuery({
    queryKey: PEOPLE_KEY.unverified,
    queryFn: () => peopleFetch<UnverifiedPeople>('unverified'),
    // A refusal is an answer, not an outage.
    retry: (n, e) => n < 2 && !(e instanceof WorkspaceApiError && e.status < 500),
    staleTime: 15_000,
  })
}

/** Vouch for someone's email address. Refreshes both lists it shows on. */
export function useVerifyEmail() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (userId: string) =>
      peopleFetch<VerifyResult>(`${encodeURIComponent(userId)}/verify-email`, { method: 'POST' }),
    onSettled: () => {
      qc.invalidateQueries({ queryKey: PEOPLE_KEY.unverified })
      qc.invalidateQueries({ queryKey: ['ws', 'members'] })
    },
  })
}
