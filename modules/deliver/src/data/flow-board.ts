import type { gitea, harbor, kargo } from '@adhar/api-clients';
import { shaEq } from './commit-journey.ts';
import {
  type AppSummary,
  type CommitTrace,
  type EnvView,
  type FlowApp,
  latestRun,
  type LeadTimeBreakdown,
  looksLikeSha,
  type RunView,
  type Tone,
} from './value-stream.ts';

/**
 * Pure logic for the Delivery Flow's two list views and its lookup box
 * (tested in `flow-board_test.ts`):
 *
 *  - the **all applications** board — one row per app: where it is, what is
 *    holding it, what each environment runs;
 *  - the **changes** table of one app — each recent commit and how far it got;
 *  - resolving what someone pasted (a SHA, an image tag or digest, a pull
 *    request number) to the commit to follow;
 *  - the rail's arrow-key movement and the CSV exports.
 */

/* ─────────── all applications ─────────── */

export type BoardState = 'attention' | 'progress' | 'clear' | 'idle';

export interface BoardEnv {
  name: string;
  tone: Tone;
  /** Argo CD health word, or what is known instead. */
  status: string;
  /** The build the environment runs: a short commit, or the image tag as it is. */
  version?: string;
}

export interface BoardRow {
  key: string;
  name: string;
  project: string;
  displayName?: string;
  state: BoardState;
  health: AppSummary['health'];
  furthestLabel: string;
  /** What is holding the app, or what it is doing — empty when there is nothing to say. */
  reason: string;
  build?: { state: RunView['state']; at?: string; commit?: string; name: string; namespace: string };
  envs: BoardEnv[];
}

export const BOARD_STATE_LABEL: Record<BoardState, string> = {
  attention: 'Needs attention',
  progress: 'In progress',
  clear: 'Clear',
  idle: 'Not started',
};

/** A commit-SHA tag is shortened to seven characters; any other tag is shown as it is. */
export function shortVersion(tag: string | undefined): string | undefined {
  if (!tag) return undefined;
  return looksLikeSha(tag) ? tag.slice(0, 7) : tag;
}

function envTone(health: string | undefined): Tone {
  return health === 'Healthy'
    ? 'done'
    : health === 'Progressing'
    ? 'running'
    : health === 'Degraded' || health === 'Missing'
    ? 'failed'
    : health === 'Suspended'
    ? 'waiting'
    : 'none';
}

export function boardEnv(e: EnvView): BoardEnv {
  const health = e.argoApp?.status.health.status;
  const version = shortVersion(e.freight?.images?.[0]?.tag);
  return {
    name: e.name,
    tone: e.argoApp ? envTone(health) : 'none',
    status: e.argoApp ? (health ?? 'Unknown') : version ? 'Promoted' : 'Not deployed',
    ...(version ? { version } : {}),
  };
}

export function boardRow(
  app: FlowApp,
  c: { envs: readonly EnvView[]; runs: readonly RunView[]; freight: readonly kargo.Freight[]; summary: AppSummary },
): BoardRow {
  const run = latestRun(c.runs);
  const envs = c.envs.map(boardEnv);
  const degraded = envs.filter((e) => e.tone === 'failed').map((e) => e.name);
  let state: BoardState;
  let reason = '';
  if (run?.state === 'failed') {
    state = 'attention';
    // Tekton's bare "Failed" adds nothing to "Build failed".
    reason = `Build failed${run.reason && !/^failed$/i.test(run.reason) ? ` — ${run.reason}` : ''}`;
  } else if (run?.gate === 'failed' || run?.gate === 'rejected') {
    state = 'attention';
    reason = run.gate === 'rejected' ? 'Scan findings were rejected in review' : 'Scan gate failed';
  } else if (run?.gate === 'awaiting') {
    state = 'attention';
    reason = 'Scan findings are waiting for a review decision';
  } else if (degraded.length) {
    state = 'attention';
    reason = `Unhealthy in ${degraded.join(', ')}`;
  } else if (run?.state === 'running' || run?.state === 'pending') {
    state = 'progress';
    reason = run.state === 'running' ? 'Building now' : 'Build is queued';
  } else if (envs.some((e) => e.tone === 'running')) {
    state = 'progress';
    reason = `Rolling out in ${envs.filter((e) => e.tone === 'running').map((e) => e.name).join(', ')}`;
  } else if (c.summary.furthest === 'nothing' || c.summary.furthest === 'code') {
    state = 'idle';
    reason = c.summary.furthest === 'code' ? 'Has a repository, nothing built yet' : 'Nothing built or deployed yet';
  } else {
    state = 'clear';
    const last = envs[envs.length - 1];
    const behind = last && !last.version && envs.some((e) => e.version);
    reason = behind ? `Not yet in ${last.name}` : '';
  }
  return {
    key: app.key,
    name: app.name,
    project: app.project,
    ...(app.displayName ? { displayName: app.displayName } : {}),
    state,
    health: c.summary.health,
    furthestLabel: c.summary.furthestLabel,
    reason,
    ...(run
      ? {
        build: {
          state: run.state,
          at: run.completedAt ?? run.startedAt ?? run.createdAt,
          commit: run.commit,
          name: run.name,
          namespace: run.namespace,
        },
      }
      : {}),
    envs,
  };
}

const STATE_ORDER: Record<BoardState, number> = { attention: 0, progress: 1, clear: 2, idle: 3 };

/** Rows that match, the ones needing attention first, then by name. */
export function filterBoard(rows: readonly BoardRow[], f: { q?: string; state?: BoardState | 'all' }): BoardRow[] {
  const terms = (f.q ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  return rows
    .filter((r) => !f.state || f.state === 'all' || r.state === f.state)
    .filter((r) => {
      if (!terms.length) return true;
      const hay = [r.name, r.project, r.displayName ?? '', r.reason, r.furthestLabel, r.build?.commit ?? '', ...r.envs.map((e) => `${e.name} ${e.version ?? ''}`)]
        .join('\n').toLowerCase();
      return terms.every((t) => hay.includes(t));
    })
    .sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || a.name.localeCompare(b.name) || a.project.localeCompare(b.project));
}

export function boardCounts(rows: readonly BoardRow[]): Record<BoardState | 'all', number> {
  const out = { all: rows.length, attention: 0, progress: 0, clear: 0, idle: 0 };
  for (const r of rows) out[r.state]++;
  return out;
}

/** Environment names across the rows, in first-seen order (dev → test → prod as each app lists them). */
export function boardEnvNames(rows: readonly BoardRow[]): string[] {
  const out: string[] = [];
  for (const r of rows) for (const e of r.envs) if (!out.includes(e.name)) out.push(e.name);
  return out;
}

/* ─────────── changes of one app ─────────── */

export type ChangeState = 'delivered' | 'inflight' | 'failed' | 'waiting';

export const CHANGE_STATE_LABEL: Record<ChangeState, string> = {
  delivered: 'Delivered',
  inflight: 'In flight',
  failed: 'Failed or blocked',
  waiting: 'Waiting',
};

/**
 * How far one change got. `delivered` = it reached the last environment;
 * `failed` = a step failed or is blocked; `inflight` = something is running,
 * or it is part-way through the environments; `waiting` = nothing has picked
 * it up.
 */
export function changeState(t: CommitTrace, lastEnv: string | undefined): ChangeState {
  if (t.steps.some((s) => s.tone === 'failed' || s.tone === 'blocked')) return 'failed';
  if (lastEnv && t.reached.includes(lastEnv)) return 'delivered';
  if (t.steps.some((s) => s.tone === 'running')) return 'inflight';
  if (t.reached.length || t.run || t.freight) return 'inflight';
  return 'waiting';
}

/** The furthest environment a change reached, in the project's order. */
export function furthestEnv(t: CommitTrace, envs: readonly string[]): string | undefined {
  for (let i = envs.length - 1; i >= 0; i--) if (t.reached.includes(envs[i])) return envs[i];
  return undefined;
}

export function filterChanges(
  traces: readonly CommitTrace[],
  f: { q?: string; state?: ChangeState | 'all' },
  lastEnv: string | undefined,
): CommitTrace[] {
  const terms = (f.q ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  return traces.filter((t) => {
    if (f.state && f.state !== 'all' && changeState(t, lastEnv) !== f.state) return false;
    if (!terms.length) return true;
    const hay = [t.sha, t.subject ?? '', t.author ?? '', t.headline, t.run?.image ?? '', t.kind === 'config' ? 'config configuration' : ''].join('\n').toLowerCase();
    return terms.every((x) => hay.includes(x));
  });
}

export function changeCounts(traces: readonly CommitTrace[], lastEnv: string | undefined): Record<ChangeState | 'all', number> {
  const out = { all: traces.length, delivered: 0, inflight: 0, failed: 0, waiting: 0 };
  for (const t of traces) out[changeState(t, lastEnv)]++;
  return out;
}

/* ─────────── lookup ─────────── */

export interface LookupInput {
  commits: ReadonlyArray<Pick<gitea.Commit, 'sha'>>;
  pulls: ReadonlyArray<Pick<gitea.PullRequest, 'number' | 'title' | 'head'>>;
  runs: ReadonlyArray<Pick<RunView, 'commit' | 'image' | 'digest'>>;
  artifacts: ReadonlyArray<Pick<harbor.Artifact, 'digest' | 'tags'>>;
}

export type Lookup = { sha: string; via: string } | { error: string };

const tagOf = (image: string | undefined) => {
  if (!image) return undefined;
  const noDigest = image.split('@')[0];
  const i = noDigest.lastIndexOf(':');
  return i > noDigest.lastIndexOf('/') ? noDigest.slice(i + 1) : undefined;
};

/**
 * What was typed into "Find a change" → the commit to follow. Accepts a commit
 * SHA (7–40 hex), `#12` / `pr 12` (the pull request's head commit), an image
 * digest (`sha256:…`) or an image tag / full image reference — the last two
 * through the build that produced the image. Says what it could not resolve.
 */
export function resolveLookup(raw: string, i: LookupInput): Lookup {
  const q = raw.trim();
  if (!q) return { error: 'Type a commit SHA, an image tag or digest, or a pull request number.' };

  const pr = /^(?:#|pr\s*#?|pull\s*#?)(\d+)$/i.exec(q);
  if (pr) {
    const n = Number(pr[1]);
    const hit = i.pulls.find((p) => p.number === n);
    if (!hit) return { error: `Pull request #${n} is not among this repository's recent pull requests.` };
    if (!hit.head?.sha) return { error: `Pull request #${n} has no head commit recorded.` };
    return { sha: hit.head.sha.toLowerCase(), via: `pull request #${n}` };
  }

  const digest = /(sha256:[0-9a-f]{12,64})$/i.exec(q)?.[1].toLowerCase();
  if (digest) {
    const run = i.runs.find((r) => r.commit && r.digest && (r.digest === digest || r.digest.startsWith(digest)));
    if (run?.commit) return { sha: run.commit.toLowerCase(), via: 'the build that produced this digest' };
    const art = i.artifacts.find((a) => a.digest === digest || a.digest.startsWith(digest));
    const tagSha = art?.tags?.map((t) => t.name).find((t) => looksLikeSha(t));
    if (tagSha) return { sha: tagSha.toLowerCase(), via: 'the image’s commit tag' };
    return { error: 'No build of this application produced that image digest.' };
  }

  if (looksLikeSha(q)) {
    const lower = q.toLowerCase();
    const full = i.commits.find((c) => shaEq(c.sha, lower))?.sha ?? i.runs.find((r) => shaEq(r.commit, lower))?.commit;
    return { sha: (full ?? lower).toLowerCase(), via: 'commit' };
  }

  // An image tag, bare or at the end of a full reference.
  const tag = q.includes('/') || q.includes(':') ? tagOf(q) : q;
  if (tag) {
    if (looksLikeSha(tag)) return { sha: tag.toLowerCase(), via: 'the image’s commit tag' };
    const run = i.runs.find((r) => r.commit && tagOf(r.image) === tag);
    if (run?.commit) return { sha: run.commit.toLowerCase(), via: `the build that pushed tag ${tag}` };
    const art = i.artifacts.find((a) => (a.tags ?? []).some((t) => t.name === tag));
    if (art) {
      const byDigest = i.runs.find((r) => r.commit && r.digest === art.digest);
      if (byDigest?.commit) return { sha: byDigest.commit.toLowerCase(), via: `the build behind tag ${tag}` };
      const sibling = art.tags?.map((t) => t.name).find((t) => looksLikeSha(t));
      if (sibling) return { sha: sibling.toLowerCase(), via: `the commit tag next to ${tag}` };
      return { error: `Tag ${tag} exists in the registry, but no build records the commit it came from.` };
    }
    return { error: `Nothing of this application is tagged ${tag}.` };
  }
  return { error: `“${q}” is not a commit SHA, an image tag or digest, or a pull request number.` };
}

/* ─────────── rail keyboard ─────────── */

/** The stage index an arrow / Home / End key moves to; `undefined` when the key is not a movement. */
export function railMove(key: string, index: number, count: number): number | undefined {
  if (count <= 0) return undefined;
  switch (key) {
    case 'ArrowRight':
    case 'ArrowDown':
      return Math.min(count - 1, index + 1);
    case 'ArrowLeft':
    case 'ArrowUp':
      return Math.max(0, index - 1);
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return undefined;
  }
}

/* ─────────── CSV ─────────── */

const cell = (v: unknown): string => {
  let s = v == null ? '' : String(v);
  // A cell a spreadsheet would run as a formula is written as text.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function toCsv(rows: ReadonlyArray<ReadonlyArray<unknown>>): string {
  return `\uFEFF${rows.map((r) => r.map(cell).join(',')).join('\r\n')}`;
}

export function boardCsv(rows: readonly BoardRow[]): string {
  const envs = boardEnvNames(rows);
  return toCsv([
    ['Application', 'Project', 'State', 'Health', 'Furthest', 'What is happening', 'Last build', 'Last build at', 'Last build commit', ...envs.flatMap((e) => [`${e} status`, `${e} version`])],
    ...rows.map((r) => [
      r.name,
      r.project,
      BOARD_STATE_LABEL[r.state],
      r.health,
      r.furthestLabel,
      r.reason,
      r.build?.state ?? '',
      r.build?.at ?? '',
      r.build?.commit ?? '',
      ...envs.flatMap((e) => {
        const x = r.envs.find((v) => v.name === e);
        return [x?.status ?? '', x?.version ?? ''];
      }),
    ]),
  ]);
}

export function changesCsv(traces: readonly CommitTrace[], envs: readonly string[], lead?: LeadTimeBreakdown): string {
  const last = envs[envs.length - 1];
  const leadBy = new Map((lead?.changes ?? []).map((c) => [c.sha, c]));
  const segs = lead?.segments ?? [];
  return toCsv([
    ['Commit', 'Subject', 'Author', 'Committed at', 'Kind', 'State', 'Where it is', 'Furthest environment', ...envs.map((e) => `Reached ${e} at`), ...segs.map((s) => `${s.label} (s)`), `Commit to ${last ?? 'last environment'} (s)`],
    ...traces.map((t) => {
      const l = leadBy.get(t.sha);
      return [
        t.sha,
        t.subject ?? '',
        t.author ?? '',
        t.committedAt ?? '',
        t.kind,
        CHANGE_STATE_LABEL[changeState(t, last)],
        t.headline,
        furthestEnv(t, envs) ?? '',
        ...envs.map((e) => (t.reached.includes(e) ? t.steps.find((s) => s.id === `env:${e}`)?.at ?? '' : '')),
        ...segs.map((s) => (l?.seconds[s.id] != null ? Math.round(l.seconds[s.id]) : '')),
        l?.totalSec != null ? Math.round(l.totalSec) : '',
      ];
    }),
  ]);
}
