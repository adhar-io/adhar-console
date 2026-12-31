import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

/**
 * Penpot, through the console's `/api/design/penpot/*` endpoint — never the
 * browser straight to Penpot. The server holds the token and narrows every
 * answer to the caller's organisation's Penpot team (design-penpot.ts).
 */

const BASE = '/api/design/penpot'

export type PenpotReason = 'not_installed' | 'no_token' | 'token_rejected' | 'login_failed' | 'registration_disabled' | 'unreachable'

export interface PenpotStatus {
  configured: boolean
  authenticated: boolean
  publicUrl: string | null
  account?: { name: string; email: string } | null
  reason?: PenpotReason
  /** How the console signs in: an access token or its own service account. */
  auth?: 'token' | 'account' | null
  detail?: string
  org?: string | null
  all?: boolean
}

export interface PenpotLinks {
  workspace: string
  view: string
}

export interface PenpotFile {
  id: string
  name: string
  projectId: string
  teamId: string
  createdAt?: string
  modifiedAt?: string
  revn?: number
  isShared?: boolean
  thumbnailId?: string
  links: PenpotLinks
}

export interface PenpotProject {
  id: string
  name: string
  teamId: string
  isDefault?: boolean
  files: PenpotFile[]
}

export interface PenpotLibrary {
  /**
   * `joined`: whether you are a member of the team in Penpot (null = unknown).
   * The console puts you in your organisation's team itself; `inviteUrl` is set
   * while it cannot yet (you have no Penpot account): opening Penpot through it
   * makes your first sign-in land in the team.
   */
  teams: { id: string; name: string; projects: PenpotProject[]; joined?: boolean | null; inviteUrl?: string }[]
  missingTeam: boolean
  orgName: string | null
  all: boolean
}

export interface PenpotFileDetail extends PenpotFile {
  pages: { id: string; name: string; boards: { id: string; name: string; width?: number; height?: number }[]; links: PenpotLinks }[]
  comments: { total: number; open: number } | null
}

export class PenpotApiError extends Error {
  constructor(public status: number, message: string, public code?: string) {
    super(message)
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}/${path}`, {
    credentials: 'same-origin',
    ...init,
    headers: { accept: 'application/json', ...(init?.body ? { 'content-type': 'application/json' } : {}), ...(init?.headers ?? {}) },
  })
  const text = await res.text()
  let body: unknown = null
  try {
    body = text ? JSON.parse(text) : null
  } catch { /* not JSON */ }
  if (!res.ok) {
    const b = (body ?? {}) as { error?: string; detail?: string }
    throw new PenpotApiError(res.status, b.detail || b.error || `Penpot request failed (HTTP ${res.status})`, b.error)
  }
  return body as T
}

export function thumbnailUrl(f: Pick<PenpotFile, 'id' | 'thumbnailId'>): string | null {
  return f.thumbnailId ? `${BASE}/thumbnails/${f.thumbnailId}?file=${encodeURIComponent(f.id)}` : null
}

export function usePenpotStatus() {
  return useQuery({ queryKey: ['penpot', 'status'], queryFn: () => call<PenpotStatus>('status'), staleTime: 60_000, retry: false })
}

export function usePenpotLibrary(enabled: boolean) {
  return useQuery({
    queryKey: ['penpot', 'library'],
    queryFn: () => call<PenpotLibrary>('library'),
    enabled,
    staleTime: 30_000,
    refetchOnWindowFocus: true,
    retry: false,
  })
}

export function usePenpotFile(id: string | undefined) {
  return useQuery({
    queryKey: ['penpot', 'file', id],
    queryFn: () => call<PenpotFileDetail>(`files/${id}`),
    enabled: !!id,
    staleTime: 30_000,
    retry: false,
  })
}

/** Every file of a library, flattened, with its project and team names. */
export function flattenLibrary(lib: PenpotLibrary | undefined): (PenpotFile & { projectName: string; teamName: string })[] {
  if (!lib) return []
  return lib.teams.flatMap((t) => t.projects.flatMap((p) => p.files.map((f) => ({ ...f, projectName: p.name, teamName: t.name }))))
}

export function usePenpotMutations() {
  const qc = useQueryClient()
  const refresh = async () => {
    await call<PenpotLibrary>('library?fresh=1').then((d) => qc.setQueryData(['penpot', 'library'], d)).catch(() => qc.invalidateQueries({ queryKey: ['penpot', 'library'] }))
  }
  return {
    refresh,
    createTeam: useMutation({
      mutationFn: () => call<{ team: { id: string; name: string } }>('teams', { method: 'POST', body: '{}' }),
      onSuccess: refresh,
    }),
    createProject: useMutation({
      mutationFn: (v: { teamId: string; name: string }) => call<{ project: { id: string; name: string } }>('projects', { method: 'POST', body: JSON.stringify(v) }),
      onSuccess: refresh,
    }),
    createFile: useMutation({
      mutationFn: (v: { projectId: string; name: string }) => call<{ file: { id: string; name: string; links: PenpotLinks } }>('files', { method: 'POST', body: JSON.stringify(v) }),
      onSuccess: refresh,
    }),
    share: useMutation({
      mutationFn: (id: string) => call<{ shareId: string; url: string }>(`files/${id}/share`, { method: 'POST', body: '{}' }),
    }),
  }
}
