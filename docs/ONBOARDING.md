# Signup, invitations and organisation provisioning

How someone goes from "I have no account" to "my organisation is running", and
what the console and the platform each do on the way. Written 2026-12-02.

## The journey

1. **Sign up.** Keycloak self-registration stays open. An account on its own
   grants nothing: no organisation, no namespace, no repository. While the
   platform has an email server (Settings → Email), Keycloak makes every new
   account verify its email address before it can sign in.
2. **The invitation.** `/onboarding` asks for an invitation token — pasted, or
   taken from an invite link (`/onboarding?invite=adhinv_…`; the token is
   removed from the address bar at once and kept across the Keycloak round trip
   in session storage). The token is checked as it is pasted
   (`POST /api/invitations/inspect`, consumes nothing) and the page says what it
   is for.
   - **Join invitation** → one button. The person is added to the
     organisation's Keycloak groups (`org-<slug>`, plus `org-<slug>-admin` for
     an admin invitation, plus `ws-team-<slug>.<team>` when it names a team), to
     its Gitea organisation, and the session moves into it
     (`POST /api/organizations/join`), and the console opens in it. Done —
     nothing to provision.
   - **Create invitation** → the wizard continues.
   - **Platform staff** (`platform-admin`, `platform-engineer`, `super-admin`)
     need no invitation.
3. **Name it**, **review** what it will get, **create**.
4. **Provisioning**, followed live (`console.provisioning` job, persisted after
   every change), each part reported as the system that owns it says it is:

   | Step | What | Done when |
   | --- | --- | --- |
   | Identity | Keycloak groups `org-<slug>`, `org-<slug>-admin`, creator in both | the groups exist with the creator in them (inline, before anything else) |
   | Organisation | `Organisation` XR: home namespace, quota, LimitRange, RBAC | `Ready=True` and `CredentialsReady=True` |
   | Git, registry, credentials | composed by the Organisation: Gitea org, private Harbor project `<slug>`, the org's own Gitea bot / Harbor robot / RustFS user / RabbitMQ vhost behind store `tenant-<slug>` | `CredentialsReady=True` (reason `Retrying` is shown with the setup Job's failure count) |
   | Default team ("Platform Team") | `ws-team-<slug>.platform` (creator in it), team record, `Team` XR `<slug>-platform` | `Ready=True` and `GiteaTeamReady=True` |
   | Default project | `Project` XR `<slug>` (team `platform`, dev/test/prod, Argo CD AppProject, Kargo project), project record | `Ready=True` and `TenancyReady=True` |
   | Your Gitea access | creator in the Gitea org's `Owners` team | done — or *deferred* until the creator's first Gitea sign-in (the Gitea account does not exist before it) |
   | Grafana | folder + team (the console's; nothing composes it) | API answered |

   The extra conditions are waited on whenever the XR reports them; a control
   plane older than them is judged by `Ready` alone.

   A composition that refuses (Synced=False — a reserved name, a namespace
   another organisation holds) is reported as **failed** in Crossplane's own
   words. The run waits up to 15 minutes; what is still converging after that
   is reported as such (job `partial`), and the job is re-read from the
   cluster whenever it is looked at again, so it ends `succeeded` without a
   retry. A notification lands when it finishes, and the contact is emailed
   when email is configured. `/onboarding?provisioning=1` reopens the view.

## Invitation tokens

- `adhinv_` + 32 random bytes (base64url). Shown **once** (in the issuing
  response); stored only as SHA-256, which is also the document id, in the
  console database's `_invitations` system tenant (no session can be scoped
  to it).
- Kinds: `create-org` (issued by platform staff — Settings → Invitations shows
  a second list for them) and `join-org` (issued by that organisation's admins,
  confirmed live against Keycloak; role `admin|member`, optional team of that
  organisation).
- A join invitation carries its issuer's authority, so that is checked again
  at **redemption**, live: the issuer must still be an admin of the
  organisation (`org-<slug>-admin`) or platform staff, or the invitation lets
  nobody in (`403 invitation_issuer_lost`; Keycloak unreachable ⇒ 503). This
  covers every way someone loses the role — leaving, Settings → Members,
  Keycloak's own admin console — so their invitations are not revoked one by
  one. It is bound to the organisation's tenant id at issue: a name given back
  and created again is another organisation (`410 organisation_gone`). A team
  invitation is refused when the team's group no longer exists
  (`410 team_gone`); it never re-creates it. Every refusal gives the use back.
- After issue a record is only ever changed one key at a time in the database
  (revocation, redemption, email delivery — `mergeDocument` /
  `appendToDocumentArray` in `@adhar/db`), never by writing a copy read
  earlier, so a redemption cannot undo a concurrent revocation or vice versa.
- Expire (default 14 days create / 7 days join, at most 90), revocable, 1–50
  uses (default 1). Bound to an email address ⇒ single use, and only an
  account whose **verified** email (read from Keycloak, never from the token or
  the session) is that address may redeem it.
- Uses are claimed **atomically**: use *n* is a document `<hash>:<n>` inserted
  with `ON CONFLICT DO NOTHING`, so two replicas cannot both take the last use.
  A use is claimed before the organisation is created (or the person added)
  and released if that then fails — a token is never spent on nothing.
- Failed attempts (unknown, expired, revoked, used, wrong address) are limited
  per account and per client address: 10 per 15 minutes, then 429 with
  `Retry-After`.
- Emailed when the issuer asks, an address is given and email is configured;
  the link can always be copied.

## Creating an organisation (`POST /api/organizations`)

- RBAC `create organizations.console.adhar.io` remains a coarse switch.
- Who may create (staff, or the creator of a retried create) is read from
  Keycloak NOW; when it cannot be asked nothing is created
  (`503 authorization_unavailable`), never the session's groups.
- The name must be free in Gitea too: Gitea users and organisations share one
  name space and every account gets a Gitea user named after its email's
  local part, so `GET /api/v1/users/<slug>` answering 200 is `409 name_taken`
  (a Gitea that cannot be asked is skipped; one that answers anything but 404
  counts as taken). A refused name is offered "Choose another name" on the
  provisioning step, which returns to naming with the invitation kept.
- Not platform staff ⇒ a valid `create-org` invitation is required, and at most
  `ADHAR_ORG_CREATE_LIMIT` (default 3) organisations created per account.
- **A retried create is success.** If the caller already created an
  organisation of that name and is in its admin group, the answer is `200` with
  that organisation (`resumed: true`), its provisioning restarted when it is not
  running or done. No second organisation, no `409 name_taken`, no second use
  of the invitation.
- **Abandon** (`POST /api/organizations/<id>/abandon`, `{confirm: <name>}`):
  the creator, while nobody else is in it, can give back an organisation whose
  provisioning failed. Its Keycloak groups, directory entry and the
  console-declared Project/Team XRs go. The console may not delete
  Organisation XRs (`TestConsoleMayWriteTenancyXRs` in the platform repo).
- **Reusing an organisation name.** A name once used stays reserved: the old
  organisation's Gitea org, Harbor project, storage user, vhost and Secret
  `adhar-system/tenant-<slug>-delivery` outlive it, and the Organisation's
  setup Job refuses to hand them to a new Organisation (the Secret carries the
  old uid). The console refuses such a name up front (`409 name_retired`,
  invitation not spent), and the give-back answer says the name stays reserved
  until a platform admin purges it. The person starts again under another
  name — with a new invitation, since theirs was used.
- **Retry** (`POST /api/organizations/provisioning/retry`, org admins): runs
  the whole journey again; every step is idempotent.

## What changed in who-does-what

- Removed duplicates of the Organisation composition: the console no longer
  creates the Harbor project when the control plane accepted the Organisation.
  It never creates an **Argo CD AppProject**, on any path: the Project
  composition composes `AppProject/<project>` and refuses a name it did not
  make, so one made by the console would hold the default project unready
  forever (the console's RBAC no longer grants AppProject writes either). The
  direct path (namespace, RBAC, Gitea and Harbor organisations) runs **only**
  when there is no control plane (Organisation CRD absent / no ServiceAccount)
  — never around a control plane that *refused* the write.
- Gitea membership: the platform maps Keycloak groups to Gitea teams every 5
  minutes (`org-<org>-admin` → Owners, `org-<org>` → `members`,
  `ws-team-<org>.<team>` → that team), applied at the person's next Gitea
  sign-in. The console keeps an admin-API fallback so it takes effect at once:
  admins into `Owners`, plain members into `members` (never Owners); it never
  creates `members` (the Organisation's setup Job does: read, no repositories).
  Added on create/join/add-member, moved on role change, removed on
  leave/remove; pending ones retried when the person lists their organisations.
- Repository writes made with the console's Gitea admin credentials are held
  to the caller's organisation and run AS the caller (Gitea `Sudo`), so Gitea's
  own permissions apply too (`tenancy/repo-scope.ts`): deleting an application
  (`/api/apps/delete` — the Application XR must be the caller's organisation's;
  its repository is `<org>/<name>`, the install org only for the platform's
  own), the catalog teardown's repository step and scorecard fixes. Platform
  staff may act on any organisation. No Gitea account yet ⇒ nothing is
  written, never an admin write instead.
- The caller's Gitea account is the Keycloak auth source's account whose
  `login_name` is their Keycloak subject (`gitea-sudo.ts`;
  `GITEA_KEYCLOAK_SOURCE_ID` pins the source, otherwise any non-local source
  counts — Gitea's API does not list auth sources). The token's email may be
  unverified, so it is only a fallback, and never to a local account or to an
  account another subject holds.
- Team names `owners`, `members` and `delivery` are reserved in every
  organisation (`400 reserved_team_slug`); the Team composition refuses them too.
- Repositories and Applications: the scaffolder puts a tenant's repository in
  the tenant's Gitea org and its Application XR in a project the tenant owns
  (tenancy/scaffold-scope.ts); a Project XR names the tenant organisation and
  its repository is `<org>/<project>`. No console path creates a Repository XR
  directly (Applications compose theirs from `source.repoURL`).
- Projects created in Settings → Projects are Project XRs named
  `<org>-<project>` (their namespaces are global), owned by a team of THIS
  organisation, environments `dev|test|prod`; `giteaOrg`/`harborProject` are the
  organisation's slug (they were the console tenant id, which names nothing on
  the platform). A Project XR of another organisation with the same name is
  refused, never written over or deleted.
- The first team is the organisation's own "Platform Team", slug `platform`. The
  slug is unique only inside its organisation, and the group
  (`ws-team-<org>.platform`), Team XR (`<org>-platform`), Gitea team and quota key
  all carry the organisation, so it shares nothing with the platform's own team
  (`ws-team-adhar.platform`). Until 2026-12-20 it was "Core Team", slug `core`.
  An organisation whose `core` team nobody has edited is moved the next time its
  teams are listed (tenancy/first-team.ts): new team, its people, its Projects,
  then the old team goes. An open invitation into `core` then answers
  `410 team_gone`; send a new one. Left alone: a first team somebody renamed or
  described, an organisation that already has a `platform` team, and one with a
  Project the console did not declare.
- Adding an existing account whose email is unverified is refused with a
  pointer to invitations — the invitation proves the inbox (and, bound to the
  address, the verified email).

## Email (Settings → Email, platform admins)

The platform's SMTP server is ONE Kubernetes Secret, a contract with the
platform: Keycloak's realm `smtpServer` follows it and `verifyEmail` is on
while it is enabled.

```
adhar-system/adhar-smtp   (labels adhar.io/contract=smtp, app.kubernetes.io/managed-by=adhar-console)
  enabled          "true" | "false"
  host             smtp.example.com
  port             "587"
  security         starttls | ssl | none
  from             noreply@example.com
  fromDisplayName  Adhar
  username         (empty = no AUTH)
  password         (write-only in the API)
```

- `GET/PUT /api/settings/smtp`, `POST /api/settings/smtp/test` — platform
  admins only (live groups; Keycloak unreachable ⇒ 503, never the session's
  groups — the same for issuing/listing/revoking create-org invitations and
  `GET /api/people/unverified`). The page also shows the realm's state read-only
  (`smtpServer.host`, `verifyEmail`, `resetPasswordAllowed`, via view-realm)
  and says **Keycloak applies changes within 5 minutes**. An enabled server
  without host/from, a bad port or an unknown security is refused before
  saving — Keycloak would refuse it and leave verification off. The password is never returned; a blank one keeps
  the stored password, `clearPassword: true` removes it. AUTH over `none` is
  refused except to an in-cluster relay. A test email can use unsaved values.
- `mail.ts`: when the Secret exists it decides (disabled ⇒ no email even with
  `SMTP_*` set); otherwise `MAIL_API_*`, then `SMTP_*` from the environment.
  Cached 30 s per replica; the replica that saved it reloads at once.
- Notification routing's **email** channel now delivers: a new (not
  de-duplicated) notification whose category is routed to email is sent to the
  route's address — `deploys` (gitops), `policy-violations` (policy),
  `security` (security, and membership/role/token changes) — at most 20 per
  organisation and category per hour.
- RBAC: Role `console-smtp` in `adhar-system` — `create` secrets (Kubernetes
  cannot limit create by name) and `get/update/patch` on `adhar-smtp` only.

## Verifying an email without mail (Settings → Members, platform staff)

Every app's oauth2-proxy (and Plane) refuses an id_token whose
`email_verified` is false, and with no email server Keycloak never sends the
verification mail — so a self-registered person is locked out of everything
but the console until someone vouches for the address.

- `POST /api/people/<id>/verify-email` — platform staff (`platform-admin`,
  `platform-engineer`, `super-admin`, read LIVE from Keycloak; a stale token or
  a role in the body counts for nothing; Keycloak unreachable ⇒ 503, nothing
  done). **Never your own account**, staff included (`cannot_verify_self`).
  Sets `emailVerified=true` and drops a pending `VERIFY_EMAIL`, writing the
  whole account back (a partial PUT can clear fields through the user
  profile). Uses the console service account's existing `manage-users`.
- Recorded as `member.verify_email` (actor, target, time) in the platform
  organisation's audit trail and the server log; with no console database
  nothing is verified. A Keycloak refusal is recorded as a failure.
- `GET /api/people/unverified` — staff: every realm account with an
  unverified email (service accounts and accounts without an email left out),
  plus `mail.state` from `adhar-smtp` (`absent|disabled|incomplete|enabled|unknown`).
- `GET /api/people/me` — anyone: their own `emailVerified`, from Keycloak.
- UI: Members shows an "Email unverified" badge, an "Email unverified" filter,
  "Mark verified" (staff, not on your own row) behind a confirmation that says
  the staff member vouches the address is the person's, a staff-only
  "Unverified accounts" list for the whole realm (most are people in no
  organisation yet), and, while mail is not configured, the banner "Mail is
  not configured: new sign-ups cannot verify their email…". `/onboarding`
  tells an unverified person so after sign-in.
- The person's apps notice at their next token, so they may need to sign in
  again.

## Decisions confirmed by the user (2026-12-02)

- Onboarding no longer offers platform-wide package toggles: tenants do not
  control platform packages; platform staff keep the Marketplace.
- At most 3 organisations created per account (`ADHAR_ORG_CREATE_LIMIT`);
  invitations expire after 14 days (create) and 7 days (join) by default.
- SMTP with `security: none` is refused when it carries a password, unless the
  host is an in-cluster relay.

## Error codes

Every code the endpoints above return has a user-facing message in
`modules/workspace/src/data/members-model.ts` (pinned by
`members-model_test.ts`): `invitation_required`, `invalid_invitation`,
`invitation_expired|revoked|used|wrong_kind|email_mismatch|email_unverified`,
`org_limit_reached`, `organisation_gone`, `invitation_issuer_lost`, `team_gone`,
`authorization_unavailable`, `organisation_in_use`, `not_creator`,
`requires_platform_admin`, `rate_limited`, `project_name_taken`, `no_team`, `name_retired`, `reserved_team_slug`,
`invalid_environment`.

## Code

| Concern | File |
| --- | --- |
| token model, claims, limiter | `apps/console/app/server/tenancy/invitations.ts` |
| issue / list / revoke / inspect | `apps/console/app/server/invitations-api.ts` |
| create gate, resume, join, retry, abandon | `apps/console/app/server/organizations.ts` |
| the journey | `apps/console/app/server/tenant-provisioner.ts`, `provisioning-jobs.ts` |
| XR readiness, Project XRs | `apps/console/app/server/control-plane.ts` |
| Gitea membership | `apps/console/app/server/tenancy/gitea-membership.ts` |
| defaults (team "Platform Team" / `platform`, envs) | `apps/console/app/server/tenancy/defaults.ts` |
| SMTP Secret, settings API, mail | `smtp-config.ts`, `smtp-settings.ts`, `mail.ts` |
| email verification by staff | `people-verification.ts`, `workspace/keycloak-admin.ts` (`markEmailVerified`) |
| routed email | `notify.ts` |
| wizard | `apps/console/app/routes/onboarding.tsx`, `app/data/provisioning.ts` |
| settings pages | `modules/workspace/src/views/{invitations,email}.tsx` |
