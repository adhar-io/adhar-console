import type { OrgRole } from './org-access.ts'

/**
 * Invitation tokens — the one way into an organisation for someone who signed
 * themselves up.
 *
 * Signing up stays open (Keycloak self-registration), and an account on its
 * own grants nothing. Creating an organisation, or joining one, needs a token:
 *
 *   create-org   issued by platform staff (tenancy/org-access.ts
 *                `isPlatformAdmin`): "you may create ONE organisation" (or N,
 *                when staff hand one link to a cohort).
 *   join-org     issued by an organisation's admins: "join <org> as <role>,
 *                optionally in team <team>".
 *
 * A token is 256 random bits, shown exactly once, and stored only as its
 * SHA-256 (the document id), so the database never holds anything that opens
 * an organisation. It expires, can be revoked, and may be bound to an email
 * address — then only an account whose VERIFIED email is that address can use
 * it (an unverified address is anybody's sign-up).
 *
 * Uses are claimed ATOMICALLY: use n of a token is a claim document
 * `<hash>:<n>` inserted with ON CONFLICT DO NOTHING, so two replicas
 * redeeming the last use at the same moment cannot both win. A use whose
 * redemption then fails (Keycloak down, name taken) is released, so a token is
 * never spent on nothing.
 *
 * Everything lives in the console database's `_invitations` tenant, which no
 * session can be scoped to (directory.ts `isSystemTenantId`).
 */

export type InvitationKind = 'create-org' | 'join-org'

export const INVITATIONS_TENANT = '_invitations'
export const INVITATION_KIND = 'tenancy.invitation'
export const CLAIM_KIND = 'tenancy.invitation-claim'

/** `adhinv_` + 43 base64url characters (32 random bytes). */
const TOKEN_RE = /^adhinv_[A-Za-z0-9_-]{43}$/
const HASH_RE = /^[0-9a-f]{64}$/

export const DEFAULT_TTL_DAYS: Record<InvitationKind, number> = { 'create-org': 14, 'join-org': 7 }
export const MAX_TTL_DAYS = 90
export const MAX_USES = 50

export interface InvitationRecord {
  /** SHA-256 hex of the token — also the document id. */
  hash: string
  kind: InvitationKind
  /** join-org: the organisation (slug) and its display name at issue time. */
  orgSlug?: string
  orgName?: string
  /**
   * join-org: the organisation's console tenant id at issue time. A slug can
   * come back as ANOTHER organisation (given back, purged, created again);
   * an invitation into the old one must not open the new one.
   */
  orgTenantId?: string
  /** join-org: the role and (optional) team the redeemer gets. */
  role?: OrgRole
  team?: string
  /** Lower-cased; when set, only an account with this VERIFIED email may redeem. */
  email?: string
  maxUses: number
  expiresAt: string
  createdAt: string
  createdBy: { id: string; label: string }
  revokedAt?: string
  revokedBy?: { id: string; label: string }
  note?: string
  /** First characters of the token, so a list can tell two apart without revealing either. */
  prefix: string
  /** Who redeemed it (informational: the claims are what count uses). */
  redemptions?: Array<{ userId: string; label: string; at: string; orgSlug?: string }>
  delivery?: { email: 'sent' | 'failed' | 'not_configured' | 'skipped'; to?: string; at: string }
  [k: string]: unknown
}

export type InvitationState = 'active' | 'expired' | 'revoked' | 'used'

/**
 * Where invitations and their claims are kept. The database in production,
 * memory in tests.
 *
 * `put` writes a WHOLE record and is for issuing only. Every later change —
 * a revocation, a redemption, the delivery result — is a single-key update of
 * the record as it is NOW (`revoke`, `addRedemption`, `setDelivery`), so two
 * of them racing cannot undo each other: a redemption written back from a
 * copy read before a revocation would un-revoke the invitation.
 */
export interface InvitationStore {
  get(hash: string): Promise<InvitationRecord | null>
  put(rec: InvitationRecord, by: string): Promise<void>
  /** Set revokedAt/revokedBy unless already set; the record afterwards, or null when there is none. */
  revoke(hash: string, revokedAt: string, revokedBy: { id: string; label: string }): Promise<InvitationRecord | null>
  /** Append one redemption to the record as it is now. */
  addRedemption(hash: string, entry: { userId: string; label: string; at: string; orgSlug?: string }): Promise<void>
  /** Record how the invitation email went, touching nothing else. */
  setDelivery(hash: string, delivery: NonNullable<InvitationRecord['delivery']>, by: string): Promise<void>
  list(filter: { kind?: InvitationKind; orgSlug?: string }): Promise<InvitationRecord[]>
  /** Insert claim `<hash>:<slot>` if absent; true when THIS call inserted it. */
  claim(hash: string, slot: number, by: string): Promise<boolean>
  release(hash: string, slot: number): Promise<void>
  /** How many uses are claimed. */
  uses(hash: string): Promise<number>
}

/* ─────────────────── tokens ─────────────────── */

function b64url(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function mintInvitationToken(): string {
  return `adhinv_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`
}

export function looksLikeInvitationToken(s: unknown): s is string {
  return typeof s === 'string' && TOKEN_RE.test(s)
}

export async function hashInvitationToken(token: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)))
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * The token as people paste it: the bare token, or the whole invite link
 * (`…/onboarding?invite=adhinv_…`). Whitespace from an email client is dropped.
 */
export function extractInvitationToken(input: unknown): string | null {
  if (typeof input !== 'string') return null
  const s = input.trim()
  const m = /adhinv_[A-Za-z0-9_-]{43}/.exec(s)
  return m ? m[0] : null
}

export function stateOf(rec: InvitationRecord, uses: number, now: number): InvitationState {
  if (rec.revokedAt) return 'revoked'
  if (uses >= rec.maxUses) return 'used'
  if (Date.parse(rec.expiresAt) <= now) return 'expired'
  return 'active'
}

/* ─────────────────── issuing ─────────────────── */

export interface IssueInput {
  kind: InvitationKind
  orgSlug?: string
  orgName?: string
  orgTenantId?: string
  role?: OrgRole
  team?: string
  email?: string
  maxUses?: number
  expiresInDays?: number
  note?: string
}

export type IssueProblem = { error: string; detail: string }

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** Normalise and check what an issuer asked for, or say what is wrong with it. */
export function normaliseIssue(input: IssueInput): IssueInput | IssueProblem {
  if (input.kind !== 'create-org' && input.kind !== 'join-org') return { error: 'invalid_kind', detail: 'The kind is create-org or join-org.' }
  const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : ''
  if (email && (email.length > 254 || !EMAIL_RE.test(email))) return { error: 'invalid_email', detail: 'That is not an email address.' }
  const maxUses = input.maxUses === undefined ? 1 : Number(input.maxUses)
  if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > MAX_USES) {
    return { error: 'invalid_max_uses', detail: `An invitation can be used 1–${MAX_USES} times.` }
  }
  // Bound to one address means one person: a multi-use link for one email
  // would let that one account redeem it over and over.
  if (email && maxUses !== 1) return { error: 'invalid_max_uses', detail: 'An invitation bound to an email address is single-use.' }
  const days = input.expiresInDays === undefined ? DEFAULT_TTL_DAYS[input.kind] : Number(input.expiresInDays)
  if (!Number.isFinite(days) || days <= 0 || days > MAX_TTL_DAYS) {
    return { error: 'invalid_expiry', detail: `An invitation expires after 1 hour to ${MAX_TTL_DAYS} days.` }
  }
  if (input.kind === 'join-org') {
    if (!input.orgSlug) return { error: 'invalid_invitation', detail: 'A join invitation names an organisation.' }
    if (input.role !== 'admin' && input.role !== 'member') return { error: 'invalid_role', detail: 'The role is admin or member.' }
  }
  // deno-lint-ignore no-control-regex
  const note = typeof input.note === 'string' ? input.note.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 200) : ''
  return {
    kind: input.kind,
    ...(input.kind === 'join-org'
      ? {
        orgSlug: input.orgSlug,
        orgName: input.orgName,
        ...(input.orgTenantId ? { orgTenantId: input.orgTenantId } : {}),
        role: input.role,
        ...(input.team ? { team: input.team } : {}),
      }
      : {}),
    ...(email ? { email } : {}),
    maxUses,
    expiresInDays: days,
    ...(note ? { note } : {}),
  }
}

export const isIssueProblem = <T extends object>(v: T | IssueProblem): v is IssueProblem => 'error' in v

export async function issueInvitation(
  store: InvitationStore,
  input: IssueInput,
  by: { id: string; label: string },
  now = Date.now(),
): Promise<{ token: string; record: InvitationRecord } | IssueProblem> {
  const n = normaliseIssue(input)
  if (isIssueProblem(n)) return n
  const token = mintInvitationToken()
  const hash = await hashInvitationToken(token)
  const record: InvitationRecord = {
    hash,
    kind: n.kind,
    ...(n.orgSlug ? { orgSlug: n.orgSlug } : {}),
    ...(n.orgName ? { orgName: n.orgName } : {}),
    ...(n.orgTenantId ? { orgTenantId: n.orgTenantId } : {}),
    ...(n.role ? { role: n.role } : {}),
    ...(n.team ? { team: n.team } : {}),
    ...(n.email ? { email: n.email } : {}),
    maxUses: n.maxUses!,
    expiresAt: new Date(now + n.expiresInDays! * 86_400_000).toISOString(),
    createdAt: new Date(now).toISOString(),
    createdBy: by,
    ...(n.note ? { note: n.note } : {}),
    prefix: token.slice(0, 12),
    redemptions: [],
  }
  await store.put(record, by.id)
  return { token, record }
}

/* ─────────────────── redeeming ─────────────────── */

export type RedeemError =
  | 'invalid_invitation'
  | 'invitation_expired'
  | 'invitation_revoked'
  | 'invitation_used'
  | 'invitation_wrong_kind'
  | 'invitation_email_mismatch'
  | 'invitation_email_unverified'

export const REDEEM_DETAIL: Record<RedeemError, string> = {
  invalid_invitation: 'That invitation token is not valid. Check that you copied all of it, or ask for a new one.',
  invitation_expired: 'That invitation has expired. Ask whoever sent it for a new one.',
  invitation_revoked: 'That invitation was withdrawn. Ask whoever sent it for a new one.',
  invitation_used: 'That invitation has already been used.',
  invitation_wrong_kind: 'That invitation is for something else.',
  invitation_email_mismatch: 'That invitation was sent to a different email address than the one you are signed in with.',
  invitation_email_unverified:
    'That invitation is for your email address, but your account has not verified it yet. Verify your email (check your inbox for the link Keycloak sent), sign in again, and use the invitation then.',
}

/** The redeeming account, with its email as Keycloak — not the token — says it is. */
export interface Redeemer {
  userId: string
  label: string
  email?: string
  emailVerified: boolean
}

export type Inspected = { ok: true; record: InvitationRecord; uses: number } | { ok: false; error: RedeemError }

/** Look a token up and say whether `who` could use it now — consumes nothing. */
export async function inspectInvitation(
  store: InvitationStore,
  token: unknown,
  who: Redeemer | null,
  kind: InvitationKind | null,
  now = Date.now(),
): Promise<Inspected> {
  const t = extractInvitationToken(token)
  if (!t) return { ok: false, error: 'invalid_invitation' }
  const hash = await hashInvitationToken(t)
  const record = await store.get(hash)
  if (!record || record.hash !== hash) return { ok: false, error: 'invalid_invitation' }
  const uses = await store.uses(hash)
  const state = stateOf(record, uses, now)
  if (state === 'revoked') return { ok: false, error: 'invitation_revoked' }
  if (state === 'expired') return { ok: false, error: 'invitation_expired' }
  if (state === 'used') return { ok: false, error: 'invitation_used' }
  if (kind && record.kind !== kind) return { ok: false, error: 'invitation_wrong_kind' }
  if (record.email && who) {
    if ((who.email ?? '').trim().toLowerCase() !== record.email) return { ok: false, error: 'invitation_email_mismatch' }
    if (!who.emailVerified) return { ok: false, error: 'invitation_email_unverified' }
  }
  return { ok: true, record, uses }
}

export type Claimed = { ok: true; record: InvitationRecord; slot: number } | { ok: false; error: RedeemError }

/**
 * Validate and take one use. The caller releases it (`releaseClaim`) when what
 * the invitation was for then fails, and records the redemption when it
 * succeeds.
 */
export async function claimInvitation(
  store: InvitationStore,
  token: unknown,
  who: Redeemer,
  kind: InvitationKind,
  now = Date.now(),
): Promise<Claimed> {
  const seen = await inspectInvitation(store, token, who, kind, now)
  if (!seen.ok) return seen
  const { record } = seen
  for (let slot = 0; slot < record.maxUses; slot++) {
    if (await store.claim(record.hash, slot, who.userId)) return { ok: true, record, slot }
  }
  return { ok: false, error: 'invitation_used' }
}

export async function releaseClaim(store: InvitationStore, hash: string, slot: number): Promise<void> {
  await store.release(hash, slot).catch((e) =>
    console.warn('[invitations] could not release a claimed use:', e instanceof Error ? e.message : e)
  )
}

/**
 * Note who redeemed it. An append to the record as it is NOW — never a write
 * of a copy read earlier, which would drop a revocation made in between.
 */
export async function recordRedemption(
  store: InvitationStore,
  hash: string,
  entry: { userId: string; label: string; orgSlug?: string },
  now = Date.now(),
): Promise<void> {
  try {
    await store.addRedemption(hash, { ...entry, at: new Date(now).toISOString() })
  } catch (e) {
    console.warn('[invitations] could not record a redemption:', e instanceof Error ? e.message : e)
  }
}

export async function revokeInvitation(
  store: InvitationStore,
  hash: string,
  by: { id: string; label: string },
  now = Date.now(),
): Promise<InvitationRecord | null> {
  if (!HASH_RE.test(hash)) return null
  // One update of the record as it is now: a redemption recorded between a
  // read and a write-back would otherwise be lost. A second revocation keeps
  // the first one's time and author.
  return await store.revoke(hash, new Date(now).toISOString(), by)
}

/** What a list shows: never the hash's preimage, and the state as of now. */
export interface InvitationView {
  id: string
  kind: InvitationKind
  orgSlug?: string
  orgName?: string
  role?: OrgRole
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
  delivery?: InvitationRecord['delivery']
}

export function toView(rec: InvitationRecord, uses: number, now = Date.now()): InvitationView {
  return {
    id: rec.hash,
    kind: rec.kind,
    ...(rec.orgSlug ? { orgSlug: rec.orgSlug } : {}),
    ...(rec.orgName ? { orgName: rec.orgName } : {}),
    ...(rec.role ? { role: rec.role } : {}),
    ...(rec.team ? { team: rec.team } : {}),
    ...(rec.email ? { email: rec.email } : {}),
    maxUses: rec.maxUses,
    uses,
    state: stateOf(rec, uses, now),
    expiresAt: rec.expiresAt,
    createdAt: rec.createdAt,
    createdBy: rec.createdBy,
    ...(rec.revokedAt ? { revokedAt: rec.revokedAt } : {}),
    ...(rec.note ? { note: rec.note } : {}),
    prefix: rec.prefix,
    redemptions: rec.redemptions ?? [],
    ...(rec.delivery ? { delivery: rec.delivery } : {}),
  }
}

/* ─────────────────── attempt limiting ─────────────────── */

/**
 * Failed redemption attempts per caller AND per client address: guessing a
 * 256-bit token is hopeless, but a token copied with a typo, an expired one
 * tried in a loop, or a script probing for which tokens exist should all hit a
 * wall quickly. Only failures count. In memory, per replica — a ceiling, not
 * an accounting.
 */
export class AttemptLimiter {
  #hits = new Map<string, number[]>()
  constructor(readonly max = 10, readonly windowMs = 15 * 60_000, readonly now: () => number = Date.now) {}

  /** Seconds to wait, or 0 when every key may try again. */
  retryAfter(keys: string[]): number {
    const t = this.now()
    let wait = 0
    for (const k of keys) {
      const recent = (this.#hits.get(k) ?? []).filter((at) => t - at < this.windowMs)
      this.#hits.set(k, recent)
      if (recent.length >= this.max) wait = Math.max(wait, Math.ceil((recent[0] + this.windowMs - t) / 1000))
    }
    return wait
  }

  fail(keys: string[]): void {
    const t = this.now()
    for (const k of keys) {
      const recent = (this.#hits.get(k) ?? []).filter((at) => t - at < this.windowMs)
      recent.push(t)
      this.#hits.delete(k)
      if (this.#hits.size >= 10_000) this.#hits.delete(this.#hits.keys().next().value!)
      this.#hits.set(k, recent)
    }
  }
}

/** The keys a request's attempts count against. */
export function attemptKeys(req: Request, userId: string): string[] {
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || req.headers.get('x-real-ip')?.trim() || ''
  return [`u:${userId}`, ...(ip ? [`ip:${ip}`] : [])]
}

export const redemptionAttempts = new AttemptLimiter()

/* ─────────────────── stores ─────────────────── */

const claimId = (hash: string, slot: number) => `${hash}:${slot}`

/** In memory — tests, and a console with no database (where nothing else persists either). */
export function memoryInvitationStore(): InvitationStore & { records: Map<string, InvitationRecord>; claims: Set<string> } {
  const records = new Map<string, InvitationRecord>()
  const claims = new Set<string>()
  return {
    records,
    claims,
    get: (hash) => Promise.resolve(records.has(hash) ? structuredClone(records.get(hash)!) : null),
    put: (rec) => {
      records.set(rec.hash, structuredClone(rec))
      return Promise.resolve()
    },
    revoke: (hash, revokedAt, revokedBy) => {
      const rec = records.get(hash)
      if (!rec) return Promise.resolve(null)
      if (!rec.revokedAt) Object.assign(rec, { revokedAt, revokedBy: structuredClone(revokedBy) })
      return Promise.resolve(structuredClone(rec))
    },
    addRedemption: (hash, entry) => {
      const rec = records.get(hash)
      if (rec) rec.redemptions = [...(rec.redemptions ?? []), structuredClone(entry)]
      return Promise.resolve()
    },
    setDelivery: (hash, delivery) => {
      const rec = records.get(hash)
      if (rec) rec.delivery = structuredClone(delivery)
      return Promise.resolve()
    },
    list: ({ kind, orgSlug }) =>
      Promise.resolve(
        [...records.values()]
          .filter((r) => (!kind || r.kind === kind) && (!orgSlug || r.orgSlug === orgSlug))
          .map((r) => structuredClone(r)),
      ),
    claim: (hash, slot) => {
      const id = claimId(hash, slot)
      if (claims.has(id)) return Promise.resolve(false)
      claims.add(id)
      return Promise.resolve(true)
    },
    release: (hash, slot) => {
      claims.delete(claimId(hash, slot))
      return Promise.resolve()
    },
    uses: (hash) => Promise.resolve([...claims].filter((c) => c.startsWith(`${hash}:`)).length),
  }
}

/** Minimal shape of the Drizzle handle `@adhar/db` exposes, for the atomic claim. */
interface ClaimDb {
  insert(table: unknown): {
    values(v: Record<string, unknown>): { onConflictDoNothing(): { returning(sel?: unknown): Promise<unknown[]> } }
  }
}

/** What `dbInvitationStore` needs of the console database (workspace/store.ts `Store`). */
type InvitationDbStore = Pick<import('../workspace/store.ts').Store, 'conn' | 'mod' | 'get' | 'put' | 'query' | 'remove'>

async function openInvitationDb(): Promise<InvitationDbStore | null> {
  const { openStore } = await import('../workspace/store.ts')
  return await openStore(INVITATIONS_TENANT)
}

/**
 * The console database: `_invitations` documents, claims inserted atomically,
 * and every change after issue a single-key update in the database
 * (`mergeDocument` / `appendToDocumentArray`), never a read-modify-write.
 */
export function dbInvitationStore(openDb: () => Promise<InvitationDbStore | null> = openInvitationDb): InvitationStore {
  const open = async () => {
    const store = await openDb()
    if (!store) throw new Error('database not configured')
    return store
  }
  return {
    async get(hash) {
      if (!HASH_RE.test(hash)) return null
      const doc = await (await open()).get<InvitationRecord>(INVITATION_KIND, hash)
      return doc ? { ...doc.data, hash: doc.id } : null
    },
    async put(rec, by) {
      await (await open()).put(INVITATION_KIND, rec.hash, rec, by)
    },
    async revoke(hash, revokedAt, revokedBy) {
      if (!HASH_RE.test(hash)) return null
      const store = await open()
      const done = await store.mod.mergeDocument(store.conn, INVITATIONS_TENANT, INVITATION_KIND, hash, { revokedAt, revokedBy }, revokedBy.id, {
        unlessSet: 'revokedAt',
      })
      // Null: no such invitation, or it was revoked already — then its first revocation stands.
      const doc = done ?? (await store.get<InvitationRecord>(INVITATION_KIND, hash))
      return doc ? { ...(doc.data as InvitationRecord), hash: doc.id } : null
    },
    async addRedemption(hash, entry) {
      if (!HASH_RE.test(hash)) return
      const store = await open()
      await store.mod.appendToDocumentArray(store.conn, INVITATIONS_TENANT, INVITATION_KIND, hash, 'redemptions', entry, entry.userId)
    },
    async setDelivery(hash, delivery, by) {
      if (!HASH_RE.test(hash)) return
      const store = await open()
      await store.mod.mergeDocument(store.conn, INVITATIONS_TENANT, INVITATION_KIND, hash, { delivery }, by)
    },
    async list({ kind, orgSlug }) {
      const store = await open()
      const equals = [
        ...(kind ? [{ path: 'kind', value: kind }] : []),
        ...(orgSlug ? [{ path: 'orgSlug', value: orgSlug }] : []),
      ]
      const page = await store.query<InvitationRecord>(INVITATION_KIND, {
        equals,
        sort: { path: 'createdAt', direction: 'desc' },
        limit: 500,
        offset: 0,
      })
      return page.items.map((d) => ({ ...d.data, hash: d.id }))
    },
    async claim(hash, slot, by) {
      const store = await open()
      const db = store.conn as unknown as ClaimDb
      const documents = (store.mod as unknown as { schema: { documents: unknown } }).schema.documents
      const rows = await db
        .insert(documents)
        .values({ tenant: INVITATIONS_TENANT, kind: CLAIM_KIND, id: claimId(hash, slot), data: { hash, by }, createdBy: by, updatedBy: by })
        .onConflictDoNothing()
        .returning()
      return rows.length > 0
    },
    async release(hash, slot) {
      await (await open()).remove(CLAIM_KIND, claimId(hash, slot))
    },
    async uses(hash) {
      // `total` counts every match; one row is enough to be given it.
      const page = await (await open()).query<Record<string, unknown>>(CLAIM_KIND, {
        equals: [{ path: 'hash', value: hash }],
        limit: 1,
        offset: 0,
      })
      return page.total
    },
  }
}
