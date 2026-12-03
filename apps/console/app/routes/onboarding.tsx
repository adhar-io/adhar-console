import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { AdharLogo, Button, StatusBadge, useAppConfig } from '@adhar/shell-ui'
import { getDemoSession, useAuth, type Session } from '@adhar/auth'
import { cn } from '@adhar/utils'
import {
  abandonOrganization,
  createOrganization,
  type CreatedOrg,
  getProvisioningJob,
  inspectInvitation,
  type InvitationPreview,
  joinOrganization,
  type JoinResult,
  latestProvisioningJob,
  type ProvisioningJob,
  type ProvisionStepResult,
  reauthenticate,
  retryProvisioning,
  sessionAlive,
  tokenFrom,
} from '~/data/provisioning.ts'

export const Route = createFileRoute('/onboarding')({
  head: () => ({ meta: [{ title: 'Get started · Adhar Console' }] }),
  component: OnboardingWizard,
})

/*
 * Onboarding — the one journey from "I signed up" to "my organisation is
 * running" (docs/ONBOARDING.md):
 *
 *   0 Account      sign up (Keycloak self-registration) or sign in
 *   1 Invitation   the token you were sent — or the invite link that carries it.
 *                  A JOIN invitation ends here: you are added to that
 *                  organisation (and its team) and go straight in.
 *                  Platform staff need no invitation to create one.
 *   2 Organization name it
 *   3 Review       what will be created for it
 *   4 Provision    created, then each part followed live as the platform
 *                  reports it — namespace and access, Git organisation and
 *                  registry, default team and project with dev/test/prod,
 *                  your Gitea access — until it is ready. Retry is safe.
 *
 * Signing up alone gives an account, not an organisation: the server refuses
 * to create one without a valid create-org invitation (organizations.ts).
 * `/onboarding?provisioning=1` reopens the provisioning view of the active
 * organisation (the "still being set up" notification links there).
 */

type Step = 0 | 1 | 2 | 3 | 4

interface State {
  orgName: string
  orgDescription: string
  /** Who we notify when provisioning finishes (also stored on the org). */
  contactName: string
  contactEmail: string
  /** The invitation token, as pasted or taken from the invite link. */
  invitation: string
}

const DEFAULT: State = {
  orgName: '',
  orgDescription: '',
  contactName: '',
  contactEmail: '',
  invitation: '',
}

interface StepDef {
  id: Step
  title: string
  eyebrow: string
  description: string
}

const STEPS: StepDef[] = [
  {
    id: 0,
    eyebrow: 'Account',
    title: 'Set up your Adhar workspace',
    description: 'A couple of minutes: your invitation, a name for your organisation, and we provision the rest.',
  },
  {
    id: 1,
    eyebrow: 'Invitation',
    title: 'Your invitation',
    description:
      'Organisations on this platform are created and joined by invitation. Paste the token you were sent, or open the invite link from your email.',
  },
  {
    id: 2,
    eyebrow: 'Organization',
    title: 'Name your organization',
    description: 'This becomes your tenant — it scopes your projects, repositories, registry and namespaces.',
  },
  {
    id: 3,
    eyebrow: 'Review',
    title: 'Review & provision',
    description: 'Confirm what we\'re about to create. Nothing is provisioned until you press the button.',
  },
  {
    id: 4,
    eyebrow: 'Provision',
    title: 'Provisioning your organization',
    description:
      "This runs on the platform, not in your browser — follow along if you like, or close the page and we'll notify you (and email your contact) when it's done.",
  },
]

const STAFF_GROUPS = ['platform-admin', 'platform-engineer', 'super-admin']

/** Preview the slug the server will derive from the org name (mirrors the BFF's slugify). */
function slugPreview(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'org'
}

/**
 * Where the half-filled wizard is parked while the user goes to sign in.
 *
 * `/onboarding` is a public route — "Create a new account" on the sign-in page
 * opens it, and so does an invite link — and signing in is a full-page trip
 * to Keycloak, which discards React state. The invitation token is parked
 * too, so an invite link opened before signing up still counts afterwards.
 *
 * Session storage, not local: this is one sign-up in one tab, and it should not
 * outlive the tab or leak into the next person's.
 */
const RESUME_KEY = 'adhar.onboarding.resume.v2'

interface ResumeBlob {
  step: Step
  orgName: string
  orgDescription: string
  contactName: string
  contactEmail: string
  invitation: string
}

function saveResume(step: Step, s: State) {
  try {
    const blob: ResumeBlob = { step, ...s }
    sessionStorage.setItem(RESUME_KEY, JSON.stringify(blob))
  } catch {
    /* private mode — the flow still works, it just cannot resume */
  }
}

function takeResume(): { step: Step; state: State } | null {
  try {
    const raw = sessionStorage.getItem(RESUME_KEY)
    if (!raw) return null
    sessionStorage.removeItem(RESUME_KEY)
    const b = JSON.parse(raw) as ResumeBlob
    const str = (v: unknown) => (typeof v === 'string' ? v : '')
    return {
      step: ([0, 1, 2, 3].includes(b.step) ? b.step : 0) as Step,
      state: {
        orgName: str(b.orgName),
        orgDescription: str(b.orgDescription),
        contactName: str(b.contactName),
        contactEmail: str(b.contactEmail),
        invitation: str(b.invitation),
      },
    }
  } catch {
    return null
  }
}

/**
 * The invitation in the URL (`?invite=adhinv_…`), taken out of the address bar
 * at once so it is not left in history, bookmarks or a screenshot.
 */
function takeInviteFromUrl(): string | null {
  try {
    const url = new URL(globalThis.location.href)
    const raw = url.searchParams.get('invite') ?? new URLSearchParams(url.hash.replace(/^#/, '')).get('invite')
    if (!raw) return null
    url.searchParams.delete('invite')
    url.hash = ''
    history.replaceState(history.state, '', url.pathname + url.search)
    return tokenFrom(raw)
  } catch {
    return null
  }
}

function wantsProvisioningView(): boolean {
  try {
    return new URL(globalThis.location.href).searchParams.get('provisioning') === '1'
  } catch {
    return false
  }
}

/** The account step's heading for the three ways someone can arrive at it. */
function accountHeading(
  session: Session | null,
  configured: boolean,
): Pick<StepDef, 'title' | 'description'> {
  if (session) return STEPS[0]
  if (!configured) {
    return {
      title: 'Explore the console',
      description:
        'Keycloak isn’t configured, so there is no account to create — walk the setup with a demo session instead.',
    }
  }
  return {
    title: 'First, an account',
    description:
      'Your organisation is created under your account, so that comes first. It takes a minute, and everything you enter here — your invitation included — is kept while you do it.',
  }
}

function OnboardingWizard() {
  const nav = useNavigate()
  const { session, setSession, configured, signup } = useAuth()
  const selfRegistration = useAppConfig().data?.selfRegistration ?? false
  const [authBusy, setAuthBusy] = useState<'signup' | 'signin' | null>(null)
  const resumed = useRef(takeResume())
  const watching = useRef(wantsProvisioningView())
  const [step, setStep] = useState<Step>(watching.current ? 4 : resumed.current?.step ?? 0)
  const [state, setState] = useState<State>(resumed.current?.state ?? DEFAULT)
  const [preview, setPreview] = useState<InvitationPreview | null>(null)
  const [joined, setJoined] = useState<JoinResult | null>(null)

  // An invite link: the token goes into the wizard (and out of the URL).
  useEffect(() => {
    const t = takeInviteFromUrl()
    if (t) setState((s) => ({ ...s, invitation: t }))
  }, [])

  const [authed, setAuthed] = useState<boolean | null>(null)
  useEffect(() => {
    let live = true
    if (session) {
      setAuthed(true)
      return
    }
    void sessionAlive().then((ok) => {
      if (live) setAuthed(ok)
    })
    return () => {
      live = false
    }
  }, [session])
  const needsSignIn = authed === false
  // Signed in and holding an invitation: straight to it.
  useEffect(() => {
    if (authed === true && state.invitation && step === 0) setStep(1)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authed, state.invitation])
  const isStaff = (session?.user.groups ?? []).some((g) => STAFF_GROUPS.includes(g))

  // Prefill the contact from the signed-in user — they can change it.
  useEffect(() => {
    const u = session?.user
    if (!u) return
    setState((s) => (s.contactEmail || s.contactName ? s : { ...s, contactName: u.name ?? '', contactEmail: u.email ?? '' }))
  }, [session])

  // A create-org invitation (or staff) is what lets the wizard go past step 1.
  const canCreate = isStaff || preview?.kind === 'create-org'

  const canContinue = useMemo(() => {
    if (step === 1) return canCreate
    if (step === 2) return state.orgName.trim().length > 0 && state.orgName.trim().length <= 60
    return true
  }, [step, state.orgName, canCreate])

  function next() {
    if (!canContinue) return
    if (step === 3) {
      if (needsSignIn) {
        saveResume(3, state)
        reauthenticate('/onboarding')
        return
      }
      setStep(4)
      return
    }
    if (step === 4) return
    setStep((step + 1) as Step)
  }
  function back() {
    if (step === 0 || step === 4) return
    setStep((step - 1) as Step)
  }

  function parkAndSignIn() {
    saveResume(3, state)
    reauthenticate('/onboarding')
  }
  function createAccount() {
    setAuthBusy('signup')
    saveResume(1, state)
    void signup({ returnTo: '/onboarding' })
  }
  function signInFromAccountStep() {
    setAuthBusy('signin')
    saveResume(1, state)
    reauthenticate('/onboarding')
  }
  function continueAsDemo() {
    setSession(getDemoSession())
    setStep(1)
  }
  function skipOnboarding() {
    try {
      localStorage.setItem('adhar.onboarding.completed', new Date().toISOString())
    } catch {
      /* private mode — non-fatal */
    }
    nav({ to: '/' })
  }

  const current = step === 0 ? { ...STEPS[0], ...accountHeading(session, configured) } : STEPS[step]
  const progressPct = ((step + 1) / STEPS.length) * 100
  const provisioning = step === 4
  const accountGate = step === 0 && !session
  // On the invitation step a JOIN invitation has its own button; the footer's
  // Continue is for creating.
  const joinPath = step === 1 && (preview?.kind === 'join-org' || joined !== null)

  return (
    <div className="relative min-h-screen overflow-hidden bg-surface-app">
      <div aria-hidden className="pointer-events-none absolute inset-0">
        <div
          className="adhar-aurora absolute -top-1/3 left-[30%] h-184 w-184 -translate-x-1/2 rounded-full opacity-60 blur-3xl dark:opacity-40"
          style={{
            background:
              'radial-gradient(circle, color-mix(in oklch, var(--color-brand-500) 22%, transparent) 0%, transparent 70%)',
          }}
        />
        <div
          className="adhar-aurora-slow absolute -bottom-1/4 right-[-10%] h-136 w-136 rounded-full opacity-50 blur-3xl dark:opacity-30"
          style={{
            background:
              'radial-gradient(circle, color-mix(in oklch, var(--color-accent-500) 20%, transparent) 0%, transparent 70%)',
          }}
        />
        <div
          className="absolute inset-0 opacity-40 dark:opacity-35"
          style={{
            backgroundImage:
              'linear-gradient(var(--color-edge-default) 1px, transparent 1px), linear-gradient(90deg, var(--color-edge-default) 1px, transparent 1px)',
            backgroundSize: '52px 52px',
            maskImage: 'radial-gradient(ellipse 70% 60% at 50% 45%, transparent 30%, black 100%)',
            WebkitMaskImage: 'radial-gradient(ellipse 70% 60% at 50% 45%, transparent 30%, black 100%)',
          }}
        />
      </div>

      <div className="relative mx-auto flex min-h-screen max-w-5xl flex-col px-4 py-8 sm:px-6 lg:px-8 lg:py-10">
        <header className="mb-8 flex items-center justify-between gap-3">
          <AdharLogo symbolSize={34} subtitle="Console" />
          <div className="flex items-center gap-3">
            {provisioning ? null : (
              <button
                type="button"
                onClick={skipOnboarding}
                title="Go to the console now — you can finish this later"
                className="text-xs font-medium text-content-subtle underline-offset-4 transition-colors hover:text-content hover:underline"
              >
                Skip for now
              </button>
            )}
            {session ? (
              <div className="inline-flex h-10 items-center gap-2.5 rounded-full border border-edge-default bg-surface-raised/80 py-1 pl-1.5 pr-3.5 shadow-sm backdrop-blur">
                <span className="flex h-7 w-7 items-center justify-center rounded-full bg-linear-to-br from-brand-500 to-accent-500 text-[11px] font-semibold text-white">
                  {initials(session.user.name)}
                </span>
                <span className="hidden flex-col leading-tight sm:flex">
                  <span className="text-xs font-semibold text-content">{session.user.name}</span>
                  <span className="text-[10px] text-content-subtle">{session.user.email}</span>
                </span>
                <span className="ml-0.5 inline-flex items-center gap-1 rounded-full bg-emerald-50 dark:bg-emerald-500/10 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-emerald-700 dark:text-emerald-300 ring-1 ring-inset ring-emerald-200">
                  <IconShieldMini /> SSO
                </span>
              </div>
            ) : null}
          </div>
        </header>

        <nav aria-label="Onboarding progress" className="mb-8">
          <ol className="hidden items-start md:flex">
            {STEPS.map((s, i) => {
              const done = s.id < step
              const active = s.id === step
              const last = i === STEPS.length - 1
              return (
                <li key={s.id} className="relative flex flex-1 flex-col items-center">
                  {!last ? (
                    <span aria-hidden className="absolute left-1/2 top-3.5 h-0.5 w-full bg-edge-default">
                      <span
                        className="block h-full bg-brand-500 transition-[width] duration-500 ease-smooth"
                        style={{ width: done ? '100%' : '0%' }}
                      />
                    </span>
                  ) : null}
                  <span
                    className={cn(
                      'relative z-10 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold transition-all duration-300',
                      done && 'bg-brand-600 text-white',
                      active && 'bg-brand-600 text-white ring-4 ring-brand-500/20 shadow-md shadow-brand-600/30',
                      !done && !active && 'bg-surface-raised text-content-subtle ring-1 ring-inset ring-edge-strong',
                    )}
                  >
                    {done ? <IconCheck /> : s.id + 1}
                  </span>
                  <span
                    className={cn(
                      'mt-2 text-[10px] font-semibold uppercase tracking-widest transition-colors',
                      active ? 'text-brand-700 dark:text-brand-300' : done ? 'text-content-muted' : 'text-content-subtle',
                    )}
                  >
                    {s.eyebrow}
                  </span>
                </li>
              )
            })}
          </ol>
          <div className="h-1 overflow-hidden rounded-full bg-surface-sunken md:hidden">
            <div
              className="h-full rounded-full bg-brand-500 transition-[width] duration-500 ease-smooth"
              style={{ width: `${progressPct}%` }}
            />
          </div>
          <div className="mt-1 flex justify-between text-[11px] text-content-subtle md:hidden">
            <span>
              Step {step + 1} of {STEPS.length}
            </span>
            <span className="font-medium text-brand-700 dark:text-brand-300">{current.eyebrow}</span>
          </div>
        </nav>

        <main className="flex-1">
          <div className="relative overflow-hidden rounded-3xl border border-edge-default bg-surface-raised/90 shadow-2xl shadow-brand-950/10 ring-1 ring-black/5 backdrop-blur-xl dark:bg-surface-raised/80 dark:shadow-black/40 dark:ring-white/8">
            <span
              aria-hidden
              className="pointer-events-none absolute inset-x-0 top-0 h-px bg-linear-to-r from-transparent via-brand-500/70 to-transparent"
            />
            <div className="relative border-b border-edge-subtle px-6 py-6 sm:px-10 sm:py-8">
              <div className="relative">
                <div className="text-[11px] font-semibold uppercase tracking-widest text-brand-700 dark:text-brand-300">
                  Step {step + 1} · {current.eyebrow}
                </div>
                <h1 className="mt-1.5 text-2xl font-semibold tracking-tight text-content sm:text-3xl">
                  {current.title}
                </h1>
                <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-content-muted">{current.description}</p>
              </div>
            </div>

            <div key={step} className="rise-in px-6 py-6 sm:px-10 sm:py-8">
              {step === 0 && (
                <StepAccount
                  session={session}
                  authed={authed}
                  configured={configured}
                  selfRegistration={selfRegistration}
                  busy={authBusy}
                  hasInvitation={Boolean(state.invitation)}
                  onCreateAccount={createAccount}
                  onSignIn={signInFromAccountStep}
                  onDemo={continueAsDemo}
                />
              )}
              {step === 1 && (
                <StepInvitation
                  state={state}
                  setState={setState}
                  isStaff={isStaff}
                  signedIn={authed === true}
                  preview={preview}
                  setPreview={setPreview}
                  joined={joined}
                  onJoined={setJoined}
                  onSignIn={() => {
                    saveResume(1, state)
                    reauthenticate('/onboarding')
                  }}
                />
              )}
              {step === 2 && <StepOrg state={state} setState={setState} />}
              {step === 3 && <StepReview state={state} needsSignIn={needsSignIn} onEdit={setStep} isStaff={isStaff} />}
              {step === 4 && (
                <StepProvision
                  state={state}
                  watchOnly={watching.current}
                  navHome={() => nav({ to: '/' })}
                  onSignIn={parkAndSignIn}
                />
              )}
            </div>

            {!provisioning ? (
              <div className="flex flex-col-reverse items-stretch gap-2 border-t border-edge-subtle bg-surface-sunken/60 px-6 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-10">
                <div>
                  {step > 0 && !joined ? (
                    <Button variant="ghost" size="md" onClick={back} leading={<IconArrowLeft />}>
                      Back
                    </Button>
                  ) : null}
                </div>
                <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center">
                  <button
                    type="button"
                    onClick={skipOnboarding}
                    className="text-center text-xs font-medium text-content-muted hover:text-content"
                  >
                    I'll finish later
                  </button>
                  {accountGate || joinPath ? null : (
                    <Button
                      variant="primary"
                      size="md"
                      onClick={next}
                      disabled={!canContinue}
                      trailing={<IconArrowRight />}
                    >
                      {step === 3 ? (needsSignIn ? 'Sign in & provision' : 'Create organization') : 'Continue'}
                    </Button>
                  )}
                </div>
              </div>
            ) : null}
          </div>
        </main>

        <footer className="mt-10 text-center text-[11px] text-content-subtle">
          Everything you set here can be changed later in Settings.
        </footer>
      </div>
    </div>
  )
}

/* ───── step panels ───── */


/**
 * Step 0 — the account.
 *
 * The workspace is created under an account, so a visitor with no session is
 * offered the two ways to get one before anything else: register (when the
 * realm allows it) or sign in. Both are a full-page trip to Keycloak; the
 * wizard is parked and resumes at the organization step. Someone who would
 * rather look around first can still go on and sign in before provisioning —
 * that path is kept, just not made the headline.
 *
 * A signed-in user sees who they are and moves on. With no identity provider
 * at all (local dev) the only honest offer is the demo session.
 */
function StepAccount({
  session,
  authed,
  configured,
  selfRegistration,
  busy,
  onCreateAccount,
  onSignIn,
  onDemo,
  hasInvitation,
}: {
  session: Session | null
  /** null while the server is still being asked whether a cookie session exists. */
  authed: boolean | null
  configured: boolean
  selfRegistration: boolean
  busy: 'signup' | 'signin' | null
  onCreateAccount: () => void
  onSignIn: () => void
  onDemo: () => void
  /** An invite link was opened: it is kept across the trip to Keycloak. */
  hasInvitation: boolean
}) {
  const highlights = [
    {
      title: 'Unified operator UI',
      body: 'One canvas for requirements, design, delivery, observability, and cost. No more 12 browser tabs.',
    },
    {
      title: 'Open source all the way down',
      body: 'Every feature is aggregated from a real OSS project — Gitea, Argo, Kargo, Harbor, Kyverno, LGTM, Plane, Keycloak.',
    },
    {
      title: 'Your access, everywhere',
      body: 'The console acts as you, not as a shared admin — you see exactly what your Kubernetes permissions allow, and every action is attributed to you.',
    },
    {
      title: 'Set up for you',
      body: 'Your organisation gets its own namespace, Git organisation, private registry, delivery credentials and a first team and project with dev, test and prod — provisioned in the background, reported as it happens.',
    },
  ]

  let identity: ReactNode
  if (session) {
    identity = (
      <div className="flex items-center gap-4 rounded-2xl border border-edge-subtle bg-linear-to-br from-brand-50 dark:from-brand-500/10 via-surface-raised to-accent-50/40 dark:to-accent-500/5 p-4 sm:p-5">
        <span className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-linear-to-br from-brand-500 to-accent-500 text-lg font-semibold text-white shadow-sm">
          {initials(session.user.name)}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wide text-emerald-700 dark:text-emerald-300">
            <IconShieldMini /> {configured ? 'Signed in via single sign-on' : 'Demo session'}
          </div>
          <div className="mt-0.5 truncate text-lg font-semibold text-content">
            Welcome, {firstName(session.user.name)} 👋
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <span className="truncate rounded-full bg-surface-raised px-2 py-0.5 text-[11px] text-content-muted ring-1 ring-inset ring-edge-default">
              {session.user.email}
            </span>
            {session.user.roles.map((r) => (
              <span
                key={r}
                className="rounded-full bg-brand-50 dark:bg-brand-500/10 px-2 py-0.5 text-[10px] font-medium text-brand-700 dark:text-brand-300 ring-1 ring-inset ring-brand-200"
              >
                {r}
              </span>
            ))}
          </div>
        </div>
        <span className="hidden shrink-0 items-center gap-1.5 self-start rounded-full bg-surface-raised px-2.5 py-1 text-[10px] font-semibold text-content-muted shadow-sm ring-1 ring-inset ring-edge-default sm:inline-flex">
          <AdharMark /> {configured ? 'Keycloak' : 'Demo'}
        </span>
      </div>
    )
  } else if (authed === null) {
    identity = (
      <div className="flex items-center gap-3 rounded-2xl border border-edge-subtle bg-surface-sunken/50 px-4 py-4 text-sm text-content-muted">
        <span className="text-brand-600 dark:text-brand-400">
          <MiniSpinner />
        </span>
        Checking whether you’re already signed in…
      </div>
    )
  } else if (!configured) {
    identity = (
      <div className="flex flex-col gap-4 rounded-2xl border border-edge-subtle bg-linear-to-br from-brand-50 dark:from-brand-500/10 via-surface-raised to-accent-50/40 dark:to-accent-500/5 p-5 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <div className="text-[15px] font-semibold text-content">Walk the setup with a demo session</div>
          <p className="mt-1 text-[12px] leading-relaxed text-content-muted">
            Keycloak isn’t configured, so there is no real account to create. Set{' '}
            <code className="rounded bg-surface-sunken px-1 font-mono text-[11px]">KEYCLOAK_URL</code> to
            enable single sign-on.
          </p>
        </div>
        <Button variant="primary" size="md" onClick={onDemo} trailing={<IconArrowRight />}>
          Continue as demo user
        </Button>
      </div>
    )
  } else {
    identity = (
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[3fr_2fr] lg:items-start">
        {/* The account card — the one thing this step is for. */}
        <div className="relative overflow-hidden rounded-2xl border border-edge-default bg-surface-raised p-5 shadow-sm sm:p-6">
          <span
            aria-hidden
            className="pointer-events-none absolute inset-x-0 -top-20 h-32 opacity-70 blur-2xl"
            style={{
              backgroundImage:
                'radial-gradient(60% 100% at 30% 100%, color-mix(in oklch, var(--color-brand-500) 30%, transparent), transparent 70%)',
            }}
          />
          <div className="relative">
            <div className="flex items-center gap-3">
              <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-linear-to-br from-brand-500 to-accent-500 text-white shadow-md shadow-brand-600/25">
                <IconUserPlus />
              </span>
              <div className="min-w-0">
                <div className="text-[15px] font-semibold text-content">
                  {selfRegistration ? 'Create your account' : 'Sign in to continue'}
                </div>
                <div className="text-[12px] text-content-muted">
                  Handled by Keycloak — your password never touches the console.
                </div>
              </div>
            </div>

            <div className="mt-5 space-y-2.5">
              {selfRegistration ? (
                <>
                  <button
                    type="button"
                    onClick={onCreateAccount}
                    disabled={busy !== null}
                    className="group relative flex h-11 w-full items-center justify-center gap-2.5 overflow-hidden rounded-xl bg-linear-to-r from-brand-600 to-accent-600 px-4 text-sm font-semibold text-white shadow-lg shadow-brand-600/25 ring-1 ring-inset ring-white/15 transition-all hover:shadow-brand-600/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40 disabled:opacity-80"
                  >
                    <span
                      aria-hidden
                      className="absolute inset-0 -translate-x-full bg-linear-to-r from-transparent via-white/20 to-transparent transition-transform duration-700 group-hover:translate-x-full"
                    />
                    {busy === 'signup' ? <MiniSpinner /> : null}
                    {busy === 'signup' ? 'Taking you to Keycloak…' : 'Create account'}
                    {busy === 'signup' ? null : (
                      <span aria-hidden className="text-white/70 transition-transform duration-300 group-hover:translate-x-1">
                        <IconArrowRight />
                      </span>
                    )}
                  </button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="md"
                    block
                    onClick={onSignIn}
                    loading={busy === 'signin'}
                  >
                    {busy === 'signin' ? 'Taking you to sign in…' : 'I already have an account'}
                  </Button>
                </>
              ) : (
                <>
                  <Button
                    type="button"
                    variant="primary"
                    size="md"
                    block
                    onClick={onSignIn}
                    loading={busy === 'signin'}
                    trailing={busy === 'signin' ? undefined : <IconArrowRight />}
                  >
                    {busy === 'signin' ? 'Taking you to sign in…' : 'Sign in with Single Sign-On'}
                  </Button>
                  {/* Registration is closed on this platform; say so rather
                      than end at an identity-provider error page. */}
                  <div className="flex items-start gap-2.5 rounded-lg border border-dashed border-edge-default px-3 py-2.5 text-[12px] leading-relaxed text-content-muted">
                    <span className="mt-0.5 text-brand-600 dark:text-brand-400">
                      <IconUserPlus size={14} />
                    </span>
                    <span>
                      Need an account?{' '}
                      <span className="font-medium text-content">Ask your platform administrator to create one</span>{' '}
                      — self sign-up is turned off for this platform.
                    </span>
                  </div>
                </>
              )}
            </div>

            <p className="mt-4 text-[11px] leading-relaxed text-content-subtle">
              You’ll come straight back here afterwards, at the next step.
            </p>
          </div>
        </div>

        {/* What the account unlocks, in three lines — so the ask has a reason. */}
        <div className="rounded-2xl border border-edge-subtle bg-surface-sunken/50 p-5">
          <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-content-subtle">
            Why an account first
          </div>
          <ul className="mt-3 space-y-3 text-[12px] leading-relaxed text-content-muted">
            <li className="flex gap-2.5">
              <span className="mt-0.5 flex h-5 w-5 flex-none items-center justify-center rounded-full bg-brand-500/12 text-brand-700 dark:text-brand-300">
                <IconCheck />
              </span>
              <span>
                <span className="font-medium text-content">Your workspace is yours.</span> The organization is
                created under your account, so someone has to own it.
              </span>
            </li>
            <li className="flex gap-2.5">
              <span className="mt-0.5 flex h-5 w-5 flex-none items-center justify-center rounded-full bg-brand-500/12 text-brand-700 dark:text-brand-300">
                <IconCheck />
              </span>
              <span>
                <span className="font-medium text-content">One sign-in for everything.</span> The same account
                opens every tool on the platform, with your permissions applied.
              </span>
            </li>
            <li className="flex gap-2.5">
              <span className="mt-0.5 flex h-5 w-5 flex-none items-center justify-center rounded-full bg-brand-500/12 text-brand-700 dark:text-brand-300">
                <IconCheck />
              </span>
              <span>
                <span className="font-medium text-content">Nothing is lost.</span> What you type in this wizard
                is kept across the trip to Keycloak and back.
              </span>
            </li>
          </ul>
          {hasInvitation ? (
            <p className="mt-4 rounded-lg border border-emerald-200 bg-emerald-50/60 px-3 py-2 text-[12px] text-emerald-800 dark:border-emerald-500/25 dark:bg-emerald-500/10 dark:text-emerald-200">
              Your invitation is saved — it will be waiting for you after you sign in.
            </p>
          ) : null}
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-6">
      {identity}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {highlights.map((h, i) => (
          <div
            key={h.title}
            className="rounded-xl border border-edge-subtle bg-surface-sunken/50 p-4 transition-colors hover:border-edge-default hover:bg-surface-sunken/80"
          >
            <div className="flex items-center gap-2">
              <span className="flex h-6 w-6 items-center justify-center rounded-full bg-brand-50 dark:bg-brand-500/10 text-[11px] font-semibold text-brand-700 dark:text-brand-300 ring-1 ring-inset ring-brand-200 dark:ring-brand-500/30">
                {i + 1}
              </span>
              <div className="text-[13px] font-semibold text-content">{h.title}</div>
            </div>
            <p className="mt-2 text-[12px] leading-relaxed text-content-muted">{h.body}</p>
          </div>
        ))}
      </div>
    </div>
  )
}

function StepOrg({
  state,
  setState,
}: {
  state: State
  setState: React.Dispatch<React.SetStateAction<State>>
}) {
  const trimmed = state.orgName.trim()
  const tooLong = trimmed.length > 60
  const slug = slugPreview(trimmed)
  return (
    <div className="max-w-2xl space-y-6">
      <label className="block">
        <span className="block text-xs font-semibold uppercase tracking-[0.06em] text-content-subtle">
          Organization name
        </span>
        <input
          autoFocus
          value={state.orgName}
          onChange={(e) => setState((s) => ({ ...s, orgName: e.target.value }))}
          placeholder="Your organization name"
          maxLength={80}
          className={cn(
            'mt-1.5 w-full rounded-lg border bg-surface-raised px-3 py-2.5 text-sm text-content shadow-sm focus:outline-none focus-visible:ring-2',
            tooLong
              ? 'border-rose-300 focus-visible:ring-rose-500/20'
              : 'border-edge-default focus-visible:border-brand-400 focus-visible:ring-brand-500/40',
          )}
        />
        <span className={cn('mt-1 block text-[11px]', tooLong ? 'text-rose-600' : 'text-content-subtle')}>
          {tooLong
            ? 'Keep it under 60 characters.'
            : 'The display name for your tenant. You can rename it later in Settings.'}
        </span>
      </label>

      <div className="rounded-xl border border-edge-subtle bg-surface-sunken/60 p-4">
        <div className="text-xs font-semibold uppercase tracking-[0.06em] text-content-subtle">
          Workspace URL preview
        </div>
        <div className="mt-2 flex items-center overflow-hidden rounded-lg border border-edge-default bg-surface-raised font-mono text-sm shadow-sm">
          <span className="border-r border-edge-subtle bg-surface-sunken px-3 py-2 text-xs text-content-subtle">
            adhar.io/
          </span>
          <span className="truncate px-3 py-2 text-content">{slug}</span>
        </div>
        <p className="mt-2 text-[11px] leading-snug text-content-subtle">
          The slug and a unique id are generated server-side when you provision — this is a preview.
          It scopes your URLs and Kubernetes namespace prefixes.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <label className="block">
          <span className="block text-xs font-semibold uppercase tracking-[0.06em] text-content-subtle">
            Contact name
          </span>
          <input
            value={state.contactName}
            onChange={(e) => setState((s) => ({ ...s, contactName: e.target.value }))}
            placeholder="Who owns this workspace?"
            maxLength={80}
            className="mt-1.5 w-full rounded-lg border border-edge-default bg-surface-raised px-3 py-2.5 text-sm text-content shadow-sm focus:outline-none focus-visible:border-brand-400 focus-visible:ring-2 focus-visible:ring-brand-500/40"
          />
        </label>
        <label className="block">
          <span className="block text-xs font-semibold uppercase tracking-[0.06em] text-content-subtle">
            Contact email
          </span>
          <input
            type="email"
            value={state.contactEmail}
            onChange={(e) => setState((s) => ({ ...s, contactEmail: e.target.value }))}
            placeholder="you@company.com"
            className="mt-1.5 w-full rounded-lg border border-edge-default bg-surface-raised px-3 py-2.5 text-sm text-content shadow-sm focus:outline-none focus-visible:border-brand-400 focus-visible:ring-2 focus-visible:ring-brand-500/40"
          />
          <span className="mt-1 block text-[11px] text-content-subtle">
            We email this address when provisioning finishes — you don't have to wait on this page.
          </span>
        </label>
      </div>

      <label className="block">
        <span className="block text-xs font-semibold uppercase tracking-[0.06em] text-content-subtle">
          Description <span className="font-normal normal-case text-content-subtle">· optional</span>
        </span>
        <textarea
          value={state.orgDescription}
          onChange={(e) => setState((s) => ({ ...s, orgDescription: e.target.value }))}
          placeholder="What does this workspace do? (helps your teammates)"
          rows={2}
          className="mt-1.5 w-full resize-none rounded-lg border border-edge-default bg-surface-raised px-3 py-2 text-sm text-content shadow-sm focus:outline-none focus-visible:border-brand-400 focus-visible:ring-2 focus-visible:ring-brand-500/40"
        />
      </label>
    </div>
  )
}

/**
 * Step 1 — the invitation.
 *
 * The token is checked as soon as it is pasted (it consumes nothing) and the
 * card says what it is for. A JOIN invitation is redeemed right here: one
 * button, and the person is in the organisation (and its team) and goes
 * straight into the console — there is nothing to name or provision. A CREATE
 * invitation unlocks the rest of the wizard. Platform staff may skip it.
 */
function StepInvitation({
  state,
  setState,
  isStaff,
  signedIn,
  preview,
  setPreview,
  joined,
  onJoined,
  onSignIn,
}: {
  state: State
  setState: React.Dispatch<React.SetStateAction<State>>
  isStaff: boolean
  signedIn: boolean
  preview: InvitationPreview | null
  setPreview: (p: InvitationPreview | null) => void
  joined: JoinResult | null
  onJoined: (r: JoinResult) => void
  onSignIn: () => void
}) {
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [joining, setJoining] = useState(false)
  const token = tokenFrom(state.invitation)

  // Check the token whenever a whole one is there.
  useEffect(() => {
    if (!token || !signedIn) {
      setPreview(null)
      return
    }
    let live = true
    setChecking(true)
    setError(null)
    void inspectInvitation(token).then((r) => {
      if (!live) return
      setChecking(false)
      if (r.ok) setPreview(r.data)
      else {
        setPreview(null)
        setError(r.detail)
      }
    })
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, signedIn])

  async function join() {
    if (!token) return
    setJoining(true)
    setError(null)
    const r = await joinOrganization(token)
    setJoining(false)
    if (r.ok) onJoined(r.data)
    else setError(r.detail)
  }

  function openConsole() {
    try {
      localStorage.setItem('adhar.onboarding.completed', new Date().toISOString())
    } catch {
      /* private mode — non-fatal */
    }
    // A full load: the session cookie now points at the organisation.
    globalThis.location.assign('/')
  }

  if (joined) {
    return (
      <div className="max-w-2xl space-y-4">
        <div className="flex items-start gap-3 rounded-2xl border border-emerald-200 bg-emerald-50 p-5 text-emerald-900 dark:border-emerald-500/25 dark:bg-emerald-500/10 dark:text-emerald-100">
          <IconCheckCircle />
          <div className="min-w-0 text-[13px] leading-relaxed">
            <div className="text-[15px] font-semibold">
              {joined.joined ? `You joined ${joined.organization.name}` : `You are already in ${joined.organization.name}`}
            </div>
            <div className="mt-1">
              As {joined.organization.role === 'admin' ? 'an admin' : 'a member'}
              {joined.team ? <> of team <span className="font-semibold">{joined.team}</span></> : null}. Its
              namespaces, repositories and dashboards are open to you now.
            </div>
            {joined.gitea?.status === 'pending' ? (
              <div className="mt-2 text-[12px] opacity-80">
                Gitea: your account there is created for you within five minutes, and you are added to the organisation with it.
              </div>
            ) : null}
          </div>
        </div>
        <Button variant="primary" size="lg" block onClick={openConsole} trailing={<IconArrowRight />}>
          Open {joined.organization.name}
        </Button>
      </div>
    )
  }

  return (
    <div className="max-w-2xl space-y-5">
      {!signedIn ? (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-brand-200 bg-brand-50/60 px-4 py-3 text-[13px] text-brand-900 dark:border-brand-500/30 dark:bg-brand-500/10 dark:text-brand-100">
          <IconShieldMini />
          <span className="min-w-0 flex-1">Sign in first — an invitation is checked against your account.</span>
          <Button size="sm" variant="primary" onClick={onSignIn}>Sign in</Button>
        </div>
      ) : null}

      <label className="block">
        <span className="block text-xs font-semibold uppercase tracking-[0.06em] text-content-subtle">Invitation token</span>
        <input
          autoFocus
          value={state.invitation}
          onChange={(e) => setState((s) => ({ ...s, invitation: e.target.value }))}
          placeholder="adhinv_… or the invite link from your email"
          spellCheck={false}
          autoComplete="off"
          className={cn(
            'mt-1.5 w-full rounded-lg border bg-surface-raised px-3 py-2.5 font-mono text-[13px] text-content shadow-sm focus:outline-none focus-visible:ring-2',
            error ? 'border-rose-300 focus-visible:ring-rose-500/20' : 'border-edge-default focus-visible:border-brand-400 focus-visible:ring-brand-500/40',
          )}
        />
        <span className={cn('mt-1 block text-[11px]', error ? 'text-rose-600' : 'text-content-subtle')}>
          {error ?? (checking ? 'Checking…' : state.invitation && !token ? 'That does not look like a whole invitation token yet.' : 'Paste the token, or the whole link — either works.')}
        </span>
      </label>

      {preview ? (
        <div className="rounded-2xl border border-edge-default bg-surface-raised p-5 shadow-sm">
          <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-content-subtle">
            Invitation from {preview.invitedBy}
          </div>
          {preview.kind === 'create-org' ? (
            <>
              <div className="mt-1 text-[15px] font-semibold text-content">Create an organization</div>
              <p className="mt-1 text-[12px] text-content-muted">
                Continue to name it. You become its admin; we provision everything it needs.
              </p>
            </>
          ) : (
            <>
              <div className="mt-1 text-[15px] font-semibold text-content">
                Join {preview.orgName ?? preview.orgSlug} as {preview.role === 'admin' ? 'an admin' : 'a member'}
                {preview.team ? ` (team ${preview.team})` : ''}
              </div>
              <p className="mt-1 text-[12px] text-content-muted">
                Nothing to set up: you are added to the organisation and go straight in.
              </p>
              <div className="mt-4">
                <Button variant="primary" size="md" onClick={() => void join()} loading={joining} trailing={joining ? undefined : <IconArrowRight />}>
                  Join {preview.orgName ?? 'the organization'}
                </Button>
              </div>
            </>
          )}
          {preview.note ? <p className="mt-3 text-[12px] italic text-content-muted">“{preview.note}”</p> : null}
          <p className="mt-3 text-[11px] text-content-subtle">Valid until {new Date(preview.expiresAt).toLocaleString()}.</p>
        </div>
      ) : null}

      {isStaff && !preview ? (
        <div className="flex items-start gap-2.5 rounded-xl border border-dashed border-edge-default px-4 py-3 text-[12px] leading-relaxed text-content-muted">
          <IconInfo />
          <span>
            <span className="font-medium text-content">You are platform staff</span> — you can create an organization
            without an invitation. Continue to name it.
          </span>
        </div>
      ) : !preview ? (
        <div className="flex items-start gap-2.5 rounded-xl border border-dashed border-edge-default px-4 py-3 text-[12px] leading-relaxed text-content-muted">
          <IconInfo />
          <span>
            No invitation? Ask an admin of the organization you want to join to invite you (Settings → Invitations), or ask
            the platform team for an invitation to create a new organization.
          </span>
        </div>
      ) : null}
    </div>
  )
}

function StepReview({
  state,
  needsSignIn,
  onEdit,
  isStaff,
}: {
  state: State
  needsSignIn: boolean
  onEdit: (s: Step) => void
  isStaff: boolean
}) {
  const slug = slugPreview(state.orgName.trim())
  const parts: Array<[string, string]> = [
    ['Namespace & access', `Home namespace ${slug} with a quota; you are its admin, members can read it.`],
    ['Git & registry', `Gitea organisation ${slug} (you are an owner) and a private Harbor project ${slug}.`],
    ['Delivery credentials', 'Credentials that reach only your organisation: a Git bot, a registry robot, object storage and messaging.'],
    ['Default team', 'Team "Core Team" — you are in it; add people and more teams later.'],
    ['Default project', `Project ${slug} with dev, test and prod environments, an Argo CD project and Kargo promotion.`],
    ['Dashboards', 'A Grafana folder and team for your organisation.'],
  ]
  return (
    <div className="max-w-3xl space-y-5">
      <ReviewRow label="Organization" onEdit={() => onEdit(2)}>
        <div className="text-sm font-semibold text-content">{state.orgName.trim() || '—'}</div>
        <div className="mt-0.5 font-mono text-[11px] text-content-subtle">{slug}</div>
        {state.orgDescription.trim() ? <div className="mt-1 text-[12px] text-content-muted">{state.orgDescription.trim()}</div> : null}
      </ReviewRow>
      <ReviewRow label="Invitation" onEdit={() => onEdit(1)}>
        <div className="text-[12px] text-content-muted">
          {tokenFrom(state.invitation) ? 'Create-organization invitation — used when the organization is created.' : isStaff ? 'Not needed: you are platform staff.' : 'Missing.'}
        </div>
      </ReviewRow>
      <div className="rounded-xl border border-edge-default bg-surface-sunken/50 p-4">
        <h3 className="text-[13px] font-semibold text-content">What your organization gets</h3>
        <ul className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
          {parts.map(([title, body]) => (
            <li key={title} className="rounded-lg border border-edge-subtle bg-surface-raised px-3 py-2.5">
              <div className="text-[12px] font-semibold text-content">{title}</div>
              <div className="mt-0.5 text-[11px] leading-snug text-content-muted">{body}</div>
            </li>
          ))}
        </ul>
        <p className="mt-3 border-t border-edge-subtle pt-2.5 text-[11px] text-content-subtle">
          Provisioning runs on the platform and takes a few minutes. Each part is shown as the platform reports it — nothing is
          marked ready until it is. You can close the page; you will be notified{state.contactEmail.trim() ? <> and {state.contactEmail.trim()} emailed</> : null} when it finishes.
        </p>
      </div>
      {needsSignIn ? (
        <div className="flex items-start gap-2.5 rounded-xl border border-brand-200 bg-brand-50/60 px-3.5 py-3 text-[12px] leading-snug text-brand-900 dark:border-brand-500/30 dark:bg-brand-500/10 dark:text-brand-100">
          <span className="mt-px shrink-0">
            <IconShieldMini />
          </span>
          <span>
            <span className="font-semibold">One step first: sign in.</span> You'll come straight back here — everything you've entered is kept.
          </span>
        </div>
      ) : null}
    </div>
  )
}

/* ───── provisioning (the real work) ───── */

type RunState = ProvisionStepResult['status']

/**
 * Step 4 — create the organisation, then follow its provisioning job live.
 *
 * The page is a viewer: the job runs on the server and is persisted after
 * every change, so the steps here are what the platform reports. Retry is
 * always safe — creating your own organisation again answers with it, and a
 * provisioning run is idempotent.
 */
function StepProvision({
  state,
  watchOnly,
  navHome,
  onSignIn,
}: {
  state: State
  /** Opened from a notification: show the active organisation's latest job, create nothing. */
  watchOnly: boolean
  navHome: () => void
  onSignIn: () => void
}) {
  const [org, setOrg] = useState<CreatedOrg | null>(null)
  const [orgError, setOrgError] = useState<{ status: number; error?: string; detail: string } | null>(null)
  const [creating, setCreating] = useState(false)
  const [jobId, setJobId] = useState<string | null>(null)
  const [job, setJob] = useState<ProvisioningJob | null>(null)
  const started = useRef(false)

  async function create() {
    setCreating(true)
    setOrgError(null)
    const res = await createOrganization(state.orgName, {
      email: state.contactEmail,
      name: state.contactName,
      description: state.orgDescription,
      invitation: tokenFrom(state.invitation) ?? undefined,
    })
    setCreating(false)
    if (res.ok && res.org) {
      setOrg(res.org)
      if (res.job?.id) setJobId(res.job.id)
      return
    }
    setOrgError({ status: res.status, error: res.error, detail: res.detail ?? res.error ?? 'Organization creation failed.' })
  }

  useEffect(() => {
    if (started.current) return
    started.current = true
    if (watchOnly) {
      void latestProvisioningJob().then((j) => {
        if (j) {
          setJob(j)
          setJobId(j.id)
          setOrg({ id: j.orgId ?? '', name: j.orgName ?? '', slug: j.orgSlug ?? '' })
        } else setOrgError({ status: 404, detail: 'This organization has no provisioning to show.' })
      })
      return
    }
    void create()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Poll the job while it runs (3 s, then 5 s, then 10 s); stop when it finishes.
  useEffect(() => {
    if (!jobId) return
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const startedAt = Date.now()
    let missingSince: number | undefined
    const delay = () => {
      const t = Date.now() - startedAt
      return t < 30_000 ? 3_000 : t < 120_000 ? 5_000 : 10_000
    }
    const tick = async () => {
      if (globalThis.document?.hidden) {
        timer = setTimeout(() => void tick(), delay())
        return
      }
      const next = await getProvisioningJob(jobId)
      if (!alive) return
      if (!next) {
        missingSince ??= Date.now()
        if (Date.now() - missingSince >= 120_000) return
      } else {
        missingSince = undefined
        setJob(next)
        if (next.status !== 'running') return
      }
      timer = setTimeout(() => void tick(), delay())
    }
    void tick()
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
    }
  }, [jobId])

  async function retry() {
    setOrgError(null)
    if (!org) return void create()
    const r = await retryProvisioning(state.contactEmail || undefined)
    if (r.ok) {
      setJob(r.data.job)
      setJobId(null)
      setTimeout(() => setJobId(r.data.job.id), 0)
    } else setOrgError({ status: r.status, error: r.error, detail: r.detail })
  }

  const [abandonOpen, setAbandonOpen] = useState(false)
  const [confirmName, setConfirmName] = useState('')
  const [abandonMsg, setAbandonMsg] = useState<string | null>(null)
  async function abandon() {
    if (!org) return
    const r = await abandonOrganization(org.id, confirmName)
    if (r.ok) {
      setAbandonMsg(r.data.detail ?? 'The organization was given back. Its name stays reserved until a platform admin purges it; start again under another name.')
      setTimeout(() => globalThis.location.assign('/onboarding'), 6000)
    } else setAbandonMsg(r.detail)
  }

  function openConsole() {
    try {
      localStorage.setItem('adhar.onboarding.completed', new Date().toISOString())
    } catch {
      /* private mode — non-fatal */
    }
    globalThis.location.assign('/')
  }

  const steps: ProvisionStepResult[] = job?.steps ?? []
  const finished = job && job.status !== 'running'
  const doneCount = steps.filter((s) => s.status === 'done' || s.status === 'deferred' || s.status === 'skipped').length
  const pct = steps.length ? Math.round((doneCount / steps.length) * 100) : org ? 5 : 0
  const needsAuth = orgError?.status === 401
  const invitationProblem = orgError?.error?.startsWith('invitation') || orgError?.error === 'org_limit_reached'

  return (
    <div className="space-y-6">
      {/* The organisation itself. */}
      <div
        className={cn(
          'flex items-start gap-3 rounded-xl border p-4',
          orgError ? 'border-rose-200 bg-rose-50/60 dark:border-rose-500/25 dark:bg-rose-500/5' : 'border-edge-subtle bg-surface-raised',
        )}
      >
        <StatusGlyph status={orgError ? 'failed' : org ? 'done' : 'running'} />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold text-content">
            {org ? `${org.name || state.orgName.trim()} is created` : `Creating "${state.orgName.trim()}"`}
          </div>
          <div className={cn('mt-0.5 text-[12px]', orgError ? 'text-rose-700 dark:text-rose-300' : 'text-content-muted')}>
            {orgError
              ? orgError.detail
              : org
              ? 'You are its admin, and it is your active organization.'
              : 'Your identity groups first, then everything else on the platform.'}
          </div>
          {orgError ? (
            <div className="mt-3 flex flex-wrap gap-2">
              {needsAuth ? (
                <Button size="sm" variant="primary" onClick={onSignIn}>Sign in</Button>
              ) : invitationProblem ? (
                <Button size="sm" variant="secondary" onClick={() => globalThis.location.assign('/onboarding')}>Use another invitation</Button>
              ) : (
                <Button size="sm" variant="primary" onClick={() => void retry()} loading={creating}>Retry</Button>
              )}
            </div>
          ) : null}
        </div>
      </div>

      {org ? (
        <>
          <div>
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-content">
                {!job || job.status === 'running'
                  ? 'Provisioning on the platform…'
                  : job.status === 'succeeded'
                  ? 'Provisioning complete'
                  : job.status === 'partial'
                  ? 'Mostly there — some parts need attention or are still converging'
                  : 'Provisioning failed'}
              </span>
              <span className="text-content-subtle">{doneCount}/{steps.length || '…'} parts</span>
            </div>
            <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-surface-sunken">
              <div
                className={cn(
                  'h-full rounded-full transition-[width] duration-500 ease-smooth',
                  job?.status === 'failed' ? 'bg-rose-500' : job?.status === 'partial' ? 'bg-amber-500' : 'bg-brand-500',
                )}
                style={{ width: `${Math.max(pct, 4)}%` }}
              />
            </div>
          </div>

          <ol className="space-y-2">
            {steps.map((s) => (
              <li
                key={s.system}
                className={cn(
                  'flex items-start gap-3 rounded-xl border p-3 transition-colors',
                  s.status === 'failed'
                    ? 'border-rose-200 bg-rose-50/60 dark:border-rose-500/25 dark:bg-rose-500/5'
                    : s.status === 'waiting'
                    ? 'border-amber-200 bg-amber-50/40 dark:border-amber-500/25 dark:bg-amber-500/5'
                    : 'border-edge-subtle bg-surface-raised',
                )}
              >
                <StatusGlyph status={s.status} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-semibold text-content">{s.label}</span>
                    <RunBadge status={s.status} />
                  </div>
                  {s.detail ? (
                    <div className={cn('mt-1 break-words text-[11px] leading-snug', s.status === 'failed' ? 'text-rose-700 dark:text-rose-300' : 'text-content-muted')}>
                      {s.detail}
                    </div>
                  ) : null}
                </div>
              </li>
            ))}
          </ol>

          {finished ? (
            <div className="space-y-3 border-t border-edge-subtle pt-5">
              {job.status === 'succeeded' ? (
                <div className="flex items-start gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-[12px] leading-snug text-emerald-800 dark:border-emerald-500/25 dark:bg-emerald-500/10 dark:text-emerald-200">
                  <IconCheckCircle />
                  <span>
                    <span className="font-semibold">{org.name || state.orgName.trim()}</span> is ready. Invite your team from Settings → Invitations.
                    {job.emailStatus === 'sent' ? <> A confirmation was sent to <span className="font-semibold">{job.notifiedEmail}</span>.</> : null}
                  </span>
                </div>
              ) : (
                <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-[12px] leading-snug text-amber-900 dark:border-amber-500/25 dark:bg-amber-500/10 dark:text-amber-100">
                  <IconAlert />
                  <span>
                    {job.status === 'partial'
                      ? 'Your organization works, but some parts are still converging or need attention (see above). Parts still converging finish on their own; retrying is always safe.'
                      : 'Provisioning failed — see the reasons above. Retry, or give the organization back if it should not exist.'}
                  </span>
                </div>
              )}
              <div className="flex flex-col gap-2 sm:flex-row">
                <Button variant="primary" size="md" onClick={openConsole} trailing={<IconArrowRight />}>
                  Open console
                </Button>
                {job.status !== 'succeeded' ? (
                  <Button variant="secondary" size="md" onClick={() => void retry()}>
                    Retry provisioning
                  </Button>
                ) : null}
                {job.status === 'failed' ? (
                  <Button variant="ghost" size="md" onClick={() => setAbandonOpen((v) => !v)}>
                    Give it back…
                  </Button>
                ) : null}
              </div>
              {abandonOpen ? (
                <div className="space-y-2 rounded-lg border border-rose-200 p-3 text-[12px] dark:border-rose-500/25">
                  <p className="text-content-muted">
                    This takes you out of the organization and deletes its groups, team and project. Only possible while nobody else
                    is in it. Its name stays reserved until a platform admin purges what it left behind (Git organisation, registry,
                    storage), so you will start again under a different name. Type its name to confirm.
                  </p>
                  <input
                    value={confirmName}
                    onChange={(e) => setConfirmName(e.target.value)}
                    placeholder={org.name || state.orgName.trim()}
                    className="w-full rounded-lg border border-edge-default bg-surface-raised px-3 py-2 text-sm"
                  />
                  <Button size="sm" variant="danger" onClick={() => void abandon()} disabled={!confirmName}>
                    Give back the organization
                  </Button>
                  {abandonMsg ? <p className="text-content">{abandonMsg}</p> : null}
                </div>
              ) : null}
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-3 rounded-xl border border-edge-default bg-surface-raised px-4 py-3 text-[13px] text-content-muted">
              <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-brand-500" />
              <span className="min-w-0 flex-1">
                Running on the platform. <span className="font-medium text-content">You can close this page</span> — we'll post a notification
                {state.contactEmail ? <> and email <span className="font-medium text-content">{state.contactEmail}</span></> : null} when it finishes.
              </span>
              <Button size="sm" variant="secondary" onClick={navHome}>Go to the console</Button>
            </div>
          )}
        </>
      ) : null}
    </div>
  )
}

function StatusGlyph({ status }: { status: RunState }) {
  if (status === 'running' || status === 'waiting') {
    return (
      <span className={cn('mt-0.5', status === 'waiting' ? 'text-amber-500' : 'text-brand-600 dark:text-brand-400')}>
        <MiniSpinner />
      </span>
    )
  }
  if (status === 'done') {
    return (
      <span className="mt-0.5 flex h-5 w-5 items-center justify-center rounded-full bg-emerald-500 text-white">
        <IconCheck />
      </span>
    )
  }
  if (status === 'failed') {
    return (
      <span className="mt-0.5 flex h-5 w-5 items-center justify-center rounded-full bg-rose-500 text-white">
        <IconX />
      </span>
    )
  }
  if (status === 'deferred') {
    return (
      <span className="mt-0.5 flex h-5 w-5 items-center justify-center rounded-full bg-sky-400 text-white">
        <IconClock />
      </span>
    )
  }
  return <span className="mt-0.5 h-5 w-5 rounded-full border-2 border-dashed border-edge-strong" />
}

function RunBadge({ status }: { status: RunState }) {
  const map: Record<RunState, { kind: 'healthy' | 'progressing' | 'failed' | 'paused' | 'unknown'; label: string; hint: string }> = {
    pending: { kind: 'unknown', label: 'queued', hint: 'Starts as soon as the step before it finishes' },
    running: { kind: 'progressing', label: 'working', hint: 'In progress right now' },
    waiting: { kind: 'progressing', label: 'converging', hint: 'Accepted by the platform; waiting for it to report ready' },
    done: { kind: 'healthy', label: 'ready', hint: 'The platform reports it ready' },
    deferred: { kind: 'paused', label: 'later', hint: 'Finishes by itself later — the reason is shown under the step' },
    failed: { kind: 'failed', label: 'failed', hint: 'The reason is shown under the step' },
    skipped: { kind: 'unknown', label: 'skipped', hint: 'Not part of this platform' },
  }
  const { kind, label, hint } = map[status] ?? map.pending
  return (
    <span className="ml-auto" title={hint}>
      <StatusBadge kind={kind}>{label}</StatusBadge>
    </span>
  )
}

function ReviewRow({
  label,
  onEdit,
  children,
}: {
  label: string
  onEdit: () => void
  children: ReactNode
}) {
  return (
    <div className="rounded-xl border border-edge-subtle bg-surface-raised p-4">
      <div className="mb-2 flex items-center justify-between">
        <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-content-subtle">
          {label}
        </div>
        <button
          type="button"
          onClick={onEdit}
          className="text-[11px] font-medium text-brand-700 hover:text-brand-800 dark:text-brand-300"
        >
          Edit
        </button>
      </div>
      {children}
    </div>
  )
}

/* ───── helpers ───── */

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return '?'
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase()
}

function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] || name
}

/* ───── tiny icon set ───── */

function IconShieldMini() {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  )
}

/** Padlock for a capability that cannot be turned off. */
function AdharMark() {
  return (
    <span
      className="relative flex h-6 w-6 items-center justify-center rounded-md text-[11px] font-bold text-white"
      style={{
        backgroundImage: 'linear-gradient(135deg, var(--color-brand-500), var(--color-brand-800))',
      }}
    >
      A
    </span>
  )
}

function IconUserPlus({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0" aria-hidden>
      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <path d="M19 8v6M22 11h-6" />
    </svg>
  )
}

function IconArrowLeft() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M19 12H5" />
      <path d="m12 19-7-7 7-7" />
    </svg>
  )
}

function IconArrowRight() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M5 12h14" />
      <path d="m12 5 7 7-7 7" />
    </svg>
  )
}

function IconCheck() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M20 6 9 17l-5-5" />
    </svg>
  )
}

function IconX() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M18 6 6 18M6 6l12 12" />
    </svg>
  )
}

function IconClock() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </svg>
  )
}

function IconInfo() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="mt-px shrink-0" aria-hidden>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 16v-4M12 8h.01" />
    </svg>
  )
}

function IconAlert() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="mt-px shrink-0" aria-hidden>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 8v4M12 16h.01" />
    </svg>
  )
}

function IconCheckCircle() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="mt-px shrink-0" aria-hidden>
      <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
      <path d="m9 11 3 3L22 4" />
    </svg>
  )
}

function MiniSpinner() {
  return (
    <svg className="animate-spin" width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden>
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  )
}
