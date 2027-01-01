import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { gitea, type k8s } from '@adhar/api-clients';
import { useLiveToolPoll } from '@adhar/shell-ui';
import { useCRD } from './k8s.ts';
import { harborClient, k8sClient, kargoClient, kargoWatch } from './delivery.ts';
import { useWatchSignal } from './live.ts';
import { APPLICATION_XR_WATCH, PROJECT_XR_WATCH } from './project-environments.ts';
import { type AppXR, CONTROL_PLANE_NS } from './value-stream.ts';

/**
 * Data layer for the **Delivery Flow** value-stream view (see
 * `value-stream.ts` for the model). Every hook errors honestly — no fake
 * fallbacks — and the view turns each source's error into that stage's own
 * "forbidden" / "unreachable" / "not installed" state.
 *
 *  - Gitea (Code + Pull request) via the BFF tool proxy.
 *  - Tekton PipelineRuns (Build + Scan gate) — the app-ci trigger creates
 *    them in `adhar-system`, labelled `adhar.io/app=<app>`.
 *  - Harbor artifacts (Image, signatures).
 *  - Kargo warehouses / freight / stages / promotions (cluster-wide).
 *  - Application + Project XRs (`platform.adhar.io`) — the app list and the
 *    control plane's own reasons when nothing is deployed.
 */

export const giteaClient = gitea.GiteaClient.auto({ tool: 'gitea' });

/** Tool REST data with no watch: the BFF checks it once a minute and pushes only on change. */
const TOOL_POLL_MS = 60_000;

export type CRDObject = k8s.Generic;

export const FLOW_GVRS = {
  tektonPipelineRuns: {
    group: 'tekton.dev',
    version: 'v1',
    resource: 'pipelineruns',
    namespaced: true,
  },
  applications: {
    group: 'platform.adhar.io',
    version: 'v1alpha1',
    resource: 'applications',
    namespaced: true,
  },
  projects: {
    group: 'platform.adhar.io',
    version: 'v1alpha1',
    resource: 'projects',
    namespaced: true,
  },
} as const satisfies Record<string, k8s.GVR>;

/* ─────────── Gitea ─────────── */

/** The repositories of several Gitea organisations, and which of them could not be read. */
export interface RepoListing {
  repos: gitea.Repo[];
  /** Organisations whose list failed (a missing organisation is not a failure — it holds nothing). */
  unread: Array<{ owner: string; status?: number; message?: string }>;
}

/**
 * Repositories of every organisation an application may be built from: the
 * tenancy organisation AND each project's own (a project created since
 * 2026-12-31 keeps its repositories in a Gitea organisation named after it —
 * listing only the tenancy organisation found none of them).
 */
export function useGiteaRepos(owners: readonly string[], enabled = true) {
  const key = [...owners].sort().join(',');
  return useQuery({
    queryKey: ['flow', 'gitea', 'repos', key],
    queryFn: async (): Promise<RepoListing> => {
      const list = key ? key.split(',') : [];
      const settled = await Promise.allSettled(list.map((o) => giteaClient.listRepos(o)));
      const out: RepoListing = { repos: [], unread: [] };
      let firstError: unknown;
      settled.forEach((r, i) => {
        if (r.status === 'fulfilled') return void out.repos.push(...r.value);
        const status = (r.reason as { status?: number } | null)?.status;
        // No such organisation: the owner is a user, or the project shares its organisation's.
        if (status === 404) return;
        firstError ??= r.reason;
        out.unread.push({ owner: list[i], status, message: r.reason instanceof Error ? r.reason.message : undefined });
      });
      // Nothing could be read at all: that is Gitea's state, not a list of empty organisations.
      if (list.length && out.unread.length === list.length) throw firstError;
      return out;
    },
    enabled: enabled && Boolean(key),
    // The repo list only changes when an app is created; read once per visit.
    staleTime: 5 * 60_000,
    placeholderData: keepPreviousData,
    retry: false,
  });
}

/**
 * One repository by its exact `owner/name` — for a source that names an owner
 * whose list does not hold it (a user's own repository, an unlisted
 * organisation). `null` when Gitea says there is none.
 */
export function useGiteaRepo(owner?: string, name?: string, enabled = true) {
  return useQuery({
    queryKey: ['flow', 'gitea', 'repo', owner, name],
    queryFn: async () => {
      try {
        return await giteaClient.getRepo(owner!, name!);
      } catch (err) {
        if ((err as { status?: number } | null)?.status === 404) return null;
        throw err;
      }
    },
    enabled: enabled && Boolean(owner && name),
    staleTime: 5 * 60_000,
    retry: false,
  });
}

export function useGiteaCommits(owner?: string, repo?: string, ref?: string, limit = 30) {
  const on = Boolean(owner && repo);
  const queryKey = ['flow', 'gitea', 'commits', owner, repo, ref, limit];
  // Change signal = the head commit of the branch (one tiny read, BFF-side).
  const signal = on
    ? `/api/v1/repos/${owner}/${repo}/commits?limit=1&stat=false&files=false&verification=false${ref ? `&sha=${encodeURIComponent(ref)}` : ''}`
    : '';
  return useQuery({
    queryKey,
    queryFn: () => giteaClient.listCommits(owner!, repo!, ref, limit),
    enabled: on,
    refetchInterval: useLiveToolPoll('gitea', signal, TOOL_POLL_MS, [queryKey], { enabled: on }),
    placeholderData: keepPreviousData,
    retry: false,
  });
}

export function useGiteaPulls(owner?: string, repo?: string) {
  const on = Boolean(owner && repo);
  const queryKey = ['flow', 'gitea', 'pulls', owner, repo];
  // Most recently updated PRs — any open / merge / new push moves this page.
  const signal = on ? `/api/v1/repos/${owner}/${repo}/pulls?state=all&sort=recentupdate&limit=5` : '';
  return useQuery({
    queryKey,
    queryFn: () => giteaClient.listPullRequests(owner!, repo!, 'all'),
    enabled: on,
    refetchInterval: useLiveToolPoll('gitea', signal, TOOL_POLL_MS, [queryKey], { enabled: on }),
    placeholderData: keepPreviousData,
    retry: false,
  });
}

/* ─────────── Tekton ─────────── */

/** PipelineRuns in the CI namespace (where the app-ci EventListener creates them). */
export function useCiRuns() {
  return useCRD(FLOW_GVRS.tektonPipelineRuns, CONTROL_PLANE_NS);
}

/* ─────────── control plane XRs ─────────── */

/** Application XRs. Errors propagate (403 / 404 are states the view reports). */
export function useApplicationXRs() {
  return useQuery({
    queryKey: ['flow', 'xr', 'applications'],
    queryFn: async () =>
      (await k8sClient.listGeneric(
        undefined,
        FLOW_GVRS.applications,
        CONTROL_PLANE_NS,
      )) as unknown as AppXR[],
    refetchInterval: useWatchSignal(APPLICATION_XR_WATCH, [['flow', 'xr', 'applications']]),
    placeholderData: keepPreviousData,
    retry: false,
  });
}

export function useProjectXRs() {
  return useQuery({
    queryKey: ['flow', 'xr', 'projects'],
    queryFn: async () =>
      (await k8sClient.listGeneric(
        undefined,
        FLOW_GVRS.projects,
        CONTROL_PLANE_NS,
      )) as unknown as Array<
        {
          metadata: { name: string; labels?: Record<string, string> };
          spec?: Record<string, unknown>;
          status?: Record<string, unknown>;
        }
      >,
    refetchInterval: useWatchSignal(PROJECT_XR_WATCH, [['flow', 'xr', 'projects']]),
    placeholderData: keepPreviousData,
    retry: false,
  });
}

/* ─────────── Kargo + Harbor ─────────── */

/** Every Warehouse the user can see (each app's is `<project>/<app>`). */
export function useAllWarehouses() {
  return useQuery({
    queryKey: ['kargo', 'warehouses', '*all*'],
    queryFn: () => kargoClient.listWarehouses(''),
    refetchInterval: useWatchSignal(kargoWatch('warehouses'), [['kargo', 'warehouses']]),
    placeholderData: keepPreviousData,
    retry: false,
  });
}

/** Artifacts of one Harbor repository (`<project>/<path>`), with accessories (signatures). */
export function useImageArtifacts(repo?: string) {
  const slash = repo?.indexOf('/') ?? -1;
  const project = slash > 0 ? repo!.slice(0, slash) : '';
  const path = slash > 0 ? repo!.slice(slash + 1) : '';
  const queryKey = ['flow', 'harbor', 'artifacts', project, path];
  // Newest artifact (with its accessories) is the change signal: a push, a
  // signature or a finished scan all show up on it.
  const signal = project && path
    ? `/api/v2.0/projects/${encodeURIComponent(project)}/repositories/${encodeURIComponent(encodeURIComponent(path))}/artifacts?page_size=3&sort=-push_time&with_tag=true&with_scan_overview=true&with_signature=true&with_accessory=true`
    : '';
  return useQuery({
    queryKey,
    queryFn: () => harborClient.listArtifacts(project, path),
    enabled: Boolean(project && path),
    refetchInterval: useLiveToolPoll('harbor', signal, TOOL_POLL_MS, [queryKey], { enabled: Boolean(project && path) }),
    placeholderData: keepPreviousData,
    retry: false,
  });
}
