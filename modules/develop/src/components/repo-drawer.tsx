import { useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { createPortal } from 'react-dom';
import {
  Button,
  Card,
  CardBody,
  CardHeader,
  Checkbox,
  EmptyState,
  Field,
  Markdown,
  Input,
  Modal,
  Select,
  StatusBadge,
  Tabs,
  Textarea,
  useGiteaOrg,
  useToast,
  useToolPublicUrl,
  DrawerWidenButton,
  useDrawerWidth,
  useOverlayDismiss,
  segmentClass,
  segmentedTrackClass,
} from '@adhar/shell-ui';
import { dirOf, resolveReadmeImage } from '../data/readme-assets.ts';
import { readmeHtmlToMarkdown } from '../data/readme-html.ts';
import { cn, formatRelative } from '@adhar/utils';
import { gitea } from '@adhar/api-clients';
import {
  useAddCollaborator,
  useBranchProtections,
  useBranches,
  useCollaborators,
  useCommits,
  useCreateBranch,
  useCreateRelease,
  useCreateTag,
  useCreateWebhook,
  useDeleteBranch,
  useDeleteRelease,
  useDeleteRepo,
  useDeleteTag,
  useDeleteWebhook,
  useIssues,
  pullRequestsBlocked,
  useProtectBranch,
  usePullRequests,
  useReadme,
  useReleases,
  useRemoveCollaborator,
  useRepoLanguages,
  useRepoTopics,
  useSetTopics,
  useTags,
  useTestWebhook,
  useUnprotectBranch,
  useUpdateRepo,
  useUpdateWebhook,
  useUserSearch,
  useWebhooks,
} from '../data/git.ts';
import { RepoMark } from './repo-picker.tsx';
import { FileBrowser } from './file-browser.tsx';
import { CloudEnvLaunch } from './cloud-env-launch.tsx'
import { NewIssueModal, NewPullModal } from './tracker-modals.tsx';
import { itemRef, useGoDevelop, useInAppClick } from '../data/nav.ts';
import { Avatar, DiffStat, GiteaError, IconArrowRight, IconCommit, IssueStateIcon, LabelPill, ListSkeleton, MenuItem, MoreMenu, prState, PrStateIcon, SwapFrame } from './list-kit.tsx';
import { copy, fmtKb, IconBranch, IconClose, IconCopy, IconExternal, IconPlus, IconShield, IconTag, IconTrash, IconWebhook, langColor, RepoBadges } from './repo-bits.tsx';
import { safeExternalUrl } from '../data/safe-url.ts';
import { installHint, type LibrarySpec, libraryOf } from '../data/library-releases.ts';
import { useLibraryReleases } from '../data/library-releases-query.ts';

export type TabId = 'overview' | 'files' | 'branches' | 'commits' | 'pulls' | 'issues' | 'releases' | 'people' | 'hooks' | 'settings';
const TAB_IDS: TabId[] = ['overview', 'files', 'branches', 'commits', 'pulls', 'issues', 'releases', 'people', 'hooks', 'settings'];

/**
 * Right-hand repository drawer — every Gitea management surface for one repo
 * behind tabs. Mutations toast; nothing is rendered inline as status text.
 */
export function RepoDrawer({ repo: r, onClose, onDeleted, tab: tabProp, onTab }: {
  repo: gitea.Repo;
  onClose(): void;
  onDeleted(): void;
  /** Controlled tab — the Repositories page keeps it in `?tab=`. */
  tab?: string;
  onTab?(t: TabId): void;
}) {
  const width = useDrawerWidth('develop.repo', { base: 'max-w-4xl' });
  const [tabState, setTabState] = useState<TabId>('overview');
  const tab = (tabProp && TAB_IDS.includes(tabProp as TabId) ? tabProp : tabState) as TabId;
  const setTab = (t: TabId) => {
    setTabState(t);
    onTab?.(t);
  };
  // Tab badges must not cost a request each: opening the drawer used to fire
  // six list calls just for the counts, and the README (what the user is
  // looking at) queued behind them. PR / issue / release counts come off the
  // repository itself; branches, people and webhooks show once their tab (or
  // a hover prefetch) has loaded them.
  const prs = usePullRequests(r.open_pr_counter === undefined ? r.name : undefined, 'open');
  const branches = useBranches(r.name, { enabled: false });
  const hooks = useWebhooks(r.name, false);
  const people = useCollaborators(r.name, false);
  const releases = useReleases(r.release_counter === undefined ? r.name : undefined);
  const prCount = r.open_pr_counter ?? prs.data?.length ?? 0;
  const issueCount = r.open_issues_count;
  // adhar-kit / adhar-ui release to Nexus, not to Gitea (library-releases.ts).
  const library = libraryOf(r);
  const published = useLibraryReleases(library);
  const releaseCount = (r.release_counter ?? releases.data?.length ?? 0) || (published.data?.length ?? 0);
  const toast = useToast();

  // Esc via the shared overlay stack: only the topmost overlay closes, and the page behind stops scrolling.
  useOverlayDismiss(true, onClose);

  if (typeof document === 'undefined') return null;

  const cloneUrl = r.clone_url ?? `${r.html_url}.git`;

  return createPortal(
    <div className='fixed inset-0 z-[60] flex justify-end' role='dialog' aria-modal='true'>
      <button type='button' aria-label='Close' className='absolute inset-0 bg-scrim/40 backdrop-blur-[2px]' onClick={onClose} />
      <aside className={cn('relative flex h-full w-full flex-col overflow-hidden border-l border-edge-default bg-surface-canvas shadow-xl', width.className)}>
        <header className='flex shrink-0 flex-wrap items-start justify-between gap-x-4 gap-y-3 border-b border-edge-default bg-surface-raised px-4 py-4 sm:px-6'>
          <div className='flex min-w-0 items-start gap-3'>
            <RepoMark name={r.name} />
            <div className='min-w-0'>
              <div className='flex flex-wrap items-center gap-1.5'>
                <h2 className='truncate text-lg font-semibold tracking-tight text-content'>{r.full_name}</h2>
                <RepoBadges repo={r} />
              </div>
              <div className='mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-content-muted'>
                <span className='font-mono'>{r.default_branch}</span>
                {r.language ? <span className='flex items-center gap-1'><i className='h-2 w-2 rounded-full' style={{ background: langColor(r.language) }} />{r.language}</span> : null}
                <span title={r.updated_at}>updated {formatRelative(r.updated_at)}</span>
                {r.created_at ? <span title={r.created_at}>created {formatRelative(r.created_at)}</span> : null}
                {r.size !== undefined ? <span>{fmtKb(r.size)}</span> : null}
              </div>
            </div>
          </div>
          <div className='flex w-full shrink-0 items-center gap-1.5 sm:w-auto'>
            <CloudEnvLaunch repo={gitea.repoShortName(r.name)} cloneUrl={cloneUrl} />
            <Button size='sm' variant='secondary' onClick={() => copy(cloneUrl, toast)} title={cloneUrl}>
              <IconCopy /> Clone
            </Button>
            <a
              href={r.html_url}
              target='_blank'
              rel='noopener noreferrer'
              className='inline-flex h-8 items-center gap-1.5 rounded-md border border-edge-default bg-surface-raised px-2.5 text-sm font-medium text-content shadow-xs transition-colors hover:border-edge-strong hover:bg-surface-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/50'
            >
              Gitea <IconExternal />
            </a>
            <DrawerWidenButton wide={width.wide} onToggle={width.toggle} />
            <button type='button' onClick={onClose} aria-label='Close' className='ml-auto flex h-8 w-8 items-center justify-center rounded-md text-content-subtle hover:bg-surface-sunken hover:text-content'>
              <IconClose />
            </button>
          </div>
        </header>

        {/* The tab row stays put and the panel under it scrolls. Files is the
            exception: it runs edge to edge and its two panes scroll on their
            own, so the tree and the file use all the height there is. */}
        <div className='min-h-0 flex-1 overflow-y-auto px-4 pt-4 sm:px-6'>
          <Tabs<TabId>
            ariaLabel='Repository'
            className='flex h-full flex-col space-y-0'
            panelClassName={cn('-mx-4 min-h-0 flex-1 sm:-mx-6', tab === 'files' ? 'overflow-hidden' : 'overflow-y-auto px-4 py-4 sm:px-6')}
            value={tab}
            onChange={setTab}
            tabs={[
              { id: 'overview', label: 'Overview' },
              { id: 'files', label: 'Files' },
              { id: 'branches', label: 'Branches', badge: branches.data?.length ? { kind: 'unknown', value: branches.data.length } : undefined },
              { id: 'commits', label: 'Commits' },
              { id: 'pulls', label: 'PRs', badge: prCount ? { kind: 'info', value: prCount } : undefined },
              { id: 'issues', label: 'Issues', badge: issueCount ? { kind: 'degraded', value: issueCount } : undefined },
              { id: 'releases', label: 'Releases', badge: releaseCount ? { kind: 'unknown', value: releaseCount } : undefined },
              { id: 'people', label: 'People', badge: people.data?.length ? { kind: 'unknown', value: people.data.length } : undefined },
              { id: 'hooks', label: 'Webhooks', badge: hooks.data?.length ? { kind: 'unknown', value: hooks.data.length } : undefined },
              { id: 'settings', label: 'Settings' },
            ]}
          >
            {(active) => (
              <>
                {active === 'overview' && <OverviewTab repo={r} prs={prCount} onGo={setTab} />}
                {active === 'files' && <FileBrowser repo={r} />}
                {active === 'branches' && <BranchesTab repo={r} />}
                {active === 'commits' && <CommitsTab repo={r} />}
                {active === 'pulls' && <PullsTab repo={r} />}
                {active === 'issues' && <IssuesTab repo={r} />}
                {active === 'releases' && <ReleasesTab repo={r} />}
                {active === 'people' && <PeopleTab repo={r} />}
                {active === 'hooks' && <HooksTab repo={r} />}
                {active === 'settings' && <SettingsTab repo={r} onDeleted={onDeleted} />}
              </>
            )}
          </Tabs>
        </div>
      </aside>
    </div>,
    document.body,
  );
}

/* ─────────── helpers ─────────── */

function useAct() {
  const toast = useToast();
  return async (label: string, fn: () => Promise<unknown>, after?: () => void) => {
    try {
      await fn();
      toast.success(label);
      after?.();
    } catch (e) {
      toast.error(label, { description: e instanceof Error ? e.message : String(e) });
    }
  };
}

function FullView({ onClick, label = 'Open full view' }: { onClick(): void; label?: string }) {
  return <Button size='sm' variant='ghost' onClick={onClick}>{label} <IconArrowRight /></Button>;
}

/** A row in a drawer list: full width of its card, the same rhythm in every tab. */
const ROW = 'flex items-center gap-3 px-5 py-3 text-sm';
/** The row's main line when it opens something. */
const ROW_LINK = 'block max-w-full truncate text-left font-medium text-content hover:text-brand-700 hover:underline focus-visible:outline-none focus-visible:underline dark:hover:text-brand-300';
/** The quiet second line of a row. */
const ROW_META = 'mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-content-muted';
const CODE = 'rounded bg-surface-sunken px-1.5 py-0.5 font-mono text-[11px] text-content-muted';

/** The icon at the start of a row, in a fixed box so every row's text starts at the same place. */
function RowIcon({ children }: { children: React.ReactNode }) {
  return <span aria-hidden className='flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-surface-sunken text-content-muted [&_svg]:h-4 [&_svg]:w-4'>{children}</span>;
}

/** A quiet bin button; it turns red only under the pointer. */
function DeleteButton({ label, onClick }: { label: string; onClick(): void }) {
  return (
    <Button size='sm' variant='ghost' className='w-8 px-0 hover:bg-rose-50 hover:text-rose-700 dark:hover:bg-rose-500/10 dark:hover:text-rose-300' aria-label={label} title={label} onClick={onClick}>
      <IconTrash />
    </Button>
  );
}

/**
 * A drawer card. While `loading`, the count is a skeleton chip (the body shows
 * row skeletons). `flush` is for lists: the rows run the card's full width.
 */
function Section({ title, count, loading, actions, flush = false, children }: { title: React.ReactNode; count?: number; loading?: boolean; actions?: React.ReactNode; flush?: boolean; children: React.ReactNode }) {
  return (
    <Card>
      <CardHeader className='flex min-h-13 flex-wrap items-center justify-between gap-x-3 gap-y-2 py-2'>
        <div className='flex items-center gap-2 text-sm font-semibold text-content'>
          {title}
          {loading
            ? <span aria-hidden className='skeleton-shimmer inline-block h-5 w-6 rounded-md' />
            : count !== undefined
            ? <span className='rounded-md bg-surface-sunken px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-content-muted'>{count}</span>
            : null}
        </div>
        {actions ? <div className='flex flex-wrap items-center gap-2'>{actions}</div> : null}
      </CardHeader>
      {flush ? children : <CardBody>{children}</CardBody>}
    </Card>
  );
}

function Tile({ label, value, onClick }: { label: string; value: string | number; onClick?(): void }) {
  const Tag = onClick ? 'button' : 'div';
  return (
    <Tag
      type={onClick ? 'button' : undefined}
      onClick={onClick}
      className={cn('min-w-0 rounded-xl border border-edge-default bg-surface-raised px-4 py-3 text-left', onClick && 'card-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40')}
    >
      <div className='truncate text-xs font-medium text-content-muted'>{label}</div>
      <div className='mt-1 truncate text-xl font-semibold leading-tight tracking-tight tabular-nums text-content'>{value}</div>
    </Tag>
  );
}

/**
 * The body of a drawer list: skeleton rows on first load, an honest Gitea
 * error with retry, then the content — dimmed under a progress bar while a
 * switch (state, branch) loads over the previous list.
 */
function ListBody({ q, what, rows = 4, children }: {
  q: { isLoading: boolean; isError: boolean; error: unknown; data?: unknown; isPlaceholderData?: boolean; isFetching: boolean; refetch(): unknown };
  what: string;
  rows?: number;
  children: React.ReactNode;
}) {
  if (q.isLoading) {
    return (
      <div role='status' aria-busy='true' aria-label={`Loading ${what}`}>
        <ListSkeleton rows={rows} />
      </div>
    );
  }
  if (q.isError && !q.data) return <div className='p-4'><GiteaError compact what={what} error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} /></div>;
  return <SwapFrame pending={!!q.isPlaceholderData}>{children}</SwapFrame>;
}

/* ─────────── overview ─────────── */

function OverviewTab({ repo: r, prs, onGo }: { repo: gitea.Repo; prs: number; onGo(t: TabId): void }) {
  const langs = useRepoLanguages(r.name);
  const topics = useRepoTopics(r.name);
  const org = useGiteaOrg();
  const readme = useReadme(r.name, r.default_branch);
  const setTopics = useSetTopics();
  const act = useAct();
  const toast = useToast();
  const [editingTopics, setEditingTopics] = useState<string | null>(null);

  const langTotal = Object.values(langs.data ?? {}).reduce((s, n) => s + n, 0);
  const langRows = Object.entries(langs.data ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 6);

  return (
    <div className='space-y-4'>
      <div className='grid grid-cols-2 gap-3 sm:grid-cols-4'>
        <Tile label='Open issues' value={r.open_issues_count} onClick={() => onGo('issues')} />
        <Tile label='Open PRs' value={prs} onClick={() => onGo('pulls')} />
        <Tile label='Releases' value={r.release_counter ?? '—'} onClick={() => onGo('releases')} />
        <Tile label='Stars / forks / watchers' value={`${r.stars_count} / ${r.forks_count} / ${r.watchers_count ?? 0}`} />
      </div>

      <div className='grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_280px] lg:items-start'>
        <Section title={readme.data ? readme.data.path : 'README'}>
          {readme.isLoading
            ? (
              <div role='status' aria-busy='true' aria-label='Loading README' className='space-y-2.5'>
                <span className='skeleton-shimmer block h-5 w-1/3 rounded' />
                {['92%', '86%', '74%', '0', '88%', '64%', '0', '40%', '82%'].map((w, i) =>
                  w === '0' ? <span key={i} className='block h-1.5' /> : <span key={i} className='skeleton-shimmer block h-3 rounded' style={{ width: w, animationDelay: `${i * 50}ms` }} />
                )}
              </div>
            )
            : readme.isError && !readme.data
            ? <GiteaError compact what='the README' error={readme.error} onRetry={() => readme.refetch()} retrying={readme.isFetching} />
            : readme.data
            ? (
              <Markdown
                text={readmeHtmlToMarkdown(readme.data.text)}
                className='text-[13px] leading-relaxed'
                images='show'
                resolveSrc={(src) =>
                  resolveReadmeImage(src, {
                    owner: gitea.parseRepoAddress(r.name, org).owner,
                    repo: gitea.repoShortName(r.name),
                    ref: r.default_branch,
                    dir: dirOf(readme.data!.path),
                  })}
              />
            )
            : (
              <EmptyState
                bare
                compact
                title='No README'
                description={r.empty ? 'The repository is empty — push a first commit to get started.' : 'Add a README.md at the repo root to show it here.'}
                action={<Button size='sm' variant='secondary' onClick={() => onGo('files')}>Browse files</Button>}
              />
            )}
        </Section>

        <div className='space-y-4'>
          <Section
            title='Topics'
            actions={editingTopics === null ? <Button size='sm' variant='ghost' onClick={() => setEditingTopics((topics.data ?? []).join(', '))}>Edit</Button> : null}
          >
            {editingTopics !== null
              ? (
                <div className='space-y-2'>
                  <Textarea rows={3} value={editingTopics} onChange={(e) => setEditingTopics(e.target.value)} placeholder='comma, separated, topics' />
                  <p className='text-xs text-content-subtle'>Lowercase, up to 25 topics, 35 characters each.</p>
                  <div className='flex justify-end gap-2'>
                    <Button size='sm' variant='secondary' onClick={() => setEditingTopics(null)}>Cancel</Button>
                    <Button
                      size='sm'
                      variant='primary'
                      loading={setTopics.isPending}
                      onClick={() => {
                        const list = [...new Set(editingTopics.split(/[,\s]+/).map((t) => t.trim().toLowerCase()).filter(Boolean))].slice(0, 25);
                        act('Topics updated', () => setTopics.mutateAsync({ repo: r.name, topics: list }), () => setEditingTopics(null));
                      }}
                    >
                      Save
                    </Button>
                  </div>
                  
                </div>
              )
              : topics.isLoading
              ? (
                <div aria-hidden className='flex flex-wrap gap-1'>
                  {[56, 72, 48].map((w, i) => <span key={i} className='skeleton-shimmer block h-5 rounded-full' style={{ width: w }} />)}
                </div>
              )
              : (topics.data?.length
                ? (
                  <div className='flex flex-wrap gap-1.5'>
                    {topics.data.map((t) => <span key={t} className='max-w-full truncate rounded-full bg-brand-500/10 px-2.5 py-0.5 text-xs font-medium text-brand-700 dark:text-brand-300'>{t}</span>)}
                  </div>
                )
                : <p className='text-sm text-content-muted'>No topics yet.</p>)}
          </Section>

          <Section title='Languages'>
            {langs.isLoading
              ? (
                <div role='status' aria-busy='true' aria-label='Loading languages' className='space-y-2'>
                  <span className='skeleton-shimmer block h-2 w-full rounded-full' />
                  {[70, 52, 38].map((w, i) => <span key={i} className='skeleton-shimmer block h-2.5 rounded' style={{ width: `${w}%` }} />)}
                </div>
              )
              : langRows.length
              ? (
                <div className='space-y-3'>
                  <div className='flex h-2 gap-0.5 overflow-hidden rounded-full bg-surface-sunken'>
                    {langRows.map(([l, n]) => <div key={l} style={{ width: `${(n / langTotal) * 100}%`, background: langColor(l) }} title={l} />)}
                  </div>
                  <ul className='space-y-1.5'>
                    {langRows.map(([l, n]) => (
                      <li key={l} className='flex items-center gap-2 text-xs'>
                        <i className='h-2 w-2 rounded-full' style={{ background: langColor(l) }} />
                        <span className='text-content'>{l}</span>
                        <span className='ml-auto tabular-nums text-content-muted'>{((n / langTotal) * 100).toFixed(1)}%</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )
              : <p className='text-sm text-content-muted'>No language data.</p>}
          </Section>

          <Section title='Clone'>
            <div className='space-y-3'>
              <CloneRow label='HTTPS' value={r.clone_url ?? `${r.html_url}.git`} onCopy={(v) => copy(v, toast)} />
              {r.ssh_url ? <CloneRow label='SSH' value={r.ssh_url} onCopy={(v) => copy(v, toast)} /> : null}
            </div>
            {safeExternalUrl(r.website) ? <a href={safeExternalUrl(r.website)} target='_blank' rel='noopener noreferrer' className='mt-3 block truncate text-xs text-brand-700 hover:underline dark:text-brand-300'>{r.website}</a> : null}
          </Section>
        </div>
      </div>
    </div>
  );
}

function CloneRow({ label, value, onCopy }: { label: string; value: string; onCopy(v: string): void }) {
  return (
    <div>
      <div className='mb-1 text-xs font-medium text-content-muted'>{label}</div>
      <div className='flex h-8 items-center rounded-md bg-surface-sunken pl-2.5 pr-0.5'>
        <code className='min-w-0 flex-1 truncate font-mono text-[11px] text-content' title={value}>{value}</code>
        <button type='button' onClick={() => onCopy(value)} aria-label={`Copy ${label} URL`} title='Copy' className='flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-content-subtle transition-colors hover:bg-surface-raised hover:text-content'>
          <IconCopy />
        </button>
      </div>
    </div>
  );
}

/* ─────────── branches ─────────── */

function BranchesTab({ repo: r }: { repo: gitea.Repo }) {
  const branches = useBranches(r.name);
  const protections = useBranchProtections(r.name);
  const create = useCreateBranch();
  const del = useDeleteBranch();
  const protect = useProtectBranch();
  const unprotect = useUnprotectBranch();
  const update = useUpdateRepo();
  const act = useAct();
  const [newName, setNewName] = useState('');
  const [from, setFrom] = useState(r.default_branch);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [protecting, setProtecting] = useState<string | null>(null);
  const [approvals, setApprovals] = useState(1);
  const [blockPush, setBlockPush] = useState(true);
  const go = useGoDevelop();

  const rules = protections.data ?? [];
  const ruleFor = (name: string) => rules.find((p) => (p.rule_name ?? p.branch_name) === name);
  const list = useMemo(() => [...(branches.data ?? [])].sort((a, b) => (a.name === r.default_branch ? -1 : b.name === r.default_branch ? 1 : b.commit.timestamp.localeCompare(a.commit.timestamp))), [branches.data, r.default_branch]);

  return (
    <div className='space-y-4'>
      <Section title='Create branch'>
        <div className='flex flex-wrap items-end gap-3'>
          <Field label='Name' className='min-w-48 flex-1'>
            <Input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder='feat/my-change' />
          </Field>
          <Field label='From' className='min-w-40'>
            <Select value={from} onChange={(e) => setFrom(e.target.value)} options={list.map((b) => ({ value: b.name, label: b.name }))} />
          </Field>
          <Button
            variant='primary'
            disabled={!newName.trim()}
            loading={create.isPending}
            onClick={() => act(`Created ${newName}`, () => create.mutateAsync({ repo: r.name, name: newName.trim(), from }), () => setNewName(''))}
          >
            {create.isPending ? null : <IconPlus />} Create
          </Button>
        </div>
      </Section>

      <Section flush title='Branches' count={list.length} loading={branches.isLoading} actions={<FullView onClick={() => go('branches', { repo: r.name })} />}>
        <ListBody q={branches} what='branches'>
        {list.length
          ? (
            <ul className='divide-y divide-edge-subtle'>
              {list.map((b) => {
                const rule = ruleFor(b.name);
                const isDefault = b.name === r.default_branch;
                return (
                  <li key={b.name} className={ROW}>
                    <RowIcon><IconBranch /></RowIcon>
                    <div className='min-w-0 flex-1'>
                      <div className='flex flex-wrap items-center gap-2'>
                        <button type='button' onClick={() => go('commits', { repo: r.name, branch: b.name })} title={`Commits on ${b.name}`} className={cn(ROW_LINK, 'font-mono text-[13px]')}>{b.name}</button>
                        {isDefault ? <StatusBadge kind='info'>default</StatusBadge> : null}
                        {rule || b.protected ? <StatusBadge kind='healthy' dot={false}><IconShield /> protected{rule?.required_approvals ? ` · ${rule.required_approvals} approval${rule.required_approvals === 1 ? '' : 's'}` : ''}</StatusBadge> : null}
                      </div>
                      <div className={cn(ROW_META, 'flex-nowrap')}>
                        <span className='min-w-0 truncate'>{b.commit.message.split('\n')[0]}</span>
                        <span className='shrink-0 whitespace-nowrap text-content-subtle' title={b.commit.timestamp}>{b.commit.author.name} · {formatRelative(b.commit.timestamp)}</span>
                      </div>
                    </div>
                    <MoreMenu label={`Actions for ${b.name}`}>
                      {(close) => (
                        <>
                          {!isDefault
                            ? <MenuItem onClick={() => { close(); void act(`Default branch → ${b.name}`, () => update.mutateAsync({ repo: r.name, body: { default_branch: b.name } })); }}>Set as default</MenuItem>
                            : null}
                          {rule
                            ? <MenuItem onClick={() => { close(); void act(`Unprotected ${b.name}`, () => unprotect.mutateAsync({ repo: r.name, ruleName: rule.rule_name ?? rule.branch_name ?? b.name })); }}>Remove protection</MenuItem>
                            : <MenuItem onClick={() => { close(); setProtecting(b.name); }}>Protect…</MenuItem>}
                          {!isDefault ? <MenuItem danger onClick={() => { close(); setConfirm(b.name); }}>Delete…</MenuItem> : null}
                        </>
                      )}
                    </MoreMenu>
                  </li>
                );
              })}
            </ul>
          )
          : <EmptyState bare compact title='No branches' description='Push a commit to create the first branch.' />}
        </ListBody>
      </Section>

      <Modal
        open={!!confirm}
        onClose={() => setConfirm(null)}
        title={`Delete branch ${confirm ?? ''}?`}
        description='Unmerged commits on this branch are lost unless another branch or tag points at them.'
        width='sm'
        footer={
          <div className='flex justify-end gap-2'>
            <Button size='sm' variant='secondary' onClick={() => setConfirm(null)}>Cancel</Button>
            <Button size='sm' variant='danger' loading={del.isPending} onClick={() => act(`Deleted ${confirm}`, () => del.mutateAsync({ repo: r.name, name: confirm! }), () => setConfirm(null))}>Delete branch</Button>
          </div>
        }
      />

      <Modal
        open={!!protecting}
        onClose={() => setProtecting(null)}
        title={`Protect ${protecting ?? ''}`}
        description='Direct pushes are blocked; changes land through pull requests.'
        width='sm'
        footer={
          <div className='flex justify-end gap-2'>
            <Button size='sm' variant='secondary' onClick={() => setProtecting(null)}>Cancel</Button>
            <Button
              size='sm'
              variant='primary'
              loading={protect.isPending}
              onClick={() =>
                act(`Protected ${protecting}`, () =>
                  protect.mutateAsync({
                    repo: r.name,
                    body: { rule_name: protecting!, enable_push: !blockPush, required_approvals: approvals, block_on_rejected_reviews: true, dismiss_stale_approvals: true },
                  }), () => setProtecting(null))}
            >
              Protect branch
            </Button>
          </div>
        }
      >
        <div className='space-y-3'>
          <Checkbox label='Block direct pushes' description='Only merges through pull requests.' checked={blockPush} onChange={(e) => setBlockPush(e.target.checked)} />
          <Field label='Required approvals'>
            <Input type='number' min={0} max={10} value={approvals} onChange={(e) => setApprovals(Math.max(0, Number(e.target.value) || 0))} />
          </Field>
        </div>
      </Modal>
    </div>
  );
}

/* ─────────── commits ─────────── */

function CommitsTab({ repo: r }: { repo: gitea.Repo }) {
  const branches = useBranches(r.name);
  const [ref, setRef] = useState(r.default_branch);
  const [limit, setLimit] = useState(30);
  const commits = useCommits(r.name, ref, limit);
  const toast = useToast();
  const go = useGoDevelop();
  return (
    <Section
      flush
      title='Commits'
      count={commits.data?.length}
      loading={commits.isLoading}
      actions={
        <>
          <Select
            controlSize='sm'
            aria-label='Branch'
            value={ref}
            onChange={(e) => setRef(e.target.value)}
            wrapperClassName='w-44'
            className='font-mono text-xs'
            options={(branches.data ?? [{ name: r.default_branch }]).map((b) => ({ value: b.name, label: b.name }))}
          />
          <FullView onClick={() => go('commits', { repo: r.name, branch: ref })} />
        </>
      }
    >
      <ListBody q={commits} what='commits' rows={6}>
      {commits.data?.length
        ? (
          <>
            <ul className='divide-y divide-edge-subtle'>
              {commits.data.map((c) => (
                <li key={c.sha} className={ROW}>
                  <RowIcon><IconCommit /></RowIcon>
                  <div className='min-w-0 flex-1'>
                    <button type='button' onClick={() => go('commits', { repo: r.name, branch: ref, sha: c.sha })} className={ROW_LINK}>{c.message.split('\n')[0]}</button>
                    <div className={ROW_META}>{c.author.login} · {formatRelative(c.created)}</div>
                  </div>
                  {c.stats ? <span className='hidden shrink-0 sm:inline'><DiffStat add={c.stats.additions} del={c.stats.deletions} /></span> : null}
                  <button type='button' onClick={() => copy(c.sha, toast)} title='Copy full SHA' className={cn(CODE, 'shrink-0 transition-colors hover:text-content')}>{c.short_sha}</button>
                </li>
              ))}
            </ul>
            {commits.data.length >= limit ? <div className='border-t border-edge-subtle px-5 py-3 text-center'><Button size='sm' variant='secondary' onClick={() => setLimit((n) => n + 30)}>Load more</Button></div> : null}
          </>
        )
        : <EmptyState bare compact title='No commits' />}
      </ListBody>
    </Section>
  );
}

/* ─────────── pulls / issues ─────────── */

/**
 * Seed the item's own query from the row the user clicked, so the PR / issue
 * drawer on the next page opens with its header filled instead of a spinner.
 */
function useSeedItem() {
  const qc = useQueryClient();
  const org = useGiteaOrg();
  return (kind: 'pull' | 'issue', repo: string, item: { number: number }) => {
    const key = ['gitea', kind, org, repo, item.number];
    // `updatedAt: 0` marks it stale: the drawer shows it at once and still
    // re-reads the item (merge state, counters) in the background.
    if (qc.getQueryData(key) === undefined) qc.setQueryData(key, { ...item, repo }, { updatedAt: 0 });
  };
}

function PullsTab({ repo: r }: { repo: gitea.Repo }) {
  const [state, setState] = useState<'open' | 'closed' | 'all'>('open');
  const prs = usePullRequests(r.name, state);
  const go = useGoDevelop();
  const seed = useSeedItem();
  const [creating, setCreating] = useState(false);
  return (
    <Section
      flush
      title='Pull requests'
      count={prs.data?.length}
      loading={prs.isLoading}
      actions={
        <>
          <StateSwitch value={state} onChange={setState} />
          <FullView onClick={() => go('prs', { repo: r.name, state })} />
          {pullRequestsBlocked(r) ? null : <Button size='sm' variant='primary' onClick={() => setCreating(true)}><IconPlus size={12} /> New</Button>}
        </>
      }
    >
      <NewPullModal
        open={creating}
        onClose={() => setCreating(false)}
        defaults={{ repo: r.name }}
        onCreated={(pr) => go('prs', { repo: r.name, pr: itemRef(r.name, pr.number) })}
      />
      <ListBody q={prs} what='pull requests'>
      {prs.data?.length
        ? (
          <ul className='divide-y divide-edge-subtle'>
            {prs.data.map((p) => (
              <li key={p.id} className={ROW}>
                <PrStateIcon state={prState(p)} />
                <div className='min-w-0 flex-1'>
                  <button type='button' onClick={() => { seed('pull', r.name, p); go('prs', { repo: r.name, state, pr: itemRef(r.name, p.number) }); }} className={ROW_LINK}>{p.title}</button>
                  <div className={ROW_META}>
                    <span>#{p.number} · updated {formatRelative(p.updated_at ?? p.created_at)}</span>
                    {p.head ? <span className='min-w-0 truncate font-mono text-[11px] text-content-subtle'>{p.head.ref} → {p.base?.ref ?? r.default_branch}</span> : null}
                  </div>
                </div>
                {p.state === 'open' && p.mergeable === false ? <StatusBadge kind='degraded'>conflicts</StatusBadge> : null}
                <Avatar login={p.user.login} url={p.user.avatar_url} size={24} />
              </li>
            ))}
          </ul>
        )
        : <EmptyState bare compact title={`No ${state === 'all' ? '' : state} pull requests`} />}
      </ListBody>
    </Section>
  );
}

function IssuesTab({ repo: r }: { repo: gitea.Repo }) {
  const [state, setState] = useState<'open' | 'closed' | 'all'>('open');
  const issues = useIssues(r.name, state);
  const go = useGoDevelop();
  const seed = useSeedItem();
  const [creating, setCreating] = useState(false);
  return (
    <Section
      flush
      title='Issues'
      count={issues.data?.length}
      loading={issues.isLoading}
      actions={
        <>
          <StateSwitch value={state} onChange={setState} />
          <FullView onClick={() => go('issues', { repo: r.name, state })} />
          <Button size='sm' variant='primary' onClick={() => setCreating(true)}><IconPlus size={12} /> New</Button>
        </>
      }
    >
      <NewIssueModal
        open={creating}
        onClose={() => setCreating(false)}
        defaultRepo={r.name}
        onCreated={(i) => go('issues', { repo: r.name, issue: itemRef(r.name, i.number) })}
      />
      <ListBody q={issues} what='issues'>
      {issues.data?.length
        ? (
          <ul className='divide-y divide-edge-subtle'>
            {issues.data.map((it) => (
              <li key={it.id} className={ROW}>
                <IssueStateIcon state={it.state === 'closed' ? 'closed' : 'open'} />
                <div className='min-w-0 flex-1'>
                  <div className='flex flex-wrap items-center gap-x-2 gap-y-1'>
                    <button type='button' onClick={() => { seed('issue', r.name, it); go('issues', { repo: r.name, state, issue: itemRef(r.name, it.number) }); }} className={ROW_LINK}>{it.title}</button>
                    {it.labels.map((l) => <LabelPill key={l.name} name={l.name} color={l.color} />)}
                  </div>
                  <div className={ROW_META}>#{it.number} · {it.user.login} opened {formatRelative(it.created_at)}</div>
                </div>
                <Avatar login={it.user.login} url={it.user.avatar_url} size={24} />
              </li>
            ))}
          </ul>
        )
        : <EmptyState bare compact title={`No ${state === 'all' ? '' : state} issues`} />}
      </ListBody>
    </Section>
  );
}

function StateSwitch({ value, onChange }: { value: 'open' | 'closed' | 'all'; onChange(v: 'open' | 'closed' | 'all'): void }) {
  return (
    <div className={segmentedTrackClass}>
      {(['open', 'closed', 'all'] as const).map((s) => (
        <button key={s} type='button' onClick={() => onChange(s)} aria-pressed={value === s} className={segmentClass(value === s, { size: 'sm', className: 'capitalize' })}>
          {s}
        </button>
      ))}
    </div>
  );
}

/* ─────────── releases + tags ─────────── */

/**
 * A platform library's releases: what its Tekton release pipeline published to
 * Nexus, one row per version (library-releases.ts explains why not Gitea).
 */
function PublishedReleases({ spec }: { spec: LibrarySpec }) {
  const q = useLibraryReleases(spec);
  const toast = useToast();
  const inApp = useInAppClick();
  const nexusUrl = useToolPublicUrl('nexus');
  const browse = nexusUrl ? safeExternalUrl(`${nexusUrl.replace(/\/+$/, '')}/#browse/browse:${encodeURIComponent(spec.repository)}`) : undefined;
  return (
    <Section
      flush
      title={`Published to Nexus · ${spec.ecosystem}`}
      count={q.data?.length}
      loading={q.isLoading}
      actions={
        <>
          <a href='/develop?section=builds' onClick={inApp} className='text-xs font-medium text-brand-700 hover:underline dark:text-brand-300'>Release runs in Builds</a>
          {browse ? <a href={browse} target='_blank' rel='noopener noreferrer' className='inline-flex items-center gap-1 text-xs font-medium text-brand-700 hover:underline dark:text-brand-300'>Open in Nexus <IconExternal /></a> : null}
        </>
      }
    >
      {q.isLoading
        ? <div role='status' aria-busy='true' aria-label='Loading published releases'><ListSkeleton rows={2} /></div>
        : q.isError
        ? (
          <div className='p-4'>
            <EmptyState
              bare
              compact
              tone='error'
              title="Couldn't read Nexus"
              description={q.error instanceof Error ? q.error.message : 'The Nexus search API did not answer.'}
              action={<Button size='xs' onClick={() => q.refetch()}>Retry</Button>}
            />
          </div>
        )
        : q.data?.length
        ? (
          <ul className='divide-y divide-edge-subtle'>
            {q.data.map((rel) => (
              <li key={rel.version} className={cn(ROW, 'items-start')}>
                <RowIcon><IconTag /></RowIcon>
                <div className='min-w-0 flex-1'>
                  <div className='flex flex-wrap items-center gap-2'>
                    <span className='font-medium text-content'>{rel.version}</span>
                    <code className={CODE}>{spec.repository}</code>
                    <span className='text-xs text-content-muted'>{rel.packages.length} package{rel.packages.length === 1 ? '' : 's'}</span>
                  </div>
                  <div className={ROW_META}>{rel.publishedAt ? `published ${formatRelative(rel.publishedAt)}` : 'publish time not recorded'}</div>
                  <div className='mt-2 flex flex-wrap gap-1.5'>
                    {rel.packages.map((p) => (
                      <button
                        key={p.coordinate}
                        type='button'
                        title={`Copy ${installHint(spec, p, rel.version)}`}
                        onClick={() => copy(installHint(spec, p, rel.version), toast)}
                        className='max-w-full truncate rounded-md bg-surface-sunken px-2 py-1 font-mono text-[11px] text-content-muted transition-colors hover:text-content'
                      >
                        {p.name}
                      </button>
                    ))}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )
        : <EmptyState bare compact title='Nothing published yet' description={`Nexus holds no ${spec.group} packages in ${spec.repository}. The ${spec.pipeline} pipeline publishes on every push to main.`} />}
    </Section>
  );
}

function ReleasesTab({ repo: r }: { repo: gitea.Repo }) {
  const releases = useReleases(r.name);
  const tags = useTags(r.name);
  const branches = useBranches(r.name);
  const createRel = useCreateRelease();
  const delRel = useDeleteRelease();
  const createTag = useCreateTag();
  const delTag = useDeleteTag();
  const act = useAct();
  const [creating, setCreating] = useState<null | 'release' | 'tag'>(null);
  const [tagName, setTagName] = useState('');
  const [target, setTarget] = useState(r.default_branch);
  const [title, setTitle] = useState('');
  const [notes, setNotes] = useState('');
  const [prerelease, setPrerelease] = useState(false);
  const [draft, setDraft] = useState(false);
  const [confirm, setConfirm] = useState<{ kind: 'release'; id: number; label: string } | { kind: 'tag'; tag: string } | null>(null);

  const reset = () => {
    setCreating(null);
    setTagName('');
    setTitle('');
    setNotes('');
    setPrerelease(false);
    setDraft(false);
  };
  const releasedTags = new Set((releases.data ?? []).map((x) => x.tag_name));
  const library = libraryOf(r);

  return (
    <div className='space-y-4'>
      {library ? <PublishedReleases spec={library} /> : null}
      <Section
        flush
        title={library ? 'Gitea releases' : 'Releases'}
        count={releases.data?.length}
        loading={releases.isLoading}
        actions={<Button size='sm' variant='primary' onClick={() => setCreating('release')}><IconPlus size={12} /> New release</Button>}
      >
        <ListBody q={releases} what='releases' rows={3}>
        {releases.data?.length
          ? (
            <ul className='divide-y divide-edge-subtle'>
              {releases.data.map((rel) => (
                <li key={rel.id} className={cn(ROW, 'items-start')}>
                  <RowIcon><IconTag /></RowIcon>
                  <div className='min-w-0 flex-1'>
                    <div className='flex flex-wrap items-center gap-2'>
                      <a href={rel.html_url ?? `${r.html_url}/releases/tag/${rel.tag_name}`} target='_blank' rel='noopener noreferrer' className={ROW_LINK}>{rel.name || rel.tag_name}</a>
                      {rel.name && rel.name !== rel.tag_name ? <code className={CODE}>{rel.tag_name}</code> : null}
                      {rel.draft ? <StatusBadge kind='unknown'>draft</StatusBadge> : null}
                      {rel.prerelease ? <StatusBadge kind='info'>pre-release</StatusBadge> : null}
                    </div>
                    <div className={ROW_META}>{rel.author?.login ? `${rel.author.login} · ` : ''}{formatRelative(rel.published_at ?? rel.created_at)}</div>
                    {rel.body ? <p className='mt-2 line-clamp-3 whitespace-pre-wrap text-[13px] leading-relaxed text-content-muted'>{rel.body}</p> : null}
                    {rel.assets?.length
                      ? (
                        <div className='mt-2 flex flex-wrap gap-1.5'>
                          {rel.assets.map((a) => (
                            <a key={a.id} href={a.browser_download_url} className='max-w-full truncate rounded-md bg-surface-sunken px-2 py-1 text-xs text-content-muted transition-colors hover:text-content'>
                              {a.name}{a.download_count !== undefined ? ` · ${a.download_count}↓` : ''}
                            </a>
                          ))}
                        </div>
                      )
                      : null}
                  </div>
                  <DeleteButton label={`Delete release ${rel.name || rel.tag_name}`} onClick={() => setConfirm({ kind: 'release', id: rel.id, label: rel.name || rel.tag_name })} />
                </li>
              ))}
            </ul>
          )
          : <EmptyState bare compact title='No releases' description={library ? `The ${library.pipeline} pipeline publishes to Nexus and cuts no Gitea release; what it published is listed above.` : 'Cut a release from a tag or a branch to publish artefacts and notes.'} />}
        </ListBody>
      </Section>

      <Section
        flush
        title='Tags'
        count={tags.data?.length}
        loading={tags.isLoading}
        actions={<Button size='sm' variant='secondary' onClick={() => setCreating('tag')}><IconPlus size={12} /> New tag</Button>}
      >
        <ListBody q={tags} what='tags' rows={3}>
        {tags.data?.length
          ? (
            <ul className='divide-y divide-edge-subtle'>
              {tags.data.map((t) => (
                <li key={t.name} className={ROW}>
                  <RowIcon><IconTag /></RowIcon>
                  <div className='min-w-0 flex-1'>
                    <div className='flex flex-wrap items-center gap-2'>
                      <span className='truncate font-mono text-[13px] font-medium text-content'>{t.name}</span>
                      {releasedTags.has(t.name) ? <StatusBadge kind='healthy'>released</StatusBadge> : null}
                    </div>
                    <div className={cn(ROW_META, 'flex-nowrap')}>
                      {t.message ? <span className='min-w-0 truncate'>{t.message.split('\n')[0]}</span> : null}
                      {t.commit?.created ? <span className='shrink-0 text-content-subtle'>{formatRelative(t.commit.created)}</span> : null}
                    </div>
                  </div>
                  {t.commit ? <code className={cn(CODE, 'shrink-0')}>{t.commit.sha.slice(0, 7)}</code> : null}
                  <DeleteButton label={`Delete tag ${t.name}`} onClick={() => setConfirm({ kind: 'tag', tag: t.name })} />
                </li>
              ))}
            </ul>
          )
          : <EmptyState bare compact title='No tags' description='Tag a commit to mark a version others can check out.' />}
        </ListBody>
      </Section>

      <Modal
        open={creating !== null}
        onClose={reset}
        title={creating === 'tag' ? 'New tag' : 'New release'}
        description={creating === 'tag' ? 'Creates a lightweight or annotated tag at the target.' : 'Creates the tag if it does not exist and publishes release notes.'}
        branded
        footer={
          <div className='flex justify-end gap-2'>
            <Button size='sm' variant='secondary' onClick={reset}>Cancel</Button>
            <Button
              size='sm'
              variant='primary'
              disabled={!tagName.trim()}
              loading={createRel.isPending || createTag.isPending}
              onClick={() =>
                creating === 'tag'
                  ? act(`Tagged ${tagName}`, () => createTag.mutateAsync({ repo: r.name, body: { tag_name: tagName.trim(), target, message: notes || undefined } }), reset)
                  : act(`Released ${tagName}`, () => createRel.mutateAsync({ repo: r.name, body: { tag_name: tagName.trim(), target_commitish: target, name: title || tagName.trim(), body: notes || undefined, prerelease, draft } }), reset)}
            >
              {creating === 'tag' ? 'Create tag' : draft ? 'Save draft' : 'Publish release'}
            </Button>
          </div>
        }
      >
        <div className='space-y-3'>
          <div className='grid grid-cols-2 gap-3'>
            <Field label='Tag' required>
              <Input value={tagName} onChange={(e) => setTagName(e.target.value)} placeholder='v1.2.0' autoFocus />
            </Field>
            <Field label='Target'>
              <Select value={target} onChange={(e) => setTarget(e.target.value)} options={(branches.data ?? [{ name: r.default_branch }]).map((b) => ({ value: b.name, label: b.name }))} />
            </Field>
          </div>
          {creating === 'release'
            ? (
              <Field label='Title'>
                <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={tagName || 'Release title'} />
              </Field>
            )
            : null}
          <Field label={creating === 'tag' ? 'Message (annotated tag)' : 'Release notes'}>
            <Textarea rows={5} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder={creating === 'tag' ? 'Optional' : 'What changed? Markdown supported.'} />
          </Field>
          {creating === 'release'
            ? (
              <div className='flex flex-wrap gap-4'>
                <Checkbox label='Pre-release' checked={prerelease} onChange={(e) => setPrerelease(e.target.checked)} />
                <Checkbox label='Draft' checked={draft} onChange={(e) => setDraft(e.target.checked)} />
              </div>
            )
            : null}
        </div>
      </Modal>

      <Modal
        open={!!confirm}
        onClose={() => setConfirm(null)}
        title={confirm?.kind === 'tag' ? `Delete tag ${confirm.tag}?` : `Delete release ${confirm?.kind === 'release' ? confirm.label : ''}?`}
        description={confirm?.kind === 'tag' ? 'Also deletes any release attached to the tag.' : 'The tag stays; only the release entry and its attachments are removed.'}
        width='sm'
        footer={
          <div className='flex justify-end gap-2'>
            <Button size='sm' variant='secondary' onClick={() => setConfirm(null)}>Cancel</Button>
            <Button
              size='sm'
              variant='danger'
              loading={delRel.isPending || delTag.isPending}
              onClick={() =>
                confirm?.kind === 'tag'
                  ? act(`Deleted tag ${confirm.tag}`, () => delTag.mutateAsync({ repo: r.name, tag: confirm.tag }), () => setConfirm(null))
                  : act(`Deleted release`, () => delRel.mutateAsync({ repo: r.name, id: (confirm as { id: number }).id }), () => setConfirm(null))}
            >
              Delete
            </Button>
          </div>
        }
      />
    </div>
  );
}

/* ─────────── collaborators ─────────── */

const PERMS: Array<[gitea.CollaboratorPermission, string]> = [['read', 'Read'], ['write', 'Write'], ['admin', 'Admin']];

function PeopleTab({ repo: r }: { repo: gitea.Repo }) {
  const people = useCollaborators(r.name);
  const add = useAddCollaborator();
  const remove = useRemoveCollaborator();
  const act = useAct();
  const [q, setQ] = useState('');
  const [perm, setPerm] = useState<gitea.CollaboratorPermission>('write');
  const search = useUserSearch(q);
  const [confirm, setConfirm] = useState<string | null>(null);
  const existing = new Set((people.data ?? []).map((c) => c.login));
  const candidates = (search.data ?? []).filter((u) => !existing.has(u.login));

  return (
    <div className='space-y-4'>
      <Section title='Add collaborator'>
        <div className='flex flex-wrap items-end gap-3'>
          <Field label='User' className='min-w-56 flex-1' hint={q.trim().length < 2 ? 'type 2+ characters' : search.isLoading ? 'searching…' : undefined}>
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder='username' />
          </Field>
          <Field label='Permission' className='min-w-32'>
            <Select value={perm} onChange={(e) => setPerm(e.target.value as gitea.CollaboratorPermission)} options={PERMS.map(([v, l]) => ({ value: v, label: l }))} />
          </Field>
          <Button variant='primary' disabled={!q.trim()} loading={add.isPending} onClick={() => act(`Added ${q.trim()}`, () => add.mutateAsync({ repo: r.name, user: q.trim(), permission: perm }), () => setQ(''))}>
            {add.isPending ? null : <IconPlus />} Add
          </Button>
        </div>
        {candidates.length
          ? (
            <div className='mt-3 flex flex-wrap gap-2'>
              {candidates.map((u) => (
                <button key={u.id} type='button' onClick={() => setQ(u.login)} className='flex h-7 items-center gap-1.5 rounded-full bg-surface-sunken pl-1 pr-2.5 text-xs text-content transition-colors hover:bg-surface-hover'>
                  <Avatar login={u.login} url={u.avatar_url} size={20} />
                  {u.login}{u.full_name ? <span className='text-content-subtle'>· {u.full_name}</span> : null}
                </button>
              ))}
            </div>
          )
          : null}
      </Section>

      <Section flush title='Collaborators' count={people.data?.length} loading={people.isLoading}>
        <ListBody q={people} what='collaborators' rows={3}>
        {people.data?.length
          ? (
            <ul className='divide-y divide-edge-subtle'>
              {people.data.map((c) => (
                <li key={c.id} className={cn(ROW, 'flex-wrap')}>
                  <Avatar login={c.login} url={c.avatar_url} size={32} />
                  {/* Wide enough that on a phone the controls wrap under it. */}
                  <div className='min-w-44 flex-1'>
                    <div className='flex flex-wrap items-center gap-2'>
                      <span className='truncate font-medium text-content'>{c.login}</span>
                      {c.is_admin ? <StatusBadge kind='info'>site admin</StatusBadge> : null}
                    </div>
                    {c.full_name ? <div className={ROW_META}>{c.full_name}</div> : null}
                  </div>
                  {/* Gitea's collaborator list does not say which permission each
                      person has, so nothing is claimed until one is picked. */}
                  <Select
                    controlSize='sm'
                    aria-label={`Change permission for ${c.login}`}
                    defaultValue=''
                    wrapperClassName='ml-11 w-40 shrink-0 sm:ml-0'
                    onChange={(e) => {
                      const next = e.target.value as gitea.CollaboratorPermission;
                      if (next) void act(`${c.login} → ${next}`, () => add.mutateAsync({ repo: r.name, user: c.login, permission: next }));
                    }}
                  >
                    <option value='' disabled>Set permission</option>
                    {PERMS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                  </Select>
                  <DeleteButton label={`Remove ${c.login}`} onClick={() => setConfirm(c.login)} />
                </li>
              ))}
            </ul>
          )
          : <EmptyState bare compact title='No direct collaborators' description='Org members inherit access through teams; add people here for per-repo access.' />}
        </ListBody>
      </Section>

      <Modal
        open={!!confirm}
        onClose={() => setConfirm(null)}
        title={`Remove ${confirm ?? ''}?`}
        description='They lose the access given here. Access they have through a team stays.'
        width='sm'
        footer={
          <div className='flex justify-end gap-2'>
            <Button size='sm' variant='secondary' onClick={() => setConfirm(null)}>Cancel</Button>
            <Button size='sm' variant='danger' loading={remove.isPending} onClick={() => act(`Removed ${confirm}`, () => remove.mutateAsync({ repo: r.name, user: confirm! }), () => setConfirm(null))}>Remove</Button>
          </div>
        }
      />
    </div>
  );
}

/* ─────────── webhooks ─────────── */

const HOOK_EVENTS = ['push', 'create', 'delete', 'pull_request', 'pull_request_review', 'issues', 'issue_comment', 'release', 'repository', 'wiki'];

function HooksTab({ repo: r }: { repo: gitea.Repo }) {
  const hooks = useWebhooks(r.name);
  const create = useCreateWebhook();
  const update = useUpdateWebhook();
  const del = useDeleteWebhook();
  const test = useTestWebhook();
  const act = useAct();
  const [creating, setCreating] = useState(false);
  const [url, setUrl] = useState('');
  const [secret, setSecret] = useState('');
  const [type, setType] = useState<gitea.CreateWebhookBody['type']>('gitea');
  const [events, setEvents] = useState<string[]>(['push']);
  const [branchFilter, setBranchFilter] = useState('');
  const [confirm, setConfirm] = useState<gitea.Webhook | null>(null);
  const reset = () => {
    setCreating(false);
    setUrl('');
    setSecret('');
    setEvents(['push']);
    setBranchFilter('');
  };

  return (
    <div className='space-y-4'>
      <Section
        flush
        title='Webhooks'
        count={hooks.data?.length}
        loading={hooks.isLoading}
        actions={<Button size='sm' variant='primary' onClick={() => setCreating(true)}><IconPlus size={12} /> Add webhook</Button>}
      >
        <ListBody q={hooks} what='webhooks' rows={2}>
        {hooks.data?.length
          ? (
            <ul className='divide-y divide-edge-subtle'>
              {hooks.data.map((h) => (
                <li key={h.id} className={ROW}>
                  <RowIcon><IconWebhook /></RowIcon>
                  <div className='min-w-0 flex-1'>
                    <div className='truncate font-mono text-[13px] font-medium text-content' title={h.config.url}>{h.config.url ?? '—'}</div>
                    <div className={ROW_META}>{h.type} · {h.events.length ? h.events.join(', ') : 'all events'}</div>
                  </div>
                  <StatusBadge kind={h.active ? 'healthy' : 'unknown'}>{h.active ? 'active' : 'paused'}</StatusBadge>
                  <MoreMenu label={`Actions for ${h.config.url ?? 'webhook'}`}>
                    {(close) => (
                      <>
                        <MenuItem onClick={() => { close(); void act('Test delivery sent', () => test.mutateAsync({ repo: r.name, id: h.id })); }}>Send test delivery</MenuItem>
                        <MenuItem onClick={() => { close(); void act(h.active ? 'Webhook paused' : 'Webhook resumed', () => update.mutateAsync({ repo: r.name, id: h.id, body: { active: !h.active } })); }}>{h.active ? 'Pause' : 'Resume'}</MenuItem>
                        <MenuItem danger onClick={() => { close(); setConfirm(h); }}>Delete…</MenuItem>
                      </>
                    )}
                  </MoreMenu>
                </li>
              ))}
            </ul>
          )
          : <EmptyState bare compact title='No webhooks' description='Trigger CI (Tekton) or chat notifications on repository events.' />}
        </ListBody>
      </Section>

      <Modal
        open={creating}
        onClose={reset}
        title='Add webhook'
        description='Gitea POSTs a JSON payload to the URL on the selected events.'
        branded
        footer={
          <div className='flex justify-end gap-2'>
            <Button size='sm' variant='secondary' onClick={reset}>Cancel</Button>
            <Button
              size='sm'
              variant='primary'
              disabled={!/^https?:\/\//.test(url)}
              loading={create.isPending}
              onClick={() =>
                act('Webhook added', () =>
                  create.mutateAsync({
                    repo: r.name,
                    body: { type, config: { url, content_type: 'json', ...(secret ? { secret } : {}) }, events, active: true, ...(branchFilter ? { branch_filter: branchFilter } : {}) },
                  }), reset)}
            >
              Add webhook
            </Button>
          </div>
        }
      >
        <div className='space-y-3'>
          <Field label='Payload URL' required>
            <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder='https://el-listener.tekton.svc/…' autoFocus />
          </Field>
          <div className='grid grid-cols-2 gap-3'>
            <Field label='Type'>
              <Select value={type} onChange={(e) => setType(e.target.value as typeof type)} options={['gitea', 'slack', 'discord', 'msteams', 'telegram', 'matrix'].map((t) => ({ value: t, label: t }))} />
            </Field>
            <Field label='Secret' hint='optional'>
              <Input type='password' value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete='off' />
            </Field>
          </div>
          <Field label='Branch filter' hint='glob, e.g. main or release/*'>
            <Input value={branchFilter} onChange={(e) => setBranchFilter(e.target.value)} placeholder='*' />
          </Field>
          <Field label='Events'>
            <div className='grid grid-cols-2 gap-x-3 gap-y-1.5 sm:grid-cols-3'>
              {HOOK_EVENTS.map((ev) => (
                <Checkbox key={ev} label={ev} checked={events.includes(ev)} onChange={(e) => setEvents((list) => (e.target.checked ? [...list, ev] : list.filter((x) => x !== ev)))} />
              ))}
            </div>
          </Field>
        </div>
      </Modal>

      <Modal
        open={!!confirm}
        onClose={() => setConfirm(null)}
        title='Delete webhook?'
        description={confirm?.config.url}
        width='sm'
        footer={
          <div className='flex justify-end gap-2'>
            <Button size='sm' variant='secondary' onClick={() => setConfirm(null)}>Cancel</Button>
            <Button size='sm' variant='danger' loading={del.isPending} onClick={() => act('Webhook deleted', () => del.mutateAsync({ repo: r.name, id: confirm!.id }), () => setConfirm(null))}>Delete</Button>
          </div>
        }
      />
    </div>
  );
}

/* ─────────── settings ─────────── */

function SettingsTab({ repo: r, onDeleted }: { repo: gitea.Repo; onDeleted(): void }) {
  const update = useUpdateRepo();
  const del = useDeleteRepo();
  const act = useAct();
  // The form edits the repository's OWN name; `r.name` may be an `owner/name` address.
  const ownName = gitea.repoShortName(r.name);
  const [name, setName] = useState(ownName);
  const [description, setDescription] = useState(r.description ?? '');
  const [website, setWebsite] = useState(r.website ?? '');
  const [priv, setPriv] = useState(r.private);
  const [template, setTemplate] = useState(!!r.template);
  const savedFeatures = {
    has_issues: r.has_issues ?? true,
    has_pull_requests: r.has_pull_requests ?? true,
    has_wiki: r.has_wiki ?? false,
    has_projects: r.has_projects ?? false,
    has_actions: r.has_actions ?? false,
    has_packages: r.has_packages ?? true,
    has_releases: r.has_releases ?? true,
  };
  const [features, setFeatures] = useState(savedFeatures);
  const savedMerge = {
    allow_merge_commits: r.allow_merge_commits ?? true,
    allow_rebase: r.allow_rebase ?? true,
    allow_rebase_explicit: r.allow_rebase_explicit ?? true,
    allow_squash_merge: r.allow_squash_merge ?? true,
    allow_fast_forward_only_merge: r.allow_fast_forward_only_merge ?? false,
    default_merge_style: r.default_merge_style ?? 'merge',
    default_delete_branch_after_merge: r.default_delete_branch_after_merge ?? false,
  };
  const [merge, setMerge] = useState(savedMerge);
  const [confirmDelete, setConfirmDelete] = useState('');
  // Which save is in flight — the three cards share one mutation.
  const [saving, setSaving] = useState<'general' | 'features' | 'merge' | 'archive' | null>(null);

  useEffect(() => {
    setName(ownName);
    setDescription(r.description ?? '');
    setWebsite(r.website ?? '');
    setPriv(r.private);
    setTemplate(!!r.template);
  }, [r]);

  const dirtyGeneral = name !== ownName || description !== (r.description ?? '') || website !== (r.website ?? '') || priv !== r.private || template !== !!r.template;

  // Same rule for all three cards: Save is live only when there is something to save.
  const dirtyFeatures = JSON.stringify(features) !== JSON.stringify(savedFeatures);
  const dirtyMerge = JSON.stringify(merge) !== JSON.stringify(savedMerge);

  const save = (which: NonNullable<typeof saving>, label: string, body: gitea.UpdateRepoBody) => {
    setSaving(which);
    void act(label, () => update.mutateAsync({ repo: r.name, body })).finally(() => setSaving(null));
  };
  const saveGeneral = () =>
    save('general', 'Settings saved', { ...(name !== ownName ? { name } : {}), description, website, private: priv, template });
  const saveFeatures = () => save('features', 'Features saved', features);
  const saveMerge = () => save('merge', 'Merge settings saved', merge);

  const FEATURES: Array<[keyof typeof features, string, string]> = [
    ['has_issues', 'Issues', 'Built-in issue tracker.'],
    ['has_pull_requests', 'Pull requests', 'Code review + merge queue.'],
    ['has_releases', 'Releases', 'Tagged releases with attachments.'],
    ['has_packages', 'Packages', 'Container / npm / Maven registry.'],
    ['has_wiki', 'Wiki', 'Repository wiki pages.'],
    ['has_projects', 'Projects', 'Kanban boards.'],
    ['has_actions', 'Actions', 'Gitea Actions CI runners.'],
  ];

  return (
    <div className='space-y-4'>
      <Section title='General' actions={<Button size='sm' variant='primary' disabled={!dirtyGeneral || (update.isPending && saving !== 'general')} loading={saving === 'general'} onClick={saveGeneral}>Save</Button>}>
        <div className='space-y-4'>
          <div className='grid grid-cols-1 gap-4 sm:grid-cols-2'>
            <Field label='Name'>
              <Input value={name} onChange={(e) => setName(e.target.value)} />
            </Field>
            <Field label='Website'>
              <Input value={website} onChange={(e) => setWebsite(e.target.value)} placeholder='https://' />
            </Field>
          </div>
          <Field label='Description'>
            <Textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />
          </Field>
          <div className='grid grid-cols-1 gap-3 sm:grid-cols-2'>
            <Checkbox label='Private' description='Only members and collaborators can see it.' checked={priv} onChange={(e) => setPriv(e.target.checked)} />
            <Checkbox label='Template' description='Generate new repositories from it.' checked={template} onChange={(e) => setTemplate(e.target.checked)} />
          </div>
        </div>
      </Section>

      <Section title='Features' actions={<Button size='sm' variant='primary' disabled={!dirtyFeatures || (update.isPending && saving !== 'features')} loading={saving === 'features'} onClick={saveFeatures}>Save</Button>}>
        <div className='grid grid-cols-1 gap-3 sm:grid-cols-2'>
          {FEATURES.map(([k, label, desc]) => (
            <Checkbox key={k} label={label} description={desc} checked={features[k]} onChange={(e) => setFeatures((f) => ({ ...f, [k]: e.target.checked }))} />
          ))}
        </div>
      </Section>

      <Section title='Pull request merges' actions={<Button size='sm' variant='primary' disabled={!dirtyMerge || (update.isPending && saving !== 'merge')} loading={saving === 'merge'} onClick={saveMerge}>Save</Button>}>
        <div className='space-y-4'>
          <div className='grid grid-cols-1 gap-3 sm:grid-cols-2'>
            <Checkbox label='Merge commits' checked={merge.allow_merge_commits} onChange={(e) => setMerge((m) => ({ ...m, allow_merge_commits: e.target.checked }))} />
            <Checkbox label='Rebase then fast-forward' checked={merge.allow_rebase} onChange={(e) => setMerge((m) => ({ ...m, allow_rebase: e.target.checked }))} />
            <Checkbox label='Rebase then merge commit' checked={merge.allow_rebase_explicit} onChange={(e) => setMerge((m) => ({ ...m, allow_rebase_explicit: e.target.checked }))} />
            <Checkbox label='Squash merge' checked={merge.allow_squash_merge} onChange={(e) => setMerge((m) => ({ ...m, allow_squash_merge: e.target.checked }))} />
            <Checkbox label='Fast-forward only' checked={merge.allow_fast_forward_only_merge} onChange={(e) => setMerge((m) => ({ ...m, allow_fast_forward_only_merge: e.target.checked }))} />
            <Checkbox label='Delete branch after merge by default' checked={merge.default_delete_branch_after_merge} onChange={(e) => setMerge((m) => ({ ...m, default_delete_branch_after_merge: e.target.checked }))} />
          </div>
          <Field label='Default merge style' className='max-w-xs'>
            <Select value={merge.default_merge_style} onChange={(e) => setMerge((m) => ({ ...m, default_merge_style: e.target.value }))} options={[['merge', 'Merge commit'], ['rebase', 'Rebase'], ['rebase-merge', 'Rebase + merge commit'], ['squash', 'Squash'], ['fast-forward-only', 'Fast-forward only']].map(([v, l]) => ({ value: v, label: l }))} />
          </Field>
        </div>
      </Section>

      <Section flush title={<span className='text-rose-700 dark:text-rose-300'>Danger zone</span>}>
        <div className='divide-y divide-edge-subtle'>
          <div className='flex flex-wrap items-center justify-between gap-3 px-5 py-4'>
            <div>
              <div className='text-sm font-medium text-content'>{r.archived ? 'Unarchive repository' : 'Archive repository'}</div>
              <div className='mt-0.5 text-xs text-content-muted'>{r.archived ? 'Makes it writable again.' : 'Read-only for everyone; issues and PRs are frozen.'}</div>
            </div>
            <Button variant='secondary' disabled={update.isPending && saving !== 'archive'} loading={saving === 'archive'} onClick={() => save('archive', r.archived ? 'Unarchived' : 'Archived', { archived: !r.archived })}>
              {r.archived ? 'Unarchive' : 'Archive'}
            </Button>
          </div>
          <div className='flex flex-wrap items-center justify-between gap-3 px-5 py-4'>
            <div>
              <div className='text-sm font-medium text-content'>Delete repository</div>
              <div className='mt-0.5 text-xs text-content-muted'>Type <code>{r.name}</code> to confirm. This cannot be undone.</div>
            </div>
            <div className='flex w-full items-center gap-2 sm:w-auto'>
              <Input value={confirmDelete} onChange={(e) => setConfirmDelete(e.target.value)} placeholder={r.name} aria-label={`Type ${r.name} to confirm`} className='min-w-0 flex-1 sm:w-56' />
              <Button variant='danger' disabled={confirmDelete !== r.name} loading={del.isPending} onClick={() => act(`Deleted ${r.name}`, () => del.mutateAsync(r.name), onDeleted)}>
                {del.isPending ? null : <IconTrash />} Delete
              </Button>
            </div>
          </div>
        </div>
      </Section>
    </div>
  );
}
