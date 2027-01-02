import { type ChangeEvent, type KeyboardEvent, type ReactNode, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Button,
  EmptyState,
  Input,
  PageActions,
  SearchInput,
  segmentClass,
  segmentedTrackClass,
  Select,
  Spinner,
  toPublicUrl,
  useClickOutside,
  useGiteaOrg,
  useGiteaOrgs,
  usePublicBaseDomain,
  useTeamProjects,
  useToolPublicUrl,
  useToast,
  DrawerWidenButton,
  useDrawerWidth,
  useOverlayDismiss,
} from '@adhar/shell-ui';
import { cn } from '@adhar/utils';
import { type argocd, kargo } from '@adhar/api-clients';
import { useAllArgoApps, useAnalysisRun } from '../data/project-environments.ts';
import { useFreight, usePromotions, useRollouts, useStages } from '../data/delivery.ts';
import { projectAppsInScope } from '../data/team-deliver.ts';
import {
  useAllWarehouses,
  useApplicationXRs,
  useCiRuns,
  useGiteaCommits,
  useGiteaPulls,
  useGiteaRepo,
  useGiteaRepos,
  type RepoListing,
  useImageArtifacts,
  useProjectXRs,
} from '../data/flow.ts';
import { flowLink, useFlowParams, useSetFlowParams } from '../data/flow-nav.ts';
import {
  BOARD_STATE_LABEL,
  boardCounts,
  boardCsv,
  boardEnvNames,
  type BoardRow,
  boardRow,
  type BoardState,
  CHANGE_STATE_LABEL,
  changeCounts,
  changesCsv,
  type ChangeState,
  changeState,
  filterBoard,
  filterChanges,
  railMove,
  resolveLookup,
} from '../data/flow-board.ts';
import { linkProps } from '../data/nav.ts';
import {
  appEnvironments,
  appFreight,
  type AppSummary,
  buildFlow,
  collectApps,
  type CommitTrace,
  type EnvView,
  findApp,
  type FlowApp,
  type FlowStage,
  fmtDuration,
  giteaOwners,
  imageRepoFor,
  type LeadTimeBreakdown,
  leadTimes,
  links,
  looksLikeSha,
  newestRunFirst,
  ok,
  type PackageRow,
  platformPackages,
  projectOwnersOf,
  readRun,
  relTime,
  repoCandidates,
  type RepoLink,
  repoOwnerOf,
  resolveRepo,
  runIsForApp,
  type RunView,
  sourceProblem,
  type Src,
  stopsAt,
  summarizeApp,
  teamApps,
  type Tone,
  toSrc,
  isConfigCommit,
  traceCommit,
  type TraceStep,
} from '../data/value-stream.ts';

/**
 * Delivery Flow — the value stream of the applications TEAMS build.
 *
 * One application at a time, left to right:
 *
 *   Code → Pull request → Build → Scan & sign → Image → Freight → dev → test → prod
 *
 * The app list comes from the control plane (Application XRs), the Argo CD
 * apps it composes per environment (`adhar.io/application`), and — as a
 * fallback — the org's non-platform repositories. Platform packages are
 * excluded (they are installed from the release channel, not built per
 * commit) and can be listed separately in a GitOps-only flow.
 *
 * Around that one-app view: an **all applications** board (where every app
 * is and what is holding it, filterable, exportable), the app's recent
 * **changes** as a table (how far each commit got), and a lookup that follows
 * a commit from a SHA, an image tag or digest, or a pull request number.
 *
 * Every stage is read from the tool that owns it; when a source is forbidden
 * or unreachable, that stage says so. When the change stops somewhere — no
 * environments, a missing warehouse, a paused scan gate — the stage says why
 * instead of the page going blank.
 */

/* ─────────── tones ─────────── */

const TONE_TEXT: Record<Tone, string> = {
  done: 'text-emerald-700 dark:text-emerald-300',
  running: 'text-indigo-700 dark:text-indigo-300',
  failed: 'text-rose-700 dark:text-rose-300',
  blocked: 'text-amber-700 dark:text-amber-300',
  waiting: 'text-sky-700 dark:text-sky-300',
  none: 'text-content-subtle',
  unavailable: 'text-content-subtle',
  loading: 'text-content-subtle',
};
const TONE_BORDER: Record<Tone, string> = {
  done: 'border-edge-default',
  running: 'border-edge-default',
  failed: 'border-edge-default',
  blocked: 'border-edge-default',
  waiting: 'border-edge-default',
  none: 'border-edge-default',
  unavailable: 'border-dashed border-edge-strong',
  loading: 'border-edge-default',
};
const TONE_WORD: Record<Tone, string> = {
  done: 'Done',
  running: 'In progress',
  failed: 'Failed',
  blocked: 'Blocked',
  waiting: 'Waiting',
  none: 'Nothing yet',
  unavailable: 'Unavailable',
  loading: 'Loading',
};

function ToneIcon({ tone, size = 14 }: { tone: Tone; size?: number }) {
  const p = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2.4,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
  };
  const cls = cn('shrink-0', TONE_TEXT[tone]);
  switch (tone) {
    case 'done':
      return (
        <svg {...p} className={cls}>
          <circle cx='12' cy='12' r='9' />
          <path d='m8 12 3 3 5-6' />
        </svg>
      );
    case 'running':
      return (
        <svg {...p} className={cn(cls, 'animate-spin [animation-duration:2.4s]')}>
          <path d='M21 12a9 9 0 1 1-6.2-8.6' />
        </svg>
      );
    case 'failed':
      return (
        <svg {...p} className={cls}>
          <circle cx='12' cy='12' r='9' />
          <path d='m15 9-6 6M9 9l6 6' />
        </svg>
      );
    case 'blocked':
      return (
        <svg {...p} className={cls}>
          <rect x='5' y='11' width='14' height='9' rx='2' />
          <path d='M8 11V8a4 4 0 0 1 8 0v3' />
        </svg>
      );
    case 'waiting':
      return (
        <svg {...p} className={cls}>
          <circle cx='12' cy='12' r='9' />
          <path d='M12 7v5l3 2' />
        </svg>
      );
    case 'unavailable':
      return (
        <svg {...p} className={cls}>
          <path d='M2 2l20 20M8.5 16.5a5 5 0 0 1 7 0M5 12.9a10 10 0 0 1 5.2-2.8M19 12.9a10 10 0 0 0-2.3-1.7M12 20h.01' />
        </svg>
      );
    case 'loading':
      return <Spinner size={size - 2} />;
    default:
      return (
        <svg {...p} className={cls}>
          <circle cx='12' cy='12' r='9' strokeDasharray='3 3' />
        </svg>
      );
  }
}

const STAGE_ICON: Record<string, ReactNode> = {
  code: <path d='m16 18 6-6-6-6M8 6l-6 6 6 6' />,
  pr: (
    <>
      <circle cx='6' cy='6' r='3' />
      <circle cx='6' cy='18' r='3' />
      <path d='M6 9v6' />
      <circle cx='18' cy='18' r='3' />
      <path d='M18 15V9a3 3 0 0 0-3-3h-4' />
    </>
  ),
  build: (
    <path d='M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.1 2.1-2.4-.6-.6-2.4z' />
  ),
  scan: <path d='M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6l-8-3zM9 12l2 2 4-4' />,
  image: (
    <>
      <path d='M21 8 12 3 3 8v8l9 5 9-5V8z' />
      <path d='m3 8 9 5 9-5M12 13v8' />
    </>
  ),
  freight: (
    <>
      <rect x='3' y='7' width='18' height='13' rx='2' />
      <path d='M8 7V4h8v3' />
    </>
  ),
  env: (
    <>
      <rect x='3' y='4' width='18' height='12' rx='2' />
      <path d='M8 20h8M12 16v4' />
    </>
  ),
};

function StageIcon({ id }: { id: string }) {
  const key = id.startsWith('env:') ? 'env' : id;
  return (
    <svg
      width='13'
      height='13'
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='2'
      strokeLinecap='round'
      strokeLinejoin='round'
      aria-hidden
    >
      {STAGE_ICON[key] ?? STAGE_ICON.env}
    </svg>
  );
}

const ENV_TITLE: Record<string, string> = {
  dev: 'Development',
  development: 'Development',
  test: 'Test',
  qa: 'QA',
  uat: 'UAT',
  staging: 'Staging',
  stage: 'Staging',
  prod: 'Production',
  production: 'Production',
};
const envTitle = (n: string) => ENV_TITLE[n.toLowerCase()] ?? n;

const HEALTH_DOT: Record<AppSummary['health'], string> = {
  healthy: 'bg-emerald-500',
  progressing: 'bg-indigo-500',
  degraded: 'bg-rose-500',
  unknown: 'bg-slate-300 dark:bg-slate-600',
};
const HEALTH_WORD: Record<AppSummary['health'], string> = {
  healthy: 'Healthy',
  progressing: 'Progressing',
  degraded: 'Degraded',
  unknown: 'No health yet',
};

/* ─────────── root ─────────── */

const NO_REPOS: RepoListing['repos'] = [];

export function DeliveryFlow() {
  const params = useFlowParams();
  const setParams = useSetFlowParams();
  const toast = useToast();
  const team = useTeamProjects();

  const xrs = useApplicationXRs();
  const projects = useProjectXRs();
  const argo = useAllArgoApps();
  const org = useGiteaOrg();
  // A project keeps its repositories in its own Gitea organisation; list every one an app may live in.
  const projectOwners = useMemo(() => projectOwnersOf(projects.data ?? []), [projects.data]);
  const owners = useMemo(
    () => giteaOwners({ defaultOwner: org, projectOwners, xrs: xrs.data }),
    [org, projectOwners, xrs.data],
  );
  // Wait for the sources that name the organisations, so the list is read once and whole.
  const ownersKnown = !projects.isLoading && !xrs.isLoading;
  const repos = useGiteaRepos(owners, ownersKnown);
  const repoList = repos.data?.repos ?? NO_REPOS;
  const reposSettled = ownersKnown && !repos.isLoading && !repos.isPlaceholderData;
  const runsQ = useCiRuns();
  const stages = useStages();
  const freight = useFreight();
  const promotions = usePromotions();
  const warehouses = useAllWarehouses();
  const rollouts = useRollouts();

  const allApps = useMemo(
    () =>
      collectApps({
        xrs: xrs.data ?? [],
        argoApps: argo.data ?? [],
        repos: repoList,
        projects: (projects.data ?? []).map((p) => p.metadata.name),
        projectOwners,
        defaultOwner: org,
      }),
    [xrs.data, argo.data, repoList, projects.data, projectOwners, org],
  );
  // Keyed on content: useTeamProjects returns a fresh set every render.
  const names = [...team.projectNames].map((v) => v.toLowerCase()).sort().join(',');
  const slugs = useMemo(() => new Set(names ? names.split(',') : []), [names]);
  // With no team, the organisation's: the Application XR list holds every organisation's.
  const orgNames = team.orgProjectNames ? [...team.orgProjectNames].sort().join(',') : null;
  const apps = useMemo(
    () =>
      team.filtering
        ? teamApps(allApps, { filtering: true, slugs })
        : projectAppsInScope(allApps, { filtering: false, projectNames: slugs, orgProjectNames: orgNames === null ? null : new Set(orgNames ? orgNames.split(',') : []), org: team.org }),
    [allApps, team.filtering, slugs, orgNames, team.org],
  );

  const runPairs = useMemo(() => (runsQ.data ?? []).map((raw) => ({ raw, view: readRun(raw) })), [
    runsQ.data,
  ]);
  const ctx = useMemo(() => {
    const projectList = projects.data ?? [];
    const out = new Map<
      string,
      { envs: EnvView[]; runs: RunView[]; freight: kargo.Freight[]; summary: AppSummary }
    >();
    for (const app of apps) {
      const envs = appEnvironments({
        app,
        project: projectList.find((p) => p.metadata.name === app.project) ?? null,
        stages: stages.data ?? [],
        freight: freight.data ?? [],
        promotions: promotions.data ?? [],
        argoApps: argo.data ?? [],
        rollouts: rollouts.data ?? [],
      });
      const names = [app.name, app.repo].filter((v): v is string => Boolean(v));
      const runs = runPairs.filter((p) => runIsForApp(p.raw, names)).map((p) => p.view).sort(
        newestRunFirst,
      );
      const extraWh = envs.map((
        e,
      ) => (e.cell?.stage?.shape === 'per-app' ? e.cell.stage.stage.warehouse : undefined)).filter((
        v,
      ): v is string => Boolean(v));
      const fr = appFreight(freight.data ?? [], app, extraWh);
      const hasRepo = Boolean(resolveRepo(app, repoList));
      out.set(app.key, {
        envs,
        runs,
        freight: fr,
        summary: summarizeApp(app, { envs, runs, freight: fr, hasRepo }),
      });
    }
    return out;
  }, [
    apps,
    projects.data,
    stages.data,
    freight.data,
    promotions.data,
    argo.data,
    rollouts.data,
    runPairs,
    repoList,
  ]);

  const app = findApp(apps, params.app) ?? apps[0];
  const platform = useMemo(() => platformPackages(argo.data ?? []), [argo.data]);
  const showPlatform = params.platform === '1';
  const showAll = params.view === 'all';
  const board = useMemo(() => apps.map((a) => {
    const c = ctx.get(a.key);
    return boardRow(a, c ?? { envs: [], runs: [], freight: [], summary: summarizeApp(a, { envs: [], runs: [], freight: [], hasRepo: false }) });
  }), [apps, ctx]);

  const repoNames = useMemo(() => {
    const out = new Map<string, string>();
    for (const a of apps) {
      const r = resolveRepo(a, repoList);
      if (r) out.set(a.key, r.full_name || r.name);
    }
    return out;
  }, [apps, repoList]);

  const listLoading = team.loading || ((xrs.isLoading || argo.isLoading || (ownersKnown && repos.isLoading)) && !allApps.length);
  const unread = repos.data?.unread ?? [];
  const sourceErrors = [
    xrs.isError && !xrs.data ? sourceProblem('Application resources', toSrc(xrs)) : undefined,
    argo.isError && !argo.data ? sourceProblem('Argo CD', toSrc(argo)) : undefined,
    repos.isError && !repos.data ? sourceProblem('Gitea', toSrc(repos)) : undefined,
  ];
  const listErrors = [
    ...sourceErrors,
    unread.length
      ? `Gitea would not list the repositories of ${unread.map((u) => u.owner).join(', ')}${
        unread.every((u) => u.status === 401 || u.status === 403) ? ' — you are not allowed to read them' : ''
      }. Applications built there may show no repository.`
      : undefined,
  ].filter((v): v is string => Boolean(v));
  // Every source failed and none has cached data: that is "couldn't read", not
  // "no applications yet" — say so and offer a retry instead of an empty state.
  const listFailed = sourceErrors.every(Boolean) && !allApps.length;
  const retryList = () => {
    void xrs.refetch();
    void argo.refetch();
    void repos.refetch();
  };

  const copyLink = () => {
    const url = showAll
      ? flowLink({ view: 'all', state: params.state, q: params.q, platform: params.platform })
      : flowLink({ app: app?.key, commit: params.commit, changes: params.changes, platform: params.platform });
    const done = () => toast.success('Link copied', { description: url });
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(url).then(done, () => toast.error('Could not copy the link'));
    } else toast.info('Copy this link', { description: url });
  };

  return (
    <div className='min-w-0 space-y-5'>
      <div className='flex flex-wrap items-center justify-between gap-x-4 gap-y-2'>
        <div className='flex min-w-0 flex-wrap items-center gap-2'>
          {apps.length > 1
            ? (
              <div role='tablist' aria-label='Scope' className={segmentedTrackClass}>
                <button type='button' role='tab' aria-selected={!showAll} onClick={() => setParams({ view: undefined, state: undefined, q: undefined }, { push: true })} className={segmentClass(!showAll)}>
                  <ViewIcon kind='one' /> One application
                </button>
                <button type='button' role='tab' aria-selected={showAll} onClick={() => setParams({ view: 'all', stage: undefined }, { push: true })} className={segmentClass(showAll)}>
                  <ViewIcon kind='all' /> All applications
                  <span className='tabular-nums text-content-subtle'>{apps.length}</span>
                </button>
              </div>
            )
            : null}
          {app && !showAll
            ? (
              <AppPicker
                apps={apps}
                selected={app}
                summaries={ctx}
                onPick={(a) => setParams({ app: a.key, commit: undefined, stage: undefined })}
              />
            )
            : null}
        </div>
        <div className='flex shrink-0 items-center gap-2'>
          <PlatformToggle
            on={showPlatform}
            count={platform.length}
            onChange={(v) => setParams({ platform: v ? '1' : undefined })}
          />
        </div>
      </div>
      <PageActions>
        <Button variant='secondary' onClick={copyLink} disabled={!app && !showPlatform}>Copy link</Button>
      </PageActions>

      {listErrors.length
        ? (
          <div
            role='status'
            className='rounded-lg bg-amber-50 px-3 py-2 text-[12px] text-amber-900 [overflow-wrap:anywhere] dark:bg-amber-500/10 dark:text-amber-200'
          >
            <div className='flex items-center justify-between gap-3'>
              <div className='font-medium'>The application list may be incomplete</div>
              <Button size='xs' variant='ghost' onClick={retryList}>Retry</Button>
            </div>
            <ul className={cn('mt-1 space-y-0.5', listErrors.length > 1 && 'list-disc pl-4')}>
              {listErrors.map((e) => <li key={e}>{e}</li>)}
            </ul>
          </div>
        )
        : null}

      {listLoading
        ? (
          <div className='flex items-center gap-2 py-8 text-sm text-content-muted'>
            <Spinner size={14} /> Reading applications…
          </div>
        )
        : showAll && apps.length
        ? (
          <AllApps
            rows={board}
            repos={repoNames}
            reposSettled={reposSettled && !repos.isError}
            state={params.state}
            q={params.q ?? ''}
            setParams={setParams}
            onOpen={(key) => setParams({ app: key, view: undefined, state: undefined, q: undefined, commit: undefined, stage: undefined }, { push: true })}
          />
        )
        : app
        ? (
          <AppFlow
            key={app.key}
            app={app}
            c={ctx.get(app.key) ??
              {
                envs: [],
                runs: [],
                freight: [],
                summary: summarizeApp(app, { envs: [], runs: [], freight: [], hasRepo: false }),
              }}
            repos={toSrc(repos)}
            reposSettled={reposSettled}
            runsSrc={toSrc(runsQ)}
            freightSrc={toSrc(freight)}
            warehouses={toSrc(warehouses)}
            projects={toSrc(projects)}
            stagesSrc={toSrc(stages)}
            argoSrc={toSrc(argo)}
            commitParam={params.commit}
            stageParam={params.stage}
            changesParam={params.changes}
            setParams={setParams}
          />
        )
        : listFailed
        ? (
          <EmptyState
            tone='error'
            title="Couldn't read the application list"
            description='None of the sources an application is discovered from (Application resources, Argo CD, Gitea) could be read — details above.'
            action={<Button size='sm' onClick={retryList}>Retry</Button>}
          />
        )
        : (
          <EmptyState
            title={team.filtering ? `The ${team.team} team has no applications yet` : 'No team applications yet'}
            description={`The delivery flow follows the applications your teams build, from commit to production. An application appears here once it exists as an Application resource (create one from a template in the catalog), is deployed by Argo CD with the adhar.io/application label, or has its own repository in ${owners.length > 1 ? 'one of the Gitea organisations read here' : `the ${org} Gitea organisation`}.${
              platform.length
                ? ` The ${platform.length} platform packages are excluded — use “Show platform packages” to see their GitOps status.`
                : ''
            }`}
          />
        )}

      {showPlatform ? <PlatformPackages rows={platform} argo={argo.data ?? []} /> : null}
    </div>
  );
}

/* ─────────── app picker ─────────── */

function AppPicker({ apps, selected, summaries, onPick }: {
  apps: FlowApp[];
  selected: FlowApp;
  summaries: Map<string, { summary: AppSummary }>;
  onPick(a: FlowApp): void;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const ref = useRef<HTMLDivElement>(null);
  useClickOutside(ref, () => setOpen(false), open, { escape: true });
  const sel = summaries.get(selected.key)?.summary;
  const shown = apps.filter((a) =>
    !q || `${a.project}/${a.name} ${a.displayName ?? ''}`.toLowerCase().includes(q.toLowerCase())
  );
  return (
    <div ref={ref} className='relative'>
      <button
        type='button'
        aria-haspopup='listbox'
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className='flex h-9 max-w-full items-center gap-2 rounded-lg border border-edge-default bg-surface-raised px-3 text-left text-sm hover:border-edge-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40'
      >
        <span
          className={cn('h-2 w-2 shrink-0 rounded-full', HEALTH_DOT[sel?.health ?? 'unknown'])}
          aria-hidden
        />
        <span className='min-w-0 truncate font-semibold text-content'>
          {selected.displayName ?? selected.name}
        </span>
        <span className='hidden truncate text-[12px] text-content-subtle sm:inline'>
          {selected.project || 'no project'}
        </span>
        {sel
          ? (
            <span className='hidden shrink-0 rounded bg-surface-sunken px-1.5 py-0.5 text-[10.5px] font-medium text-content-muted sm:inline'>
              {sel.furthestLabel}
            </span>
          )
          : null}
        <svg
          width='12'
          height='12'
          viewBox='0 0 24 24'
          fill='none'
          stroke='currentColor'
          strokeWidth='2.4'
          className='shrink-0 text-content-subtle'
          aria-hidden
        >
          <path d='m6 9 6 6 6-6' />
        </svg>
      </button>
      {open
        ? (
          <div className='absolute left-0 z-40 mt-1 w-[min(92vw,26rem)] overflow-hidden rounded-xl border border-edge-default bg-surface-raised shadow-lg'>
            {apps.length > 6
              ? (
                <div className='border-b border-edge-subtle p-2'>
                  <Input
                    autoFocus
                    placeholder='Filter applications'
                    value={q}
                    onChange={(e: ChangeEvent<HTMLInputElement>) => setQ(e.currentTarget.value)}
                    className='h-8 text-xs'
                  />
                </div>
              )
              : null}
            <ul
              role='listbox'
              aria-label='Applications'
              className='max-h-[min(60vh,24rem)] overflow-y-auto py-1'
            >
              {shown.map((a) => {
                const s = summaries.get(a.key)?.summary;
                return (
                  <li key={a.key}>
                    <button
                      type='button'
                      role='option'
                      aria-selected={a.key === selected.key}
                      onClick={() => {
                        onPick(a);
                        setOpen(false);
                      }}
                      className={cn(
                        'flex w-full items-center gap-2.5 px-3 py-2 text-left hover:bg-surface-sunken/70 pointer-coarse:py-3',
                        a.key === selected.key && 'bg-surface-sunken/60',
                      )}
                    >
                      <span
                        className={cn(
                          'h-2 w-2 shrink-0 rounded-full',
                          HEALTH_DOT[s?.health ?? 'unknown'],
                        )}
                        title={HEALTH_WORD[s?.health ?? 'unknown']}
                        aria-hidden
                      />
                      <span className='min-w-0 flex-1'>
                        <span className='block truncate text-[13px] font-medium text-content'>
                          {a.displayName ?? a.name}
                        </span>
                        <span className='block truncate text-[11px] text-content-subtle'>
                          {a.project || 'no project'} · {HEALTH_WORD[s?.health ?? 'unknown']}
                        </span>
                      </span>
                      <span className='shrink-0 rounded bg-surface-sunken px-1.5 py-0.5 text-[10.5px] font-medium text-content-muted'>
                        {s?.furthestLabel ?? '—'}
                      </span>
                    </button>
                  </li>
                );
              })}
              {!shown.length
                ? (
                  <li className='px-3 py-3 text-[12px] text-content-subtle'>
                    No application matches “{q}”.
                  </li>
                )
                : null}
            </ul>
          </div>
        )
        : null}
    </div>
  );
}

function PlatformToggle(
  { on, count, onChange }: { on: boolean; count: number; onChange(v: boolean): void },
) {
  return (
    <button
      type='button'
      role='switch'
      aria-checked={on}
      onClick={() => onChange(!on)}
      className='flex h-8 items-center gap-2 rounded-lg px-2 text-[12px] text-content-muted hover:text-content focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40'
    >
      <span
        className={cn(
          'relative h-4 w-7 rounded-full transition-colors',
          on ? 'bg-brand-600' : 'bg-slate-300 dark:bg-slate-600',
        )}
        aria-hidden
      >
        <span
          className={cn(
            'absolute top-0.5 h-3 w-3 rounded-full bg-white shadow transition-[left]',
            on ? 'left-3.5' : 'left-0.5',
          )}
        />
      </span>
      <span>
        Show platform packages{count
          ? <span className='text-content-subtle'> ({count})</span>
          : null}
      </span>
    </button>
  );
}

/* ─────────── one app's flow ─────────── */

interface AppFlowProps {
  app: FlowApp;
  c: { envs: EnvView[]; runs: RunView[]; freight: kargo.Freight[]; summary: AppSummary };
  repos: Src<RepoListing>;
  /** False while the organisations to read are still being worked out, or a wider list is on its way. */
  reposSettled: boolean;
  runsSrc: Src<unknown>;
  freightSrc: Src<unknown>;
  warehouses: Src<kargo.Warehouse[]>;
  projects: Src<Array<{ metadata: { name: string } }>>;
  stagesSrc: Src<kargo.Stage[]>;
  argoSrc: Src<argocd.Application[]>;
  commitParam?: string;
  stageParam?: string;
  changesParam?: string;
  setParams: ReturnType<typeof useSetFlowParams>;
}

function AppFlow(p: AppFlowProps) {
  const { app, c } = p;
  const org = useGiteaOrg().toLowerCase();
  const giteaUrl = useToolPublicUrl('gitea');
  const baseDomain = usePublicBaseDomain();
  const listed = p.repos.status === 'ok' ? resolveRepo(app, p.repos.data?.repos ?? []) : undefined;
  // The source names `owner/name` outright and no list holds it (a user's repository, an
  // organisation that would not list): ask Gitea for exactly that one.
  const askDirect = !listed && Boolean(app.repoOwner && app.repo) && (p.reposSettled || p.repos.status !== 'loading');
  const directQ = useGiteaRepo(app.repoOwner, app.repo, askDirect);
  const repo = listed ?? directQ.data ?? undefined;
  const owner = repo ? repoOwnerOf(repo) || org : undefined;
  const { orgs: developOrgs } = useGiteaOrgs();
  // Develop lists the tenancy organisation and those of the caller's projects, and opens a
  // repository of the latter by its address (`owner/name`). One anywhere else opens in Gitea itself.
  const repoLink: RepoLink | undefined = !repo || !owner
    ? undefined
    : owner === org
    ? repo.name
    : developOrgs.includes(owner.toLowerCase())
    ? `${owner}/${repo.name}`
    : { name: repo.name, external: toPublicUrl(repo.html_url, { toolUrl: giteaUrl, tool: 'gitea', baseDomain }) };
  const commitsQ = useGiteaCommits(owner, repo?.name, repo?.default_branch);
  const pullsQ = useGiteaPulls(owner, repo?.name);
  const warehouse = p.warehouses.status === 'ok'
    ? (p.warehouses.data ?? []).find((w) => w.project === app.project && w.name === app.name) ??
      null
    : undefined;
  const imageRepo = imageRepoFor({
    warehouse,
    runs: c.runs,
    freight: c.freight,
    argoApps: app.argoApps,
  });
  const artifactsQ = useImageArtifacts(imageRepo);

  const repoSrc: Src<NonNullable<typeof repo> | null> = repo
    ? ok(repo)
    : askDirect && directQ.isLoading
    ? { status: 'loading' }
    : askDirect && directQ.isError
    ? toSrc(directQ)
    : askDirect && directQ.data === null
    ? ok(null)
    : p.repos.status !== 'ok'
    ? { status: p.repos.status, message: p.repos.message }
    : p.reposSettled
    ? ok(null)
    : { status: 'loading' };
  const unreadOwners = (p.repos.data?.unread ?? []).map((u) => u.owner);
  const commitsSrc = repo ? toSrc(commitsQ) : ok([]);
  const pullsSrc = repo ? toSrc(pullsQ) : ok([]);
  const artifactsSrc = imageRepo ? toSrc(artifactsQ) : ok([]);
  const project = p.projects.status === 'ok'
    ? (p.projects.data ?? []).find((x) => x.metadata.name === app.project) ?? null
    : undefined;
  const projectSrc: Src<kargo.ProjectLike | null> = p.projects.status === 'ok'
    ? ok((project ?? null) as kargo.ProjectLike | null)
    : { status: p.projects.status, message: p.projects.message };

  const stages = buildFlow({
    app,
    repo: repoSrc,
    repoLink,
    unreadOwners,
    commits: commitsSrc,
    pulls: pullsSrc,
    runs: p.runsSrc.status === 'ok'
      ? ok(c.runs)
      : { status: p.runsSrc.status, message: p.runsSrc.message },
    imageRepo,
    artifacts: artifactsSrc,
    warehouse: p.warehouses.status === 'ok'
      ? ok(warehouse ?? null)
      : { status: p.warehouses.status, message: p.warehouses.message },
    freight: p.freightSrc.status === 'ok'
      ? ok(c.freight)
      : { status: p.freightSrc.status, message: p.freightSrc.message },
    project: projectSrc,
    stages: p.stagesSrc,
    argo: p.argoSrc,
    envs: c.envs,
  });

  const commits = commitsQ.data ?? [];
  const traceInput = {
    app,
    repo: repoLink,
    commits,
    pulls: pullsQ.data ?? [],
    runs: c.runs,
    artifacts: artifactsQ.data ?? [],
    freight: c.freight,
    envs: c.envs,
  };
  const recent = useMemo(
    () => commits.slice(0, 15).map((cm) => traceCommit(cm.sha, traceInput)),
    [commits, pullsQ.data, c.runs, artifactsQ.data, c.freight, c.envs],
  );
  const envNames = c.envs.map((e) => e.name);
  const lead = useMemo(() => leadTimes(recent, envNames), [recent, envNames.join(',')]);

  const followSha = p.commitParam && looksLikeSha(p.commitParam) ? p.commitParam : commits[0]?.sha;
  const followed = followSha ? traceCommit(followSha, traceInput) : undefined;
  const stop = stopsAt(stages);
  const open = stages.find((s) => s.id === p.stageParam);
  const setOpen = (id?: string) => p.setParams({ stage: id }, { push: Boolean(id) });

  const buildPath = stages.filter((s) => s.group !== 'env');
  const envStages = stages.filter((s) => s.group === 'env');

  return (
    <div className='min-w-0 space-y-6'>
      <Headline
        app={app}
        latest={recent[0]}
        stop={stop}
        repo={repo ? (repo.full_name || `${owner}/${repo.name}`) : undefined}
        repoHref={repoLink ? links.repo(repoLink) : undefined}
        repoState={repoSrc.status === 'loading' ? 'loading' : repoSrc.status === 'ok' ? 'ok' : 'unavailable'}
        branch={repo?.default_branch}
        envs={c.envs.length}
        health={c.summary.health}
        onOpen={setOpen}
      />

      <section aria-label='Build path' className='space-y-2'>
        <RailTitle>Build path</RailTitle>
        <Rail stages={buildPath} active={p.stageParam} onOpen={setOpen} minW='w-48 md:w-auto md:min-w-[156px]' />
      </section>
      <section aria-label='Environments' className='space-y-2'>
        <RailTitle>
          Environments
          {app.project
            ? (
              <span className='ml-1.5 font-normal normal-case tracking-normal text-content-subtle'>
                · project {app.project}
              </span>
            )
            : null}
        </RailTitle>
        <Rail stages={envStages} active={p.stageParam} onOpen={setOpen} minW='w-60 md:w-auto md:min-w-[200px]' env />
      </section>

      <Changes
        app={app}
        traces={recent}
        envs={envNames}
        lead={lead}
        loading={Boolean(repo) && commitsQ.isLoading}
        selected={followed?.sha}
        state={p.changesParam}
        onState={(v) => p.setParams({ changes: v })}
        onPick={(sha) => {
          p.setParams({ commit: sha });
          document.getElementById('flow-follow')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }}
      />

      <FollowCommit
        commits={commits}
        loading={Boolean(repo) && commitsQ.isLoading}
        repo={repo?.name}
        finding={repoSrc.status === 'loading'}
        lookedFor={repoCandidates(app)}
        onWhy={() => setOpen('code')}
        trace={followed}
        selected={followSha}
        onPick={(sha) => p.setParams({ commit: sha })}
        lookup={(raw) => resolveLookup(raw, { commits, pulls: pullsQ.data ?? [], runs: c.runs, artifacts: artifactsQ.data ?? [] })}
      />

      {recent.length ? <LeadTime lead={lead} envs={envNames} changes={recent.length} /> : null}

      {open
        ? (
          <StageDrawer
            stage={open}
            envs={c.envs}
            app={app}
            onClose={() => setOpen(undefined)}
            prev={stages[stages.indexOf(open) - 1]}
            next={stages[stages.indexOf(open) + 1]}
            onGo={(id) => p.setParams({ stage: id })}
          />
        )
        : null}
    </div>
  );
}

function RailTitle({ children }: { children: ReactNode }) {
  return (
    <h3 className='text-[11px] font-semibold uppercase tracking-wider text-content-subtle'>
      {children}
    </h3>
  );
}

function Chip({ children, title, tone = 'plain' }: { children: ReactNode; title?: string; tone?: 'plain' | 'warn' }) {
  return (
    <span
      title={title}
      className={cn(
        'inline-flex h-6 max-w-full items-center gap-1.5 rounded-md px-2 text-[11.5px]',
        tone === 'warn'
          ? 'bg-amber-50 text-amber-800 dark:bg-amber-500/10 dark:text-amber-200'
          : 'bg-surface-sunken text-content-muted',
      )}
    >
      {children}
    </span>
  );
}

function RepoGlyph() {
  return (
    <svg width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='currentColor' strokeWidth='2' strokeLinecap='round' strokeLinejoin='round' className='shrink-0' aria-hidden>
      <circle cx='6' cy='6' r='2.5' />
      <circle cx='6' cy='18' r='2.5' />
      <circle cx='18' cy='8' r='2.5' />
      <path d='M6 8.5v7M18 10.5c0 3-3 4-6 4.5s-6 1-6 1' />
    </svg>
  );
}

function Headline({ app, latest, stop, repo, repoHref, repoState, branch, envs, health, onOpen }: {
  app: FlowApp;
  latest?: CommitTrace;
  stop?: FlowStage;
  repo?: string;
  repoHref?: string;
  repoState: 'ok' | 'loading' | 'unavailable';
  branch?: string;
  envs: number;
  health: AppSummary['health'];
  onOpen(id: string): void;
}) {
  const tone: Tone = !stop ? 'done' : stop.tone;
  return (
    <div className='rounded-xl bg-surface-raised p-4'>
      <div className='flex items-start gap-2.5'>
        <span className='mt-0.5'>
          <ToneIcon tone={latest ? toneOfHeadline(latest) : tone} size={18} />
        </span>
        <div className='min-w-0 flex-1'>
          <p className='text-[15px] font-semibold leading-snug tracking-tight text-content'>
            {latest
              ? (
                <>
                  <code className='mr-1.5 rounded bg-surface-sunken px-1.5 py-0.5 font-mono text-[12px]'>
                    {latest.short}
                  </code>
                  {latest.headline}
                </>
              )
              : stop
              ? (
                `Stops at ${
                  stop.title === stop.title.toLowerCase() ? envTitle(stop.title) : stop.title
                }: ${stop.label}`
              )
              : (
                'Every stage is clear'
              )}
          </p>
          {stop && stop.why[0]
            ? (
              <button
                type='button'
                onClick={() => onOpen(stop.id)}
                className='mt-1 block max-w-full text-left text-[12.5px] text-content-muted hover:text-content'
              >
                <span className='line-clamp-2 [overflow-wrap:anywhere]'>{stop.why[0]}</span>
                <span className='text-brand-700 dark:text-brand-300'>See details →</span>
              </button>
            )
            : null}
        </div>
      </div>
      <div className='mt-3 flex flex-wrap items-center gap-1.5 border-t border-edge-subtle pt-3'>
        {repo
          ? (
            <a
              {...(repoHref ? linkProps(repoHref) : {})}
              {...(repoHref && /^https?:/.test(repoHref) ? { target: '_blank', rel: 'noreferrer' } : {})}
              title='Open the repository'
              className='inline-flex h-6 max-w-full items-center gap-1.5 rounded-md bg-surface-sunken px-2 text-[11.5px] text-content-muted hover:text-content focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40'
            >
              <RepoGlyph />
              <code className='truncate font-mono text-content'>{repo}</code>
              {branch ? <span className='shrink-0 text-content-subtle'>@ {branch}</span> : null}
            </a>
          )
          : repoState === 'loading'
          ? <Chip><Spinner size={10} /> Finding the repository…</Chip>
          : repoState === 'unavailable'
          ? (
            <button type='button' onClick={() => onOpen('code')} className='rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40'>
              <Chip tone='warn'><RepoGlyph /> Gitea could not be read</Chip>
            </button>
          )
          : (
            <button type='button' onClick={() => onOpen('code')} title='See where it was looked for' className='rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40'>
              <Chip tone='warn'><RepoGlyph /> No repository found</Chip>
            </button>
          )}
        {app.project ? <Chip title='Project'>Project <span className='font-medium text-content'>{app.project}</span></Chip> : <Chip title='No project names this application'>No project</Chip>}
        <Chip title='Health across its environments'>
          <span className={cn('h-1.5 w-1.5 rounded-full', HEALTH_DOT[health])} aria-hidden />
          {HEALTH_WORD[health]}
        </Chip>
        {envs ? <Chip>{envs} environment{envs === 1 ? '' : 's'}</Chip> : null}
        <Chip title='Where this application is known from'>
          {app.xr ? 'Application resource' : app.from.includes('argo') ? 'Argo CD only' : 'Repository only'}
        </Chip>
      </div>
    </div>
  );
}

function toneOfHeadline(t: CommitTrace): Tone {
  const steps = t.steps;
  if (steps.some((s) => s.tone === 'failed')) return 'failed';
  if (steps.some((s) => s.tone === 'blocked')) return 'blocked';
  if (steps.some((s) => s.tone === 'running')) return 'running';
  const envs = steps.filter((s) => s.id.startsWith('env:'));
  if (envs.length && envs[envs.length - 1].tone === 'done') return 'done';
  return 'waiting';
}

/* ─────────── the rail ─────────── */

function Rail(
  { stages, active, onOpen, minW, env = false }: {
    stages: FlowStage[];
    active?: string;
    onOpen(id: string): void;
    minW: string;
    env?: boolean;
  },
) {
  // ← → Home End move between the stage cards; Enter / Space opens one.
  const onKeyDown = (e: KeyboardEvent<HTMLOListElement>) => {
    const cards = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button[data-stage]')];
    const to = railMove(e.key, cards.indexOf(document.activeElement as HTMLButtonElement), cards.length);
    if (to == null || !cards[to]) return;
    e.preventDefault();
    cards[to].focus();
    cards[to].scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };
  return (
    <div className='-mx-1 overflow-x-auto px-1 pb-1 [scrollbar-width:thin]'>
      <ol className='flex min-w-max items-stretch md:min-w-0' onKeyDown={onKeyDown}>
        {stages.map((s, i) => (
          <li key={s.id} className={cn('flex shrink-0 items-stretch md:shrink', stages.length === 1 ? 'md:w-96 md:flex-none' : 'md:flex-1', minW)}>
            <StageCard stage={s} active={active === s.id} onOpen={() => onOpen(s.id)} env={env} />
            {i < stages.length - 1 ? <Connector tone={s.tone} /> : null}
          </li>
        ))}
      </ol>
    </div>
  );
}

function Connector({ tone }: { tone: Tone }) {
  const passed = tone === 'done';
  return (
    <span className='flex w-5 shrink-0 items-center justify-center' aria-hidden>
      <svg
        width='20'
        height='10'
        viewBox='0 0 20 10'
        className={passed ? 'text-emerald-500' : 'text-slate-300 dark:text-slate-600'}
      >
        <path
          d='M1 5h15'
          stroke='currentColor'
          strokeWidth='1.6'
          strokeDasharray={passed ? undefined : '2 2'}
        />
        <path
          d='m13 1.5 4 3.5-4 3.5'
          fill='none'
          stroke='currentColor'
          strokeWidth='1.6'
          strokeLinecap='round'
          strokeLinejoin='round'
        />
      </svg>
    </span>
  );
}

function StageCard(
  { stage: s, active, onOpen, env }: {
    stage: FlowStage;
    active: boolean;
    onOpen(): void;
    env: boolean;
  },
) {
  const title = env ? envTitle(s.title) : s.title;
  return (
    <button
      type='button'
      onClick={onOpen}
      aria-label={`${title} — ${s.label}. Open details`}
      aria-pressed={active}
      data-stage={s.id}
      className={cn(
        // Flat: the card stays white under the pointer; only its outline firms up.
        'group flex w-full min-w-0 flex-col rounded-xl border bg-surface-raised p-3 text-left transition-colors hover:border-edge-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40',
        TONE_BORDER[s.tone],
        active && 'ring-2 ring-brand-400/50',
        s.tone === 'loading' && 'animate-pulse',
      )}
    >
      <span className='flex items-center gap-2'>
        <span className='flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-surface-sunken text-content-subtle ring-1 ring-inset ring-edge-subtle'>
          <StageIcon id={s.id} />
        </span>
        <span className='min-w-0 flex-1 truncate text-[12.5px] font-semibold text-content'>
          {title}
        </span>
      </span>
      <span className='mt-2 flex items-center gap-1.5'>
        <ToneIcon tone={s.tone} size={13} />
        <span className={cn('truncate text-[12px] font-semibold', TONE_TEXT[s.tone])}>
          {s.label}
        </span>
      </span>
      <span
        title={s.detail}
        className='mt-1 line-clamp-2 min-h-[2.4em] text-[11.5px] leading-snug text-content-muted'
      >
        {s.detail}
      </span>
      <span className='mt-auto flex items-center justify-between gap-2 pt-2 text-[10.5px] text-content-subtle'>
        <span className='truncate'>{s.at ? relTime(s.at) : ' '}</span>
        {s.durationSec != null
          ? <span className='shrink-0 tabular-nums'>{fmtDuration(s.durationSec)}</span>
          : null}
      </span>
      {s.why.length && s.tone !== 'loading' && s.tone !== 'unavailable'
        ? (
          <span
            className='mt-1.5 line-clamp-2 border-t border-edge-subtle pt-1.5 text-[10.5px] leading-snug text-content-subtle'
            title={s.why.join('\n')}
          >
            {s.why[0]}
          </span>
        )
        : null}
    </button>
  );
}

/* ─────────── drawer ─────────── */

function StageDrawer(
  { stage: s, envs, app, onClose, prev, next, onGo }: {
    stage: FlowStage;
    envs: EnvView[];
    app: FlowApp;
    onClose(): void;
    prev?: FlowStage;
    next?: FlowStage;
    onGo(id: string): void;
  },
) {
  const stageTitle = (x: FlowStage) => (x.group === 'env' && x.id !== 'env:none' ? envTitle(x.title) : x.title);
  const width = useDrawerWidth('deliver.flow-stage', { base: 'max-w-lg' });
  // Esc via the shared overlay stack: only the topmost overlay closes, and the page behind stops scrolling.
  useOverlayDismiss(true, onClose);
  if (typeof document === 'undefined') return null;
  const env = s.id.startsWith('env:') ? envs.find((e) => `env:${e.name}` === s.id) : undefined;
  const title = s.group === 'env' && s.id !== 'env:none' ? envTitle(s.title) : s.title;

  return createPortal(
    <div
      className='fixed inset-0 z-[60] flex justify-end'
      role='dialog'
      aria-modal='true'
      aria-label={`${title} details`}
    >
      <button
        type='button'
        aria-label='Close'
        className='absolute inset-0 bg-scrim/40 backdrop-blur-[2px]'
        onClick={onClose}
      />
      <aside className={cn('relative flex h-full w-full flex-col overflow-hidden border-l border-edge-default bg-surface-app shadow-xl', width.className)}>
        <header className='flex items-start justify-between gap-4 border-b border-edge-default bg-surface-raised px-5 py-4'>
          <div className='min-w-0'>
            <div className='text-[11px] font-semibold uppercase tracking-wider text-content-subtle'>
              {app.project ? `${app.project} / ` : ''}
              {app.name}
            </div>
            <h2 className='mt-1 text-lg font-semibold tracking-tight text-content'>{title}</h2>
            <div className='mt-1 flex items-center gap-1.5'>
              <ToneIcon tone={s.tone} />
              <span className={cn('text-[12.5px] font-semibold', TONE_TEXT[s.tone])}>
                {s.label}
              </span>
              <span className='text-[11px] text-content-subtle'>
                · {TONE_WORD[s.tone]}
                {s.at ? ` · ${relTime(s.at)}` : ''}
              </span>
            </div>
            <p className='mt-1 text-[12px] text-content-muted'>{s.detail}</p>
          </div>
          <div className='flex shrink-0 items-center gap-1'>
            {[['prev', prev, 'm15 6-6 6 6 6'] as const, ['next', next, 'm9 6 6 6-6 6'] as const].map(([k, to, d]) => (
              <button
                key={k}
                type='button'
                disabled={!to}
                onClick={() => to && onGo(to.id)}
                aria-label={to ? `${k === 'prev' ? 'Previous' : 'Next'} stage: ${stageTitle(to)}` : `No ${k === 'prev' ? 'previous' : 'next'} stage`}
                title={to ? `${k === 'prev' ? 'Previous' : 'Next'}: ${stageTitle(to)}` : undefined}
                className='flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-content-subtle hover:bg-surface-sunken hover:text-content disabled:opacity-40 disabled:hover:bg-transparent'
              >
                <svg width='14' height='14' viewBox='0 0 24 24' fill='none' stroke='currentColor' strokeWidth='2.25' strokeLinecap='round' strokeLinejoin='round' aria-hidden>
                  <path d={d} />
                </svg>
              </button>
            ))}
            <DrawerWidenButton wide={width.wide} onToggle={width.toggle} />
            <button
              type='button'
              onClick={onClose}
              aria-label='Close'
              className='flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-content-subtle hover:bg-surface-sunken hover:text-content'
            >
              <svg
                width='14'
                height='14'
                viewBox='0 0 24 24'
                fill='none'
                stroke='currentColor'
                strokeWidth='2.25'
                strokeLinecap='round'
                aria-hidden
              >
                <path d='M18 6 6 18M6 6l12 12' />
              </svg>
            </button>
          </div>
        </header>
        <div className='flex-1 space-y-5 overflow-y-auto px-5 py-4'>
          {s.why.length
            ? (
              <div
                className={cn(
                  'rounded-lg border px-3 py-2.5',
                  s.tone === 'failed'
                    ? 'border-transparent bg-rose-50 dark:bg-rose-500/10'
                    : 'border-transparent bg-amber-50 dark:bg-amber-500/10',
                )}
              >
                <div
                  className={cn(
                    'text-[11px] font-semibold uppercase tracking-wider',
                    s.tone === 'failed'
                      ? 'text-rose-800 dark:text-rose-200'
                      : 'text-amber-800 dark:text-amber-200',
                  )}
                >
                  {s.tone === 'done' ? 'Notes' : 'Why it stops here'}
                </div>
                <ul className='mt-1 list-disc space-y-1 pl-4 text-[12.5px] text-content'>
                  {s.why.map((w, i) => <li key={i} className='wrap-break-word'>{w}</li>)}
                </ul>
              </div>
            )
            : null}
          {s.facts.length
            ? (
              <dl className='divide-y divide-edge-subtle rounded-lg border border-edge-subtle bg-surface-raised'>
                {s.facts.map((f, i) => (
                  <div
                    key={`${f.label}-${i}`}
                    className='flex items-start justify-between gap-3 px-3 py-2 text-[12px]'
                  >
                    <dt className='shrink-0 text-content-subtle'>{f.label}</dt>
                    <dd
                      className={cn(
                        'min-w-0 break-all text-right text-content',
                        f.mono && 'font-mono text-[11.5px]',
                      )}
                    >
                      {f.href
                        ? (
                          <a
                            {...linkProps(f.href)}
                            className='text-brand-700 hover:underline dark:text-brand-300'
                          >
                            {f.value}
                          </a>
                        )
                        : f.value}
                    </dd>
                  </div>
                ))}
              </dl>
            )
            : null}
          {env?.cell?.stage?.stage.verification?.analysisRun
            ? <AppVerification env={env} app={app.name} />
            : null}
          {s.items.length
            ? (
              <div>
                <div className='mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-content-subtle'>
                  Recent
                </div>
                <ul className='divide-y divide-edge-subtle rounded-lg border border-edge-subtle bg-surface-raised'>
                  {s.items.map((it) => {
                    const body = (
                      <>
                        <ToneIcon tone={it.tone} size={13} />
                        <span className='min-w-0 flex-1'>
                          <span className='block truncate text-[12.5px] text-content'>
                            {it.title}
                          </span>
                          {it.sub
                            ? (
                              <span className='block truncate text-[11px] text-content-subtle'>
                                {it.sub}
                              </span>
                            )
                            : null}
                        </span>
                        <span className='shrink-0 text-right'>
                          <span className={cn('block text-[11px] font-medium', TONE_TEXT[it.tone])}>
                            {it.label}
                          </span>
                          {it.at
                            ? (
                              <span className='block text-[10.5px] text-content-subtle'>
                                {relTime(it.at)}
                              </span>
                            )
                            : null}
                        </span>
                      </>
                    );
                    return (
                      <li key={it.id}>
                        {it.href
                          ? (
                            <a
                              {...linkProps(it.href)}
                              className='flex items-center gap-2.5 px-3 py-2 hover:bg-surface-sunken/60'
                            >
                              {body}
                            </a>
                          )
                          : <div className='flex items-center gap-2.5 px-3 py-2'>{body}</div>}
                      </li>
                    );
                  })}
                </ul>
              </div>
            )
            : null}
        </div>
        <footer className='flex flex-wrap gap-x-4 gap-y-1 border-t border-edge-default bg-surface-raised px-5 py-3'>
          {[...s.links, { label: 'Catalog entry', href: links.catalog(app.name) }].map((l) => (
            <a
              key={l.href + l.label}
              {...linkProps(l.href)}
              className='inline-flex items-center gap-1 text-[12px] font-medium text-brand-700 hover:text-brand-800 dark:text-brand-300 dark:hover:text-brand-300'
            >
              {l.label} <span aria-hidden>↗</span>
            </a>
          ))}
        </footer>
      </aside>
    </div>,
    document.body,
  );
}

/** This app's share of a shared environment's verification (per-app metrics). */
function AppVerification({ env, app }: { env: EnvView; app: string }) {
  const ref = env.cell?.stage?.stage.verification?.analysisRun;
  const run = useAnalysisRun(ref);
  if (run.isLoading) {
    return (
      <div className='flex items-center gap-2 text-[12px] text-content-muted'>
        <Spinner size={12} /> Reading verification…
      </div>
    );
  }
  const v = run.data ? kargo.appVerification(run.data, app) : undefined;
  if (!v) return null;
  return (
    <div>
      <div className='mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-content-subtle'>
        Verification for {app} — {v.phase}
      </div>
      <ul className='divide-y divide-edge-subtle rounded-lg border border-edge-subtle bg-surface-raised'>
        {v.metrics.map((m) => (
          <li
            key={m.name}
            className='flex items-center justify-between gap-3 px-3 py-1.5 text-[12px]'
          >
            <span className='font-mono text-[11.5px] text-content'>{m.name}</span>
            <span
              className={m.phase === 'Successful'
                ? TONE_TEXT.done
                : /Failed|Error/.test(m.phase)
                ? TONE_TEXT.failed
                : 'text-content-muted'}
            >
              {m.phase}
            </span>
          </li>
        ))}
      </ul>
      {v.blockedBy.length
        ? (
          <p className='mt-1.5 text-[11.5px] text-amber-700 dark:text-amber-300'>
            The environment's verification also failed for: {v.blockedBy.join(', ')}.
          </p>
        )
        : null}
    </div>
  );
}

/* ─────────── shared list bits ─────────── */

function ViewIcon({ kind }: { kind: 'one' | 'all' }) {
  return (
    <svg width='13' height='13' viewBox='0 0 24 24' fill='none' stroke='currentColor' strokeWidth='2' strokeLinecap='round' strokeLinejoin='round' aria-hidden>
      {kind === 'one'
        ? (
          <>
            <circle cx='5' cy='12' r='2.5' />
            <circle cx='19' cy='12' r='2.5' />
            <path d='M7.5 12h9M13 8.5l3.5 3.5-3.5 3.5' />
          </>
        )
        : <path d='M4 6h16M4 12h16M4 18h16' />}
    </svg>
  );
}

function downloadCsv(name: string, csv: string) {
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function DownloadIcon() {
  return (
    <svg width='13' height='13' viewBox='0 0 24 24' fill='none' stroke='currentColor' strokeWidth='2' strokeLinecap='round' strokeLinejoin='round' aria-hidden>
      <path d='M12 4v11m0 0-4-4m4 4 4-4M5 20h14' />
    </svg>
  );
}

/** Filter pills: "All" plus one per state, each with its status icon and count. */
function StatePills<S extends string>({ label, value, onChange, options }: {
  label: string;
  value: S | 'all';
  onChange(v: S | 'all'): void;
  options: Array<{ value: S | 'all'; label: string; tone?: Tone; count: number }>;
}) {
  return (
    <div role='radiogroup' aria-label={label} className={cn(segmentedTrackClass, 'overflow-x-auto [scrollbar-width:none]')}>
      {options.map((o) => (
        <button
          key={o.value}
          type='button'
          role='radio'
          aria-checked={value === o.value}
          disabled={o.value !== 'all' && o.count === 0 && value !== o.value}
          onClick={() => onChange(o.value)}
          className={segmentClass(value === o.value)}
        >
          {o.tone ? <ToneIcon tone={o.tone} size={12} /> : null}
          {o.label}
          <span className='tabular-nums text-content-subtle'>{o.count}</span>
        </button>
      ))}
    </div>
  );
}

const BOARD_TONE: Record<BoardState, Tone> = { attention: 'blocked', progress: 'running', clear: 'done', idle: 'none' };
const BOARD_STATES: BoardState[] = ['attention', 'progress', 'clear', 'idle'];
const CHANGE_TONE: Record<ChangeState, Tone> = { delivered: 'done', inflight: 'running', failed: 'failed', waiting: 'waiting' };
const CHANGE_STATES: ChangeState[] = ['inflight', 'failed', 'delivered', 'waiting'];
const RUN_WORD: Record<string, string> = { succeeded: 'Built', failed: 'Build failed', cancelled: 'Build cancelled', running: 'Building', pending: 'Build queued' };
const RUN_TONE_OF: Record<string, Tone> = { succeeded: 'done', failed: 'failed', cancelled: 'none', running: 'running', pending: 'waiting' };

/* ─────────── all applications ─────────── */

function AllApps({ rows, repos, reposSettled, state, q, setParams, onOpen }: {
  rows: BoardRow[];
  /** App key → the `owner/name` of the repository found for it. */
  repos: Map<string, string>;
  reposSettled: boolean;
  state?: string;
  q: string;
  setParams: ReturnType<typeof useSetFlowParams>;
  onOpen(key: string): void;
}) {
  const toast = useToast();
  const active: BoardState | 'all' = BOARD_STATES.includes(state as BoardState) ? (state as BoardState) : 'all';
  const counts = boardCounts(rows);
  const shown = filterBoard(rows, { q, state: active });
  const envs = boardEnvNames(rows);
  const th = 'px-3 py-2 text-left text-[10.5px] font-semibold uppercase tracking-wider text-content-subtle';
  return (
    <section aria-label='All applications' className='space-y-3'>
      <div className='flex flex-wrap items-center gap-2'>
        <StatePills<BoardState>
          label='Filter by state'
          value={active}
          onChange={(v) => setParams({ state: v === 'all' ? undefined : v })}
          options={[
            { value: 'all', label: 'All', count: counts.all },
            ...BOARD_STATES.map((s) => ({ value: s, label: BOARD_STATE_LABEL[s], tone: BOARD_TONE[s], count: counts[s] })),
          ]}
        />
        <SearchInput value={q} onChange={(v) => setParams({ q: v || undefined })} placeholder='Search apps, projects, versions…' shortcut='/' className='w-72' />
        <Button
          size='sm'
          className='ml-auto'
          leading={<DownloadIcon />}
          disabled={!shown.length}
          onClick={() => {
            downloadCsv(`delivery-flow-${new Date().toISOString().slice(0, 10)}.csv`, boardCsv(shown));
            toast.success(`Exported ${shown.length} application${shown.length === 1 ? '' : 's'}`);
          }}
        >
          Export CSV
        </Button>
      </div>
      {!shown.length
        ? (
          <EmptyState
            compact
            title='No application matches'
            description='Nothing fits the state and search set above.'
            action={<Button size='sm' onClick={() => setParams({ state: undefined, q: undefined })}>Clear filters</Button>}
          />
        )
        : (
          <div className='overflow-x-auto rounded-xl bg-surface-raised'>
            <table className='w-full min-w-[860px] text-[12.5px]'>
              <thead>
                <tr className='border-b border-edge-subtle'>
                  <th className={th}>Application</th>
                  <th className={th}>Repository</th>
                  <th className={th}>State</th>
                  <th className={th}>Last build</th>
                  {envs.map((e) => <th key={e} className={th}>{envTitle(e)}</th>)}
                </tr>
              </thead>
              <tbody className='divide-y divide-edge-subtle'>
                {shown.map((r) => (
                  <tr
                    key={r.key}
                    tabIndex={0}
                    role='link'
                    aria-label={`Open the delivery flow of ${r.displayName ?? r.name}`}
                    onClick={() => onOpen(r.key)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onOpen(r.key);
                      }
                    }}
                    className='cursor-pointer align-top hover:bg-surface-hover/50 focus:outline-none focus-visible:bg-surface-hover/60'
                  >
                    <td className='px-3 py-2.5'>
                      <div className='font-medium text-content'>{r.displayName ?? r.name}</div>
                      <div className='text-[11px] text-content-subtle'>{r.project || 'no project'} · {r.furthestLabel}</div>
                    </td>
                    <td className='max-w-64 px-3 py-2.5'>
                      {repos.get(r.key)
                        ? <code className='font-mono text-[11.5px] text-content-muted [overflow-wrap:anywhere]'>{repos.get(r.key)}</code>
                        : reposSettled
                        ? <span className='text-amber-700 dark:text-amber-300'>Not found</span>
                        : <span className='text-content-subtle'>—</span>}
                    </td>
                    <td className='max-w-80 px-3 py-2.5'>
                      <div className='flex items-center gap-1.5'>
                        <ToneIcon tone={BOARD_TONE[r.state]} size={13} />
                        <span className={cn('font-medium', TONE_TEXT[BOARD_TONE[r.state]])}>{BOARD_STATE_LABEL[r.state]}</span>
                      </div>
                      {r.reason ? <div className='mt-0.5 text-[11.5px] text-content-muted [overflow-wrap:anywhere]'>{r.reason}</div> : null}
                    </td>
                    <td className='px-3 py-2.5'>
                      {r.build
                        ? (
                          <>
                            <div className='flex items-center gap-1.5'>
                              <ToneIcon tone={RUN_TONE_OF[r.build.state] ?? 'none'} size={13} />
                              <span className='text-content'>{RUN_WORD[r.build.state] ?? r.build.state}</span>
                            </div>
                            <div className='mt-0.5 text-[11px] text-content-subtle'>
                              {r.build.commit ? <code className='font-mono'>{r.build.commit.slice(0, 7)}</code> : null}
                              {r.build.commit && r.build.at ? ' · ' : ''}
                              {r.build.at ? relTime(r.build.at) : ''}
                            </div>
                          </>
                        )
                        : <span className='text-content-subtle'>No build yet</span>}
                    </td>
                    {envs.map((name) => {
                      const e = r.envs.find((x) => x.name === name);
                      return (
                        <td key={name} className='px-3 py-2.5'>
                          {e
                            ? (
                              <>
                                <div className='flex items-center gap-1.5'>
                                  <ToneIcon tone={e.tone} size={13} />
                                  <span className={e.version ? 'font-mono text-[11.5px] text-content' : 'text-content-subtle'}>{e.version ?? '—'}</span>
                                </div>
                                <div className='mt-0.5 text-[11px] text-content-subtle'>{e.status}</div>
                              </>
                            )
                            : <span className='text-content-subtle' title='This application’s project has no such environment'>—</span>}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
    </section>
  );
}

/* ─────────── changes of one app ─────────── */

function Changes({ app, traces, envs, lead, loading, selected, state, onState, onPick }: {
  app: FlowApp;
  traces: CommitTrace[];
  envs: string[];
  lead: LeadTimeBreakdown;
  loading: boolean;
  selected?: string;
  state?: string;
  onState(v: string | undefined): void;
  onPick(sha: string): void;
}) {
  const toast = useToast();
  const [q, setQ] = useState('');
  const last = envs[envs.length - 1];
  const active: ChangeState | 'all' = CHANGE_STATES.includes(state as ChangeState) ? (state as ChangeState) : 'all';
  const counts = changeCounts(traces, last);
  const shown = filterChanges(traces, { q, state: active }, last);
  const total = new Map(lead.changes.map((c) => [c.sha, c.totalSec]));
  const th = 'px-3 py-2 text-left text-[10.5px] font-semibold uppercase tracking-wider text-content-subtle';
  if (loading || !traces.length) return null;
  return (
    <section aria-label='Changes' className='space-y-3'>
      <div>
        <h3 className='text-[14px] font-semibold tracking-tight text-content'>Changes</h3>
        <p className='text-[11.5px] text-content-subtle'>The latest commits on the default branch and how far each got. Pick one to follow it.</p>
      </div>
      <div className='flex flex-wrap items-center gap-2'>
        <StatePills<ChangeState>
          label='Filter changes'
          value={active}
          onChange={(v) => onState(v === 'all' ? undefined : v)}
          options={[
            { value: 'all', label: 'All', count: counts.all },
            ...CHANGE_STATES.map((s) => ({ value: s, label: CHANGE_STATE_LABEL[s], tone: CHANGE_TONE[s], count: counts[s] })),
          ]}
        />
        <SearchInput value={q} onChange={setQ} placeholder='Search SHA, message, author…' className='w-72' />
        <Button
          size='sm'
          className='ml-auto'
          leading={<DownloadIcon />}
          disabled={!shown.length}
          onClick={() => {
            downloadCsv(`${app.name}-changes-${new Date().toISOString().slice(0, 10)}.csv`, changesCsv(shown, envs, lead));
            toast.success(`Exported ${shown.length} change${shown.length === 1 ? '' : 's'}`, { description: 'With the time each step took, in seconds.' });
          }}
        >
          Export CSV
        </Button>
      </div>
      {!shown.length
        ? (
          <EmptyState
            compact
            title='No change matches'
            description='None of the recent commits fits the state and search set above.'
            action={<Button size='sm' onClick={() => { setQ(''); onState(undefined); }}>Clear filters</Button>}
          />
        )
        : (
          <div className='max-h-[26rem] overflow-auto rounded-xl bg-surface-raised'>
            <table className='w-full min-w-[680px] text-[12.5px]'>
              <thead className='sticky top-0 z-[1] bg-surface-raised'>
                <tr className='border-b border-edge-subtle'>
                  <th className={th}>Change</th>
                  <th className={th}>State</th>
                  {envs.map((e) => <th key={e} className={th}>{envTitle(e)}</th>)}
                  <th className={cn(th, 'text-right')} title={`Commit → ${last ?? 'last environment'}`}>Lead time</th>
                </tr>
              </thead>
              <tbody className='divide-y divide-edge-subtle'>
                {shown.map((t) => {
                  const st = changeState(t, last);
                  const on = selected === t.sha;
                  const lt = total.get(t.sha);
                  return (
                    <tr
                      key={t.sha}
                      tabIndex={0}
                      aria-selected={on}
                      aria-label={`Follow ${t.short} — ${t.subject ?? 'commit'}`}
                      onClick={() => onPick(t.sha)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onPick(t.sha);
                        }
                      }}
                      className={cn('cursor-pointer align-top focus:outline-none focus-visible:bg-surface-hover/60', on ? 'bg-brand-500/10' : 'hover:bg-surface-hover/50')}
                    >
                      <td className='max-w-96 px-3 py-2'>
                        <div className='flex min-w-0 items-baseline gap-1.5'>
                          <code className='shrink-0 font-mono text-[11.5px] text-content'>{t.short}</code>
                          <span className='min-w-0 truncate text-content' title={t.subject}>{t.subject ?? 'commit not in the recent history'}</span>
                          {t.kind === 'config' ? <span className='shrink-0 rounded bg-surface-sunken px-1.5 py-0.5 text-[10.5px] font-medium text-content-muted' title='Nothing builds this commit; it ships with the next promotion.'>config</span> : null}
                        </div>
                        <div className='mt-0.5 truncate text-[11px] text-content-subtle'>
                          {t.author ? `${t.author} · ` : ''}{relTime(t.committedAt)}
                        </div>
                      </td>
                      <td className='max-w-72 px-3 py-2'>
                        <div className='flex items-center gap-1.5'>
                          <ToneIcon tone={CHANGE_TONE[st]} size={13} />
                          <span className={cn('font-medium', TONE_TEXT[CHANGE_TONE[st]])}>{CHANGE_STATE_LABEL[st]}</span>
                        </div>
                        <div className='mt-0.5 line-clamp-2 text-[11.5px] text-content-muted' title={t.headline}>{t.headline}</div>
                      </td>
                      {envs.map((e) => {
                        const step = t.steps.find((s) => s.id === `env:${e}`);
                        const reached = t.reached.includes(e);
                        return (
                          <td key={e} className='px-3 py-2'>
                            {step && (reached || step.tone === 'running' || step.tone === 'failed' || step.tone === 'blocked')
                              ? (
                                <div className='flex items-center gap-1.5' title={step.detail}>
                                  <ToneIcon tone={step.tone} size={13} />
                                  <span className='text-[11.5px] text-content-muted'>{step.at ? relTime(step.at) : (step.status ?? TONE_WORD[step.tone])}</span>
                                </div>
                              )
                              : <span className='text-content-subtle'>—</span>}
                          </td>
                        );
                      })}
                      <td className='px-3 py-2 text-right tabular-nums text-content'>{lt != null ? fmtDuration(lt, true) : <span className='text-content-subtle'>—</span>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
    </section>
  );
}

/* ─────────── follow a commit ─────────── */

function FollowCommit({ commits, loading, repo, finding, lookedFor, onWhy, trace, selected, onPick, lookup }: {
  commits: Array<{ sha: string; message: string; created: string }>;
  loading: boolean;
  repo?: string;
  /** The repository is still being looked for. */
  finding: boolean;
  lookedFor: string[];
  onWhy(): void;
  trace?: CommitTrace;
  selected?: string;
  onPick(sha: string): void;
  lookup(raw: string): ReturnType<typeof resolveLookup>;
}) {
  const toast = useToast();
  const [draft, setDraft] = useState('');
  const inList = commits.some((c) => selected && c.sha.startsWith(selected.toLowerCase()));
  const submit = () => {
    const hit = lookup(draft);
    if ('error' in hit) return void toast.warning('Couldn’t find that change', { description: hit.error });
    onPick(hit.sha);
    if (hit.via !== 'commit') toast.info(`Following ${hit.sha.slice(0, 7)}`, { description: `Found through ${hit.via}.` });
    setDraft('');
  };
  return (
    <section id='flow-follow' aria-label='Follow a commit' className='scroll-mt-4 space-y-3'>
      <div className='flex flex-wrap items-end justify-between gap-x-4 gap-y-2'>
        <div>
          <h3 className='text-[14px] font-semibold tracking-tight text-content'>Follow a commit</h3>
          <p className='text-[11.5px] text-content-subtle'>
            Where one change is now, from build to the last environment.
          </p>
        </div>
        <div className='flex w-full flex-wrap items-center gap-2 sm:w-auto'>
          {commits.length
            ? (
              <Select
                aria-label='Commit'
                value={inList
                  ? commits.find((c) => c.sha.startsWith(selected!.toLowerCase()))!.sha
                  : ''}
                onChange={(e: ChangeEvent<HTMLSelectElement>) => onPick(e.currentTarget.value)}
                className='h-8 min-w-0 flex-1 text-xs sm:w-72 sm:flex-none'
              >
                {!inList
                  ? (
                    <option value=''>
                      {selected ? `${selected.slice(0, 7)} (pasted)` : 'Pick a commit'}
                    </option>
                  )
                  : null}
                {commits.map((c) => (
                  <option key={c.sha} value={c.sha}>
                    {c.sha.slice(0, 7)} · {c.message.split('\n')[0].slice(0, 60)}
                    {isConfigCommit(c.message, false) ? ' (config)' : ''}
                  </option>
                ))}
              </Select>
            )
            : null}
          <form
            className='flex w-full min-w-0 items-center gap-2 sm:w-auto'
            onSubmit={(e) => {
              e.preventDefault();
              submit();
            }}
          >
            <div className='min-w-0 flex-1 sm:w-64 sm:flex-none'>
            <Input
              aria-label='Commit SHA, image tag or digest, or pull request number'
              title='A commit SHA, an image tag or digest, or a pull request number like #12'
              placeholder='SHA, image tag, digest or #PR'
              value={draft}
              onChange={(e: ChangeEvent<HTMLInputElement>) => setDraft(e.currentTarget.value)}
              className='h-8 w-full min-w-0 font-mono text-xs'
            />
            </div>
            <Button size='sm' type='submit' disabled={!draft.trim()}>Trace</Button>
          </form>
        </div>
      </div>

      {loading || finding
        ? (
          <div className='flex items-center gap-2 text-sm text-content-muted'>
            <Spinner size={14} /> {finding ? 'Finding the repository…' : 'Reading commits…'}
          </div>
        )
        : !trace
        ? (
          <EmptyState
            compact
            title={repo ? 'No commit to follow' : 'No repository found for this application'}
            description={repo
              ? 'The default branch has no commits yet. Push a first commit to start the flow.'
              : `Looked for ${lookedFor.join(', ')} in Gitea. Without its repository there are no commits to list — paste a SHA above to trace a build by its commit.`}
            action={repo ? undefined : <Button size='sm' onClick={onWhy}>See where it was looked for</Button>}
          />
        )
        : (
          <div className='rounded-xl bg-surface-raised p-4'>
            <div className='flex flex-wrap items-baseline gap-x-2 gap-y-1'>
              <code className='rounded bg-surface-sunken px-1.5 py-0.5 font-mono text-[12px] text-content'>
                {trace.short}
              </code>
              <span className='min-w-0 truncate text-[13px] text-content'>
                {trace.subject ?? 'commit not in the recent history'}
              </span>
              {trace.kind === 'config'
                ? (
                  <span
                    className='rounded-full bg-sky-50 px-2 py-0.5 text-[10.5px] font-medium text-sky-700 dark:bg-sky-950/40 dark:text-sky-300'
                    title='Nothing builds this commit. It ships with the image already deployed and reaches each environment with its next promotion.'
                  >
                    Configuration change
                  </span>
                )
                : null}
              {trace.author
                ? (
                  <span className='text-[11px] text-content-subtle'>
                    {trace.author} · {relTime(trace.committedAt)}
                  </span>
                )
                : null}
            </div>
            <p className={cn('mt-1.5 text-[13px] font-semibold', TONE_TEXT[toneOfHeadline(trace)])}>
              {trace.headline}
            </p>
            <div className='-mx-1 mt-3 overflow-x-auto px-1 pb-1'>
              <ol className='flex min-w-max items-start md:min-w-0'>
                {trace.steps.map((s, i) => (
                  <TraceNode
                    key={s.id}
                    step={s}
                    prev={trace.steps[i - 1]}
                    last={i === trace.steps.length - 1}
                  />
                ))}
              </ol>
            </div>
          </div>
        )}
    </section>
  );
}

function TraceNode({ step: s, prev, last }: { step: TraceStep; prev?: TraceStep; last: boolean }) {
  const from = prev?.at ?? prev?.start;
  const to = s.start ?? s.at;
  const gap = from && to ? (Date.parse(to) - Date.parse(from)) / 1000 : undefined;
  const label = s.id.startsWith('env:') ? envTitle(s.label) : s.label;
  const body = (
    <>
      <span className='block truncate text-[12px] font-semibold text-content' title={label}>
        {label}
      </span>
      <span className={cn('mt-0.5 block text-[11px]', TONE_TEXT[s.tone])}>
        {s.status ?? (s.tone === 'none' ? 'unknown' : TONE_WORD[s.tone].toLowerCase())}
        {s.at ? ` · ${relTime(s.at)}` : ''}
      </span>
      {gap != null && gap >= 0
        ? (
          <span className='block text-[10.5px] tabular-nums text-content-subtle'>
            +{fmtDuration(gap, true)} after{' '}
            {prev!.id.startsWith('env:') ? prev!.label : prev!.label.toLowerCase()}
          </span>
        )
        : null}
      {s.detail
        ? (
          <span
            className='mt-0.5 line-clamp-2 text-[10.5px] leading-snug text-content-subtle'
            title={s.detail}
          >
            {s.detail}
          </span>
        )
        : null}
    </>
  );
  return (
    <li className='relative min-w-[8.5rem] flex-1 pr-3 pt-6'>
      {!last
        ? (
          <span
            aria-hidden
            className={cn(
              'absolute left-4 right-0 top-[7px]',
              s.skipped
                ? 'h-0 border-t-2 border-dashed border-slate-300 dark:border-slate-600'
                : s.tone === 'done'
                ? 'h-0.5 rounded-full bg-emerald-400/80'
                : 'h-0.5 rounded-full bg-slate-200 dark:bg-slate-700',
            )}
          />
        )
        : null}
      <span className='absolute left-0 top-0 rounded-full bg-surface-raised'>
        <ToneIcon tone={s.tone} size={16} />
      </span>
      {s.href
        ? <a {...linkProps(s.href)} className='block rounded hover:underline'>{body}</a>
        : <div>{body}</div>}
    </li>
  );
}

/* ─────────── lead time ─────────── */

function LeadTime(
  { lead, envs, changes }: { lead: LeadTimeBreakdown; envs: string[]; changes: number },
) {
  const measured = lead.segments.filter((s) => lead.median[s.id] != null);
  const max = Math.max(1, ...measured.map((s) => lead.median[s.id]));
  const last = envs[envs.length - 1];
  return (
    <section aria-label='Lead time' className='space-y-3'>
      <div className='flex flex-wrap items-end justify-between gap-x-4 gap-y-1'>
        <div>
          <h3 className='text-[14px] font-semibold tracking-tight text-content'>Lead time</h3>
          <p className='text-[11.5px] text-content-subtle'>
            Median time per step over the last{' '}
            {changes === 1 ? 'commit' : `${changes} commits`}, from real timestamps only.
          </p>
        </div>
        <div className='flex flex-wrap gap-x-5 gap-y-1 text-[12px]'>
          {lead.medianTotalSec != null && last
            ? (
              <span>
                <span className='text-content-subtle'>Commit → {last} </span>
                <span className='font-semibold tabular-nums text-content'>
                  {fmtDuration(lead.medianTotalSec)}
                </span>
              </span>
            )
            : null}
          {lead.bottleneck
            ? (
              <span>
                <span className='text-content-subtle'>Bottleneck </span>
                <span className='font-semibold text-amber-700 dark:text-amber-300'>
                  {lead.bottleneck.label}
                </span>
              </span>
            )
            : null}
        </div>
      </div>
      {!measured.length
        ? (
          <EmptyState
            compact
            title='No lead time yet'
            description='Lead time needs at least one commit with a build, and the timestamps of where it went next. None of the recent commits has been built yet.'
          />
        )
        : (
          <div className='grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)]'>
            <ul
              className='space-y-2 rounded-xl bg-surface-raised p-4'
              aria-label='Median time per step'
            >
              {lead.segments.map((s) => {
                const v = lead.median[s.id];
                const isB = lead.bottleneck?.id === s.id;
                return (
                  <li
                    key={s.id}
                    className='grid grid-cols-[minmax(0,9.5rem)_minmax(0,1fr)_3.5rem] items-center gap-2 text-[12px]'
                    title={v != null
                      ? `${s.label}: median ${fmtDuration(v)} over ${lead.samples[s.id]} change${
                        lead.samples[s.id] === 1 ? '' : 's'
                      }`
                      : `${s.label}: no change has both timestamps`}
                  >
                    <span className='truncate text-content-muted'>{s.label}</span>
                    <span className='h-2.5 rounded-full bg-surface-sunken'>
                      {v != null
                        ? (
                          <span
                            className={cn(
                              'block h-full rounded-full',
                              isB ? 'bg-amber-500' : 'bg-brand-500',
                            )}
                            style={{ width: `${Math.max(3, (v / max) * 100)}%` }}
                          />
                        )
                        : null}
                    </span>
                    <span
                      className={cn(
                        'text-right tabular-nums',
                        v != null ? 'font-medium text-content' : 'text-content-subtle',
                      )}
                    >
                      {v != null ? fmtDuration(v, true) : '—'}
                    </span>
                  </li>
                );
              })}
              <li className='pt-1 text-[10.5px] text-content-subtle'>
                n = changes measured per step; “—” means no change has both timestamps.
              </li>
            </ul>
            <div className='overflow-x-auto rounded-xl bg-surface-raised'>
              <table className='w-full min-w-130 text-[11.5px]'>
                <thead>
                  <tr className='border-b border-edge-subtle text-left text-[10.5px] uppercase tracking-wider text-content-subtle'>
                    <th className='px-3 py-2 font-semibold'>Change</th>
                    {lead.segments.map((s) => (
                      <th key={s.id} className='px-2 py-2 text-right font-semibold' title={s.label}>
                        {s.id.startsWith('env:') ? s.id.slice(4) : s.id}
                      </th>
                    ))}
                    <th
                      className='px-3 py-2 text-right font-semibold'
                      title={`Commit → ${envs[envs.length - 1] ?? 'last environment'}`}
                    >
                      {envs.length ? `To ${envs[envs.length - 1]}` : 'Total'}
                    </th>
                  </tr>
                </thead>
                <tbody className='divide-y divide-edge-subtle'>
                  {lead.changes.slice(0, 10).map((c) => (
                    <tr key={c.sha}>
                      <td className='px-3 py-1.5'>
                        <div className='flex w-52 min-w-0 items-baseline gap-1.5' title={c.subject}>
                          <code className='shrink-0 font-mono text-content'>{c.short}</code>
                          <span className='min-w-0 truncate text-content-subtle'>{c.subject}</span>
                        </div>
                      </td>
                      {lead.segments.map((s) => (
                        <td
                          key={s.id}
                          className={cn(
                            'px-2 py-1.5 text-right tabular-nums',
                            c.seconds[s.id] != null ? 'text-content' : 'text-content-subtle',
                          )}
                        >
                          {c.seconds[s.id] != null ? fmtDuration(c.seconds[s.id], true) : '—'}
                        </td>
                      ))}
                      <td className='px-3 py-1.5 text-right font-medium tabular-nums text-content'>
                        {c.totalSec != null ? fmtDuration(c.totalSec, true) : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
    </section>
  );
}

/* ─────────── platform packages ─────────── */

function healthTone(h: string): Tone {
  return h === 'Healthy'
    ? 'done'
    : h === 'Progressing'
    ? 'running'
    : h === 'Degraded' || h === 'Missing'
    ? 'failed'
    : h === 'Suspended'
    ? 'waiting'
    : 'none';
}

function PlatformPackages({ rows, argo }: { rows: PackageRow[]; argo: argocd.Application[] }) {
  const [q, setQ] = useState('');
  const shown = rows.filter((r) =>
    !q || `${r.name} ${r.category} ${r.pkg ?? ''}`.toLowerCase().includes(q.toLowerCase())
  );
  const attention = rows.filter((r) => r.health !== 'Healthy' || r.sync !== 'Synced').length;
  return (
    <section aria-label='Platform packages' className='space-y-3'>
      <div className='flex flex-wrap items-end justify-between gap-x-4 gap-y-2'>
        <div>
          <h3 className='text-[14px] font-semibold tracking-tight text-content'>
            Platform packages
          </h3>
          <p className='text-[11.5px] text-content-subtle'>
            GitOps only: release channel → Argo CD sync → health · {rows.length}{' '}
            packages{attention ? ` · ${attention} need attention` : ''}
          </p>
        </div>
        <SearchInput value={q} onChange={setQ} placeholder='Search packages…' className='w-full sm:w-64' />
      </div>
      {!argo.length
        ? (
          <EmptyState
            compact
            title='No Argo CD applications'
            description='Argo CD returned no applications you can read.'
          />
        )
        : (
          <ul className='divide-y divide-edge-subtle overflow-hidden rounded-xl bg-surface-raised'>
            {shown.map((r) => {
              const syncTone: Tone = r.sync === 'Synced'
                ? 'done'
                : r.sync === 'OutOfSync'
                ? 'waiting'
                : 'none';
              return (
                <li
                  key={r.name}
                  className='grid gap-x-4 gap-y-1.5 px-4 py-2.5 md:grid-cols-[minmax(0,14rem)_minmax(0,1fr)]'
                >
                  <div className='min-w-0'>
                    <div className='truncate text-[13px] font-medium text-content'>{r.name}</div>
                    <div className='truncate text-[11px] text-content-subtle'>
                      {r.category}
                      {r.pkg && r.pkg !== r.name ? ` · ${r.pkg}` : ''}
                    </div>
                  </div>
                  <ol className='flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px]'>
                    <li className='flex min-w-0 items-center gap-1.5'>
                      <ToneIcon tone='done' size={12} />
                      <span className='truncate font-mono text-content-muted' title={r.source}>
                        {r.source}
                        {r.targetRevision ? `@${r.targetRevision}` : ''}
                      </span>
                    </li>
                    <li aria-hidden className='text-content-subtle'>→</li>
                    <li
                      className='flex items-center gap-1.5'
                      title={r.lastSync
                        ? `last sync ${r.lastSyncPhase ?? ''} ${relTime(r.lastSync)}`
                        : undefined}
                    >
                      <ToneIcon tone={syncTone} size={12} />
                      <span className={TONE_TEXT[syncTone]}>{r.sync}</span>
                      {r.revision
                        ? (
                          <code className='font-mono text-content-subtle'>
                            {r.revision.slice(0, 7)}
                          </code>
                        )
                        : null}
                      {r.lastSync
                        ? <span className='text-content-subtle'>{relTime(r.lastSync)}</span>
                        : null}
                    </li>
                    <li aria-hidden className='text-content-subtle'>→</li>
                    <li className='flex min-w-0 items-center gap-1.5'>
                      <ToneIcon tone={healthTone(r.health)} size={12} />
                      <span className={TONE_TEXT[healthTone(r.health)]}>{r.health}</span>
                      {r.message && r.health !== 'Healthy'
                        ? (
                          <span className='truncate text-content-subtle' title={r.message}>
                            — {r.message}
                          </span>
                        )
                        : null}
                    </li>
                  </ol>
                </li>
              );
            })}
            {!shown.length
              ? (
                <li className='px-4 py-3 text-[12px] text-content-subtle'>
                  No package matches “{q}”.
                </li>
              )
              : null}
          </ul>
        )}
    </section>
  );
}

export default DeliveryFlow;
